import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { LeftoverProcess } from "@cafe/protocol/views";

const execFileAsync = promisify(execFile);

/**
 * The processes that carry a background member's environment. Agent runtimes start each shell command
 * in a process group of its own, so what a command leaves in the background survives the member's stop.
 *
 * They are named, never ended: whatever the member started inherits the same variables, also a tmux
 * server, an editor or a preview a person is looking at. `ps` output with environments stays in this
 * function. `undefined`: the process table could not be read, so nothing is known.
 */
export async function leftoverProcesses(teamDir: string, members: readonly string[], daemonAddr: string, ps = "/bin/ps"): Promise<LeftoverProcess[] | undefined> {
  const run = async (args: string[]) =>
    (await execFileAsync(ps, args, { encoding: "utf8", timeout: 5_000, maxBuffer: 64 * 1024 * 1024 })).stdout.split("\n");
  const row = /^\s*(\d+)\s+(.*)$/;
  try {
    const owner = new Map<number, string>();
    // `e` prints the environment after the command, on macOS and on Linux.
    for (const line of await run(["axeww", "-o", "pid=,command="])) {
      const [, pid, text] = row.exec(line) ?? [];
      if (!pid || !text || Number(pid) === process.pid) continue;
      const has = (name: string, value: string) => `${text} `.includes(` ${name}=${value} `);
      if (!has("CAFE_HEADLESS", "1") || !has("CAFE_DAEMON", daemonAddr) || !has("CAFE_TEAM_DIR", teamDir)) continue;
      const member = members.find((name) => has("CAFE_TEAM_MEMBER", name));
      if (member) owner.set(Number(pid), member);
    }
    if (!owner.size) return [];
    // Asked again without the environment: the two cannot be told apart in one line.
    // Exit status 1 is `ps` saying that every one of them is gone by now.
    const commands = await run(["-ww", "-o", "pid=,command=", "-p", [...owner.keys()].join(",")])
      .catch((error: { code?: unknown }) => { if (error.code === 1) return []; throw error; });
    return commands.flatMap((line) => {
      const [, pid, text] = row.exec(line) ?? [];
      const member = pid && owner.get(Number(pid));
      if (!member || !text) return [];
      const [program, first] = text.split(/\s+/);
      // The first argument only when it reads like a script's path: a URL can carry a password.
      const command = [program!, ...(first && /^[\w./][\w./+-]*$/.test(first) ? [first] : [])].map((word) => basename(word)).join(" ");
      return [{ member, pid: Number(pid), command }];
    });
  } catch {
    return undefined;
  }
}
