import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { findCafeFile, readCafeFile } from "@cafe/protocol/cafe-file";
import type { StoppedAgent } from "../../daemon/src/supervisor.ts";
import { shellWord } from "./shell.ts";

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
  const resume = (s: StoppedAgent) => ({
    stopped: true,
    next: `start ${s.name ?? "it"} again as it last ran (${s.agent}${s.access === "workspace-write" ? ", may edit files" : ""}): ${resumeCommand(s, here?.real)}`,
  });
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
  if (here.team) return step(`start the team: cafe team start${at}`);
  if (here.role === "customer") return step(`this directory asks as ${here.name}; agents run in their own project directories: in one, \`cafe init --yes\` then \`cafe barista start --agent codex\``);
  // Asked for someone else: this directory's agent is not the answer, and init would fail here.
  if (name && name !== here.name) return step(`${name} is not running; start it in its own directory: cafe barista start --dir <its directory> (add --agent codex, claude, pi or omp the first time)`);
  return step(`start ${here.name}, this directory's agent: cafe barista start${at} --agent codex (or --agent claude, pi, omp)`);
}

function cafeHere(cwd: string): { dir: string; real?: string; name: string; role: string; team: boolean } | undefined {
  try {
    const file = findCafeFile(cwd);
    if (!file) return undefined;
    const doc = readCafeFile(file);
    return { dir: dirname(file), real: realpathSync(file), name: doc.name, role: doc.role, team: !!doc.team };
  } catch {
    return undefined;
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
