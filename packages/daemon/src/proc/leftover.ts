import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { LeftoverProcess } from "@cafe/protocol/views";
import { parseLstartUtc } from "./processStart.ts";

const execFileAsync = promisify(execFile);

/** Every background agent of a Home has a file of its own here; its path in the environment names both. */
const IDENTITY = /\sCAFE_AGENT_RESUME_FILE=(\/.*?)\/agent-identities\/([0-9a-f]{64})\.json(?=\s|$)/;
const RUNTIMES = new Set(["pi", "omp", "codex", "claude"]);

/**
 * `ps` prints the variables one after another and escapes nothing, so where a value with a space ends
 * cannot be told, and what follows may be anyone's secret. Read only values that have no space.
 */
const variable = (text: string, name: string) => new RegExp(`\\s${name}=(\\S+)`).exec(text)?.[1];

function isRuntime(text: string): boolean {
  const [program = "", script = ""] = text.split(/\s+/, 2);
  const name = basename(program);
  return RUNTIMES.has(name) || ((name === "node" || name === "bun") && RUNTIMES.has(basename(script).replace(/\.[cm]?js$/, "")));
}

/**
 * The programs this Home's background agents started that outlived them (#553): the agent does not run
 * now, or runs again since a later time. Agent runtimes start each shell command in a process group of
 * its own, so what a command leaves in the background survives the agent's stop.
 *
 * They are named, never ended: the mark is inherited, so it does not say who uses a program now. A
 * runtime's own shared service (oh-my-pi keeps one for all its sessions) and what that service starts
 * are left out for the same reason. `ps` output with environments stays in this function.
 * `undefined`: the process table could not be read. An empty list means none was found, not that there
 * is none: macOS hides the environment of system programs and of programs that rename themselves.
 *
 * `running`: the agents at work now, by the name of their identity file, with their process.
 */
export async function leftoverProcesses(home: string, running: ReadonlyMap<string, number>, ps = "/bin/ps"): Promise<LeftoverProcess[] | undefined> {
  // A fixed locale: without one macOS escapes non-ASCII paths; in another one `lstart` is not readable.
  const env = { ...process.env, LC_ALL: "C.UTF-8", TZ: "UTC" };
  const run = async (args: string[]) =>
    (await execFileAsync(ps, args, { encoding: "utf8", env, timeout: 5_000, maxBuffer: 64 * 1024 * 1024 })).stdout.split("\n");
  const realHomes = new Map<string, string>();
  const real = (path: string) => {
    let found = realHomes.get(path);
    if (found === undefined) {
      try { found = realpathSync(path); } catch { found = path; }
      realHomes.set(path, found);
    }
    return found;
  };
  try {
    const table = new Map<number, { parent: number; started: string; text: string }>();
    // `e` prints the environment after the command, on macOS and on Linux.
    for (const line of await run(["axeww", "-o", "pid=,ppid=,lstart=,command="])) {
      const [, pid, parent, started, text] = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.*)$/.exec(line) ?? [];
      if (text) table.set(Number(pid), { parent: Number(parent), started: started!, text });
    }
    if (!table.size) return undefined;
    /** At work under this daemon, or part of an agent runtime. */
    const accountedFor = (pid: number) => {
      const seen = new Set<number>();
      for (let at = pid; at > 1 && !seen.has(at); at = table.get(at)?.parent ?? 0) {
        seen.add(at);
        if (at === process.pid || isRuntime(table.get(at)?.text ?? "")) return true;
      }
      return false;
    };
    const found = new Map<number, Omit<LeftoverProcess, "pid" | "command">>();
    for (const [pid, { started, text }] of table) {
      const [, itsHome, agent] = IDENTITY.exec(text) ?? [];
      if (!itsHome || real(itsHome) !== real(home) || accountedFor(pid)) continue;
      const startedAt = parseLstartUtc(started);
      if (startedAt === null) continue;
      const now = running.get(agent!);
      if (now !== undefined) {
        // Both times are from this one table, so they compare exactly.
        const since = parseLstartUtc(table.get(now)?.started ?? "");
        if (since === null || startedAt >= since) continue;
      }
      const member = variable(text, "CAFE_TEAM_MEMBER");
      const dir = variable(text, "CAFE_AGENT_DIR");
      found.set(pid, { startedAt: startedAt * 1000, ...(dir ? { dir: decodeURIComponent(dir) } : {}), ...(member ? { member } : {}) });
    }
    if (!found.size) return [];
    // Asked again without the environment: the two cannot be told apart in one line.
    // Exit status 1 is `ps` saying that every one of them is gone by now.
    const commands = await run(["-ww", "-o", "pid=,command=", "-p", [...found.keys()].join(",")])
      .catch((error: { code?: unknown }) => { if (error.code === 1) return []; throw error; });
    return commands.flatMap((line) => {
      const [, pid, text] = /^\s*(\d+)\s+(.*)$/.exec(line) ?? [];
      const known = pid && found.get(Number(pid));
      if (!known || !text) return [];
      const [program, first] = text.split(/\s+/);
      // The first argument only when it reads like a script's path: any other word can be a secret.
      const command = [program!, ...(first && /^(\.{0,2}\/[\w./+-]+|[\w-]+\.([cm]?[jt]sx?|py|rb|sh))$/.test(first) ? [first] : [])].map((word) => basename(word)).join(" ");
      return [{ pid: Number(pid), command, ...known }];
    });
  } catch {
    return undefined;
  }
}
