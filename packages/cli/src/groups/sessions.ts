import { Command } from "commander";
import type { HostMessage } from "../bridge/session-host.ts";

import { base, ensureDaemon } from "../context.ts";
import { replacedItself } from "../self-replace.ts";

/** Round 92 (#319 v9 E2): the `sessions` commands, registered by main.ts in their original order. */
export function registerSessions(program: Command): void {
program
  .command("session-host", { hidden: true })
  .description("serve Orders to a running interactive session (run by the cafe Claude Code plugin); JSON lines on stdout")
  .requiredOption("--agent <name>", "which agent hosts the session, e.g. claude")
  .option("--dir <dir>", "the session's working directory", process.cwd())
  .option("--pid <pid>", "pid of the session (default: the parent process)")
  .action(async (o) => {
    const send = (m: HostMessage) => {
      try {
        process.stdout.write(JSON.stringify(m) + "\n");
      } catch {
        void quit();
      }
    };
    let stop: (() => Promise<void>) | undefined;
    let quitting = false;
    const quit = async () => {
      if (quitting) return;
      quitting = true;
      await stop?.().catch(() => {});
      process.exit(0);
    };
    process.on("SIGINT", quit);
    process.on("SIGTERM", quit);
    process.stdout.on("error", () => void quit()); // the session went away
    // The session that started us exited (we were re-parented): leave the network.
    const parent = process.ppid;
    setInterval(() => {
      if (process.ppid !== parent) void quit();
    }, 2000).unref();
    // A session that replaced itself redials: an update can still be in progress.
    if (!process.env.CAFE_DAEMON && !replacedItself()) await ensureDaemon();
    ({ stop } = await (await import("../bridge/session-host.ts")).runSessionHost({
      agent: o.agent,
      dir: o.dir,
      daemon: base().replace(/^https?:\/\//, ""),
      token: process.env.CAFE_TOKEN,
      pid: o.pid ? Number(o.pid) : parent,
      send,
    }));
  });
}
