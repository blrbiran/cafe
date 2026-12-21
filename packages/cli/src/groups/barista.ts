import { basename, resolve } from "node:path";
import { Command } from "commander";
import { headlessDialogCancellationText } from "@cafe/protocol";
import type { WorkerInfo } from "../../../daemon/src/supervisor.ts";
import { BRIDGED_AGENTS, runBridge, type AgentKind } from "../bridge/barista.ts";

import { api, awaitBarista, base, ensureDaemon, localDaemon, out, requireProtocol, stoppedAgents, time } from "../context.ts";
import { cafeOf, resumeCommand, startFailureStep } from "../start-next.ts";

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
  .option("--tui", "codex only: attach to the Codex TUI session already running in --dir (this command does not open a UI)")
  .option("--thread <id>", "with --tui: the Codex thread to use (required when --dir has more than one idle session)")
  .action(async (o) => {
    // #461: without --agent the daemon uses the runtime this agent last ran with (it checks --model/--tui then).
    const native = BRIDGED_AGENTS.includes(o.agent);
    if (o.model && o.agent && !native) throw new Error("--model is for --agent codex or claude");
    if (o.tui && o.agent && o.agent !== "codex") throw new Error("--tui is for --agent codex; for Claude Code run `cafe claude install`");
    if (o.thread && !o.tui) throw new Error("--thread needs --tui");
    if (o.tui && (o.write || o.model)) throw new Error("--tui uses the session's own model and permissions; drop --write / --model");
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
      if (!probe.ok) throw new Error(`cannot start a Codex TUI barista: ${probe.error}\nnext: start codex in ${dir} (or pass --thread <id>) and run this command again`);
    }
    // The daemon accepts only cafe's own agents (#65), so the agent name is what it gets — never a
    // free-form executable path.
    const spec = {
      ...(o.agent ? { agent: o.agent } : {}),
      ...(o.write ? { access: "workspace-write" } : {}),
      ...(o.model ? { model: o.model } : {}),
      ...(o.tui ? { tui: true } : {}),
      ...(o.thread ? { thread: o.thread } : {}),
      ...(o.member ? { member: o.member } : {}),
      ...(o.teamDir ? { teamDir: resolve(o.teamDir) } : {}),
    };
    if (o.member) await requireProtocol();
    const ws = await api<WorkerInfo[]>("/api/baristas", { method: "POST", body: JSON.stringify({ dir, ...spec }) });
    // #461: say what actually started (the daemon may have resumed the remembered runtime and access).
    const runtime = ws[0]?.agent ?? o.agent ?? "pi";
    const how = o.tui ? " (answers in the running Codex session)" : ws[0]?.access === "workspace-write" || o.write ? " (may edit files)" : " (read-only)";
    // A member's cwd is the roster entry's dir, not --dir; that check belongs to `cafe team status`.
    if (o.member) {
      out(`started ${ws.length} worker(s) in ${dir}${how}`, ws);
      return;
    }
    // "started" must mean it came up: wait for it to register, or report how it failed (#82).
    // #469: the daemon may resume the agent where it last ran, another directory of its .cafe tree.
    const ranIn = ws[0]?.dir ?? dir;
    const moved = ranIn !== dir ? `\nnote: it last ran in ${ranIn}, so it runs there; to run it in ${dir}, pass the options you want there; they are then exactly what you pass (e.g. --agent ${runtime}${ws[0]?.access === "workspace-write" ? " --write" : ""})` : "";
    const outcome = await awaitBarista(ranIn);
    if (outcome.failed) {
      await api(`/api/baristas?dir=${encodeURIComponent(ranIn)}`, { method: "DELETE" }).catch(() => {});
      // Walkthrough P2-4: the step addresses the failure (the same start would fail the same way).
      const lastError = outcome.failed.lastError ?? "it exited at once";
      const step = startFailureStep(runtime, { reason: lastError, ...(outcome.failed.probeCode ? { code: outcome.failed.probeCode } : {}) }, resumeCommand({ dir: ranIn, cafe: cafeOf(ranIn) ?? "" }, cafeOf()));
      const said = lastError.split("\n").filter((line) => !line.startsWith("next: ")).join("\n");
      throw new Error(`the ${runtime} Barista in ${ranIn} could not start:\n${said}${said.includes(step.why) ? "" : `\n${step.why}`}\nlog: ${outcome.failed.log}\nnext: ${step.next}`);
    }
    const retrying = outcome.retrying;
    if (retrying) {
      return out(`the read-only ${runtime} check has not passed yet; Cafe will try again automatically\nnext: cafe barista list`, ws.map((worker) => worker.slot === retrying.slot ? retrying : worker));
    }
    const ready = outcome.agent ? `; registered as ${outcome.agent}` : "; not registered yet (check `cafe barista list` and `cafe agents`)";
    const warnings = Array.isArray(ws) ? ws.map((worker: { warning?: string }) => worker.warning).filter(Boolean) as string[] : [];
    out(`started ${ws.length} ${runtime} worker(s) in ${ranIn}${how}${ready}${warnings.length ? `\nwarning: ${warnings.join("; ")}` : ""}${moved}`, ws);
  });
barista
  .command("stop")
  .description("stop (pause) the agent of a directory's .cafe, wherever in its project it runs")
  .option("--dir <dir>", "a directory of the agent's project", process.cwd())
  .action(async (o) => {
    const dir = resolve(o.dir);
    const res = await api<{ stopped: number }>(`/api/baristas?dir=${encodeURIComponent(dir)}`, { method: "DELETE" });
    // #469: the agent of this directory's .cafe stops wherever in its tree it runs; nothing stopped is said.
    out(res.stopped ? `stopped ${res.stopped} worker(s)` : `no agent of ${dir} is running\nnext: cafe barista list`, res);
  });
barista
  .command("list")
  .alias("ls")
  .description("list supervised headless workers (not all agents; see `cafe agents`)")
  .action(async () => {
    const ws = await api<WorkerInfo[]>("/api/baristas");
    // #461: agents a person stopped are listed too, with the command that brings them back as they ran.
    const stopped = await stoppedAgents();
    const here = cafeOf();
    // Walkthrough P2-7: one that gave up says why, and its step addresses that instead of repeating the start.
    const stoppedLines = stopped.map((s) => {
      const step = s.failure ? startFailureStep(s.agent, s.failure, resumeCommand(s, here)) : undefined;
      return `stopped ${s.agent.padEnd(6)} ${s.name ?? "(unreadable .cafe)"} ${s.dir}${s.access === "workspace-write" ? " (may edit files)" : ""}${step ? `\n    could not start last time: ${step.why}` : ""}\n    next: ${step?.next ?? resumeCommand(s, here)}`;
    });
    if (ws.length || stopped.length) {
      const line = (w: WorkerInfo) => {
        // #242: a worker waiting on a transient probe failure says it is retrying, not just "waiting".
        const state = `${w.state ?? (w.running ? "running" : "waiting")}${w.probeRetries ? ` (probe retry ${w.probeRetries}/${w.probeRetryLimit ?? "?"})` : ""}`;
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
  .option("--tui", "codex only: attach to the Codex TUI session already running in --dir (this command does not open a UI)")
  .option("--thread <id>", "with --tui: the Codex thread to use (required when --dir has more than one idle session)")
  .option("--member <name>", "register as this roster member")
  .option("--team-dir <dir>", "directory holding the roster .cafe (with --member)")
  .action(async (o) => {
    if (!BRIDGED_AGENTS.includes(o.agent)) throw new Error(`--agent must be ${BRIDGED_AGENTS.join(" or ")}`);
    if (!process.env.CAFE_DAEMON) await ensureDaemon();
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
