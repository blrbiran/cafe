import { basename, resolve } from "node:path";
import { Command, Option } from "commander";
import { headlessDialogCancellationText } from "@cafe/protocol";
import type { SupervisedWorker } from "@cafe/protocol/views";
import { leftoverLines, readLeftover } from "../leftover.ts";
import { replacedItself } from "../self-replace.ts";
import { BRIDGED_AGENTS, runBridge, type AgentKind } from "../bridge/barista.ts";

import { api, awaitBarista, base, ensureDaemon, localDaemon, out, requireProtocol, stoppedAgents, time, workerStartupText } from "../context.ts";
import { PlainCliError } from "../errors.ts";
import { DependentOption, usageError } from "../usage.ts";
import { cafeOf, resumeCommand, startFailureStep } from "../start-next.ts";

// A TUI session keeps its own model and permissions.
const tuiOption = () => new Option("--tui", "codex only: attach to the Codex TUI session already running in --dir (this command does not open a UI)").conflicts(["write", "model"]);
const tuiThreadOption = () => new DependentOption("--thread <id>", "with --tui: the Codex thread to use (required when --dir has more than one idle session)").needs("tui");
const assertTuiAgent = (command: Command, o: { tui?: boolean; agent?: string }) => {
  if (o.tui && o.agent && o.agent !== "codex") throw usageError(command, "--tui is for --agent codex; for Claude Code run `cafe claude install`");
};

/** Round 92 (#319 v9 E2): the `barista` commands, registered by main.ts in their original order. */
export function registerBarista(program: Command): void {

const barista = program.command("barista").description("headless Baristas supervised by the daemon (pi, omp, codex, claude)");
barista
  .command("start")
  .description("start a Barista for a directory and let the daemon supervise it")
  .option("--dir <dir>", "the agent's directory (its .cafe defines identity); with no other option it runs where it last ran", process.cwd())
  .option("--member <name>", "start this roster member (reads the team .cafe)")
  .option("--team-dir <dir>", "directory holding the roster .cafe (with --member)")
  .option("--agent <name>", "pi, omp (oh-my-pi), codex (codex app-server) or claude (claude -p); default: what this agent last ran with, else pi")
  .option("--write", "allow editing files in --dir (default: read-only; with no option at all, as last time)")
  .option("--model <model>", "codex / claude only: model to use")
  .addOption(tuiOption())
  .addOption(tuiThreadOption())
  .action(async (o, command: Command) => {
    // #461: without --agent the daemon uses the runtime this agent last ran with (it checks --model/--tui then).
    const native = BRIDGED_AGENTS.includes(o.agent);
    if (o.model && o.agent && !native) throw usageError(command, "--model is for --agent codex or claude");
    assertTuiAgent(command, o);
    if (o.member && (o.agent || o.write || o.model || o.tui || o.thread)) throw usageError(command, "--member takes its runtime and access from the team .cafe; set them there and run cafe team sync");
    if (o.teamDir && !o.member) throw usageError(command, "--team-dir needs --member");
    // Starting an agent is a person asking for cafe to run, even after a `cafe daemon stop`.
    await ensureDaemon({ explicit: true });
    const dir = resolve(o.dir);
    // A TUI Barista is only useful next to a running Codex session. Check here, where the person is
    // looking, instead of only inside the supervised worker whose error nobody sees (#82). A remote
    // daemon's directory is not on this machine, so only a local daemon is checked here.
    if (o.tui && localDaemon()) {
      const engine = new (await import("../bridge/codex-tui.ts")).CodexTuiEngine({ dir, thread: o.thread, access: "read-only" });
      const probe = await engine.probe();
      await engine.close().catch(() => {});
      if (!probe.ok) throw new PlainCliError("no_codex_session", `cannot start a Codex TUI barista: ${probe.error}\nnext: start codex in ${dir} (or pass --thread <id>) and run this command again`);
    }
    // The daemon accepts only cafe's own agents (#65), so the agent name is what it gets — never a
    // free-form executable path.
    const spec = {
      ...(o.agent ? { agent: o.agent } : {}),
      ...(o.write ? { access: "workspace-write" } : {}),
      ...(o.model ? { model: o.model } : {}),
      ...(o.tui ? { tui: true } : {}),
      ...(o.thread ? { thread: o.thread } : {}),
    };
    if (o.member) await requireProtocol();
    const target = o.member
      ? await api<SupervisedWorker[]>("/api/team-start", { method: "POST", body: JSON.stringify({ rosterDir: resolve(o.teamDir ?? dir), members: [o.member] }) })
      : await api<SupervisedWorker[]>("/api/baristas", { method: "POST", body: JSON.stringify({ dir, ...spec }) });
    const initial = target.find((worker) => worker.member === (o.member || undefined));
    if (!initial) throw new PlainCliError("not_found", "no background worker was requested for this member\nnext: cafe team status or cafe barista list");
    const runtime = initial.agent ?? o.agent ?? "pi";
    const how = o.tui ? " (answers in the running Codex session)" : initial.access === "workspace-write" || o.write ? " (may edit files)" : " (read-only)";
    const ranIn = initial.cwd ?? initial.dir;
    const moved = !o.member && initial.dir !== dir ? `\nnote: it last ran in ${ranIn}, so it runs there; to run it in ${dir}, pass the options you want there; they are then exactly what you pass (e.g. --agent ${runtime}${initial.access === "workspace-write" ? " --write" : ""})` : "";
    const { worker, observation, address } = await awaitBarista(initial);
    if (observation === "failed") {
      const lastError = worker.lastError ?? "it exited at once";
      const next = o.member ? `cafe team status` : resumeCommand({ dir: ranIn, cafe: cafeOf(ranIn) ?? "" }, cafeOf());
      const step = startFailureStep(runtime, { reason: lastError, ...(worker.failureCode ? { code: worker.failureCode } : {}) }, next);
      const said = lastError.split("\n").filter((line) => !line.startsWith("next: ")).join("\n");
      throw new PlainCliError(worker.failureCode ?? "start_failed", `the ${runtime} Barista in ${ranIn} could not start:\n${said}${said.includes(step.why) ? "" : `\n${step.why}`}\nlog: ${worker.log}\nnext: ${step.next}`);
    }
    const status = observation === "online" ? `registered as ${address}`
      : observation === "retrying" ? "Cafe will try again automatically"
      : observation === "replaced" ? "the requested worker is no longer listed"
      : observation === "unavailable" ? "could not confirm its current state" : "not registered yet";
    const next = observation === "online" ? "" : "\nnext: cafe barista list";
    const warning = worker.warning ?? initial.warning;
    out(`start requested for ${runtime} in ${ranIn}${how}; ${status}${next}${warning ? `\nwarning: ${warning}` : ""}${moved}`, [{ ...worker, ...(warning ? { warning } : {}), observation }]);
  });
barista
  .command("stop")
  .description("stop (pause) the agent of a directory's .cafe, wherever in its project it runs")
  .option("--dir <dir>", "a directory of the agent's project", process.cwd())
  .action(async (o) => {
    const dir = resolve(o.dir);
    const res = await api<{ stopped: number }>(`/api/baristas?dir=${encodeURIComponent(dir)}`, { method: "DELETE" });
    // #469: the agent of this directory's .cafe stops wherever in its tree it runs; nothing stopped is said.
    if (!res.stopped) return out(`no agent of ${dir} is running\nnext: cafe barista list`, res);
    const leftover = await readLeftover({ dir });
    out([`stopped ${res.stopped} worker(s)`, ...leftoverLines(leftover)].join("\n"), { ...res, ...(leftover ? { leftover } : {}) });
  });
barista
  .command("list")
  .alias("ls")
  .description("list supervised headless workers (not all agents; see `cafe agents`)")
  .action(async () => {
    const ws = await api<SupervisedWorker[]>("/api/baristas");
    // #461: agents a person stopped are listed too, with the command that brings them back as they ran.
    const stopped = await stoppedAgents();
    const here = cafeOf();
    // Walkthrough P2-7: one that gave up says why, and its step addresses that instead of repeating the start.
    const stoppedLines = stopped.map((s) => {
      const step = s.failure ? startFailureStep(s.agent, s.failure, resumeCommand(s, here)) : undefined;
      return `stopped ${s.agent.padEnd(6)} ${s.name ?? "(unreadable .cafe)"} ${s.dir}${s.access === "workspace-write" ? " (may edit files)" : ""}${step ? `\n    could not start last time: ${step.why}` : ""}\n    next: ${step?.next ?? resumeCommand(s, here)}`;
    });
    if (ws.length || stopped.length) {
      const line = (w: SupervisedWorker) => {
        const state = workerStartupText(w);
        const target = w.rosterDir && w.member
          ? `${basename(w.rosterDir) || w.rosterDir}/${w.member} (roster: ${w.rosterDir}${w.cwd && w.cwd !== w.rosterDir ? `; cwd: ${w.cwd}` : ""})`
          : `${w.dir}#${w.slot}`;
        const head = `${state} ${String(w.agent ?? "pi").padEnd(6)} pid=${w.pid ?? "-"} restarts=${w.restarts} ${target}${w.joinedThread ? ` (joined from Codex session ${w.joinedThread})` : ""}`;
        // A failed or restarting worker says why, in its own words, and where the full log is (#82).
        const why = !w.running && w.lastError ? `\n    ${String(w.lastError).split("\n").join("\n    ")}\n    log: ${w.log}` : "";
        const observation = w.dialogCancellations;
        const notice = observation ? `\n    ${headlessDialogCancellationText(w.member ?? `worker #${w.slot}`, observation.count)} (last at ${time(observation.at)})` : "";
        return head + notice + why;
      };
      out([...ws.map(line), ...stoppedLines].join("\n"), ws);
      return;
    }
    // A TUI / session-host Agent is registered directly, not supervised: say so instead of a bare (none).
    const registered = await api<any[]>("/api/agents").then((as) => as.filter((a) => a.role === "barista").length).catch(() => 0);
    out(`(no supervised workers)${registered ? `\n${registered} registered barista(s) are connected; run \`cafe agents\` to list them` : ""}`, ws);
  });
barista
  .command("run")
  .description("run a Codex / Claude Code Barista in the foreground (what `barista start --agent codex|claude` supervises)")
  .requiredOption("--agent <name>", "codex or claude")
  .option("--dir <dir>", "directory whose .cafe gives the identity (and where the agent works)", process.cwd())
  .option("--write", "allow editing files in --dir (default: read-only)")
  .option("--model <model>", "model to use")
  .addOption(tuiOption())
  .addOption(tuiThreadOption())
  .option("--member <name>", "register as this roster member")
  .option("--team-dir <dir>", "directory holding the roster .cafe (with --member)")
  .action(async (o, command: Command) => {
    if (!BRIDGED_AGENTS.includes(o.agent)) throw usageError(command, `--agent must be ${BRIDGED_AGENTS.join(" or ")}`);
    assertTuiAgent(command, o);
    if (!process.env.CAFE_DAEMON && !replacedItself()) await ensureDaemon(); // see session-host
    if (o.member) process.env.CAFE_TEAM_MEMBER = o.member;
    if (o.teamDir) process.env.CAFE_TEAM_DIR = resolve(o.teamDir);
    const { stop } = await runBridge({
      agent: o.agent as AgentKind,
      dir: o.dir,
      daemon: base().replace(/^https?:\/\//, ""),
      token: process.env.CAFE_TOKEN,
      access: o.write ? "workspace-write" : "read-only",
      model: o.model,
      tui: !!o.tui,
      thread: o.thread,
    });
    let quitting = false;
    const quit = async () => {
      if (quitting) return;
      quitting = true;
      await stop();
      process.exit(0);
    };
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
  });
}
