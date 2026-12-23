import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CafeFileError, findCafeFile, readCafeFile } from "@cafe/protocol/cafe-file";
import { findExecutable } from "../../daemon/src/proc/runtime-probe.ts";
import type { StartFailure, StoppedAgent } from "../../daemon/src/supervisor.ts";
import type { AgentRecord } from "@cafe/protocol";
import { isAddressLabel } from "@cafe/protocol/names";
import { api, localDaemon } from "./context.ts";
import { shellWord } from "@cafe/protocol/shell";

/**
 * #458/#461 (spec 2026-12-20 remembered agents §3.4): the one rule for "how do I get an agent to
 * answer", for `cafe agents` with nobody online and for an ask nobody could take. In order:
 *   1. an agent a person stopped (the daemon remembers how it ran): by the asked name, or with no
 *      name, the one of this directory's `.cafe`; a plain `cafe barista start` resumes it;
 *   2. this directory's `.cafe`: a team roster, an agent never started here, an asker's identity;
 *   3. nothing known: undefined (the caller keeps its generic step).
 * A directory with a `.cafe` is never told to run `cafe init --yes` (it would fail there).
 */
export async function startAgentNext(
  stoppedAgents: () => Promise<StoppedAgent[]>,
  opts: { target?: string; cwd?: string } = {},
): Promise<{ next: string; stopped: boolean } | undefined> {
  const cwd = resolve(opts.cwd ?? process.cwd());
  const here = cafeHere(cwd);
  const stopped = await stoppedAgents().catch(() => [] as StoppedAgent[]);
  const name = opts.target?.split("@")[0]?.split("#")[0];
  const resume = (s: StoppedAgent) => {
    const command = resumeCommand(s, here?.real);
    // Walkthrough P2-7: an agent whose last start failed gets the step for that failure, not the same start.
    if (s.failure) {
      const step = startFailureStep(s.agent, s.failure, command);
      return { stopped: true, next: `${s.name ?? "it"} could not start last time (${step.why}): ${step.next}` };
    }
    return { stopped: true, next: `start ${s.name ?? "it"} again as it last ran (${s.agent}${s.access === "workspace-write" ? ", may edit files" : ""}): ${command}` };
  };
  // `cafe` is the daemon's key (the realpath of the agent's .cafe); it matches here only on this machine.
  const match = name ? stopped.find((s) => s.name === name) : stopped.find((s) => s.cafe === here?.real);
  if (match) return resume(match);
  if (!here) {
    // Nobody named and nothing here: the agents a person stopped are the likely answer (review I2).
    if (name || !stopped.length) return undefined;
    return stopped.length === 1 ? resume(stopped[0]!) : { stopped: true, next: `${stopped.length} agents are stopped: cafe barista list shows them, each with the command that starts it again` };
  }
  const at = here.dir === cwd ? "" : ` --dir ${shellWord(here.dir)}`;
  const step = (next: string) => ({ stopped: false, next });
  if (here.broken) return name ? undefined : step(`fix this directory's .cafe first: ${here.broken.split("\n")[0]}`);
  if (here.team) return step(`start the team: cafe team start${at}`);
  if (here.role === "customer") return step(`this directory asks as ${here.name}; agents run in their own project directories: in one, \`cafe init --yes\` then \`cafe barista start --agent codex\``);
  // Asked for someone else: this directory's agent is not the answer, and init would fail here.
  if (name && name !== here.name) return step(`${name} is not running; start it in its own directory: cafe barista start --dir <its directory> (add --agent codex, claude, pi or omp the first time)`);
  return step(`start ${here.name}, this directory's agent: cafe barista start${at} --agent codex (or --agent claude, pi, omp)`);
}

/** #499: a display name may hold spaces, which no address can: say so and give the address, never "it is not running". */
export async function displayNameNext(target: string | undefined): Promise<string | undefined> {
  const name = target?.split("@")[0]?.split("#")[0]?.trim();
  if (!name || isAddressLabel(name)) return undefined;
  const agents = await api<AgentRecord[]>("/api/agents").catch(() => []);
  const same = agents.filter((agent) => agent.displayName === name);
  return same.length ? `"${name}" is a display name, not an address; ask it with --to ${same.map((agent) => agent.address).join(" or --to ")}` : undefined;
}

function cafeHere(cwd: string): { dir: string; real?: string; name: string; role: string; team: boolean; broken?: string } | undefined {
  try {
    const file = findCafeFile(cwd);
    if (!file) return undefined;
    const doc = readCafeFile(file);
    return { dir: dirname(file), real: realpathSync(file), name: doc.name, role: doc.role, team: !!doc.team };
  } catch (error) {
    return error instanceof CafeFileError ? { dir: dirname(error.file), name: "", role: "", team: false, broken: error.detail } : undefined;
  }
}

/**
 * #469 (spec 2026-12-20 one agent per .cafe §2.3): the one command that starts a stopped agent again as
 * it last ran. `--dir` only locates the agent (the daemon starts it where it last ran), so it is left out
 * where this directory's `.cafe` is the agent's. `hereCafe` is the realpath of the `.cafe` found from the cwd.
 */
export function resumeCommand(s: Pick<StoppedAgent, "dir" | "cafe">, hereCafe: string | undefined): string {
  return `cafe barista start${hereCafe === s.cafe ? "" : ` --dir ${shellWord(s.dir)}`}`;
}

/** The realpath of the `.cafe` the directory `cwd` belongs to, if any. */
export function cafeOf(cwd: string = process.cwd()): string | undefined {
  return cafeHere(resolve(cwd))?.real;
}

/**
 * Walkthrough P2-4/P2-7: the one rule for "this agent could not start; what now", for `cafe barista
 * start`, `cafe barista list`, `cafe agents` and `cafe ask`. `retry` is the command that starts it
 * again as it last ran. Never just the same start:
 *   - pi/omp missing on the daemon's PATH while this shell finds it: the daemon was started before it
 *     was installed (a process keeps the PATH it started with), so restart the daemon first;
 *   - missing everywhere: install it, or run the agent on another runtime;
 *   - the failure's own `next:` (e.g. `codex login`);
 *   - otherwise the log, or another runtime.
 */
export function startFailureStep(agent: string, failure: StartFailure, retry: string, path = process.env.PATH ?? ""): { why: string; next: string } {
  const lines = failure.reason.split("\n").map((line) => line.trim()).filter(Boolean);
  const why = (lines.find((line) => !/^(next|log):/.test(line)) ?? "it exited at once").replace(/^cafe: /, "").slice(0, 200);
  const other = `${retry} --agent ${agent === "codex" ? "claude" : "codex"}`;
  if (failure.code === "not_found" && (agent === "pi" || agent === "omp")) {
    if (localDaemon() && findExecutable(agent, path)) {
      return { why: `the daemon was started before ${agent} was installed and does not see it yet`, next: `cafe daemon restart && ${retry}` };
    }
    return { why, next: `install ${agent}, then ${retry}; or run it on another agent: ${other}` };
  }
  const own = lines.find((line) => line.startsWith("next: "))?.slice("next: ".length);
  return { why, next: own ?? `see its log for why; or run it on another agent: ${other}` };
}
