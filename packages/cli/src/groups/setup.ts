import { Command } from "commander";
import { CAFE_FILE_NAME } from "@cafe/protocol/cafe-file";
import { protocolAdvice } from "@cafe/protocol/protocol-advice";
import { tlsLine } from "../tls-line.ts";
import { drainAdvice } from "../update-line.ts";

import { api, base, ownDaemonRunning, out, rootLine, threadCount } from "../context.ts";

/** Round 92 (#319 v9 E2): the `setup` commands, registered by main.ts in their original order. */
export function registerSetup(program: Command): void {

program
  .command("init")
  .argument("[dir]", "directory to initialise (default: the current directory)")
  .description("create a .cafe identity file and print the next step")
  .option("--name <name>", "agent name (default: the directory name)")
  .option("--description <text>", "what this agent owns and can answer")
  .option("--tags <list>", "comma-separated tags")
  .option("--scope <list>", "comma-separated paths this agent covers")
  .option("--role <role>", "barista or customer", "barista")
  .option("--concurrency <n>", "headless worker processes", "1")
  .option("-y, --yes", "use the defaults without asking")
  .option("--force", "replace a standalone identity after saving a backup (preserves team rosters)")
  .option("--gitignore", "add .cafe to this directory's .gitignore")
  .action(async (dir: string | undefined, o) => {
    const res = await (await import("../init.ts")).runInit({ dir, name: o.name, description: o.description, tags: o.tags, scope: o.scope, role: o.role, concurrency: o.concurrency, yes: o.yes, force: o.force, gitignore: o.gitignore });
    const result = res.gitignoreOnly
      ? res.gitignoreFile ? `added ${CAFE_FILE_NAME} to ${res.gitignoreFile}` : `${res.file} is already ignored`
      : res.backupFile ? `replaced ${res.file}\nbackup: ${res.backupFile}` : `created ${res.file}`;
    out(`${result}\n\nnext:\n${res.next.map((s) => `  ${s}`).join("\n")}`, res);
  });

program
  .command("status")
  .description("one screen: daemon, version, router, root, traffic, pending config and the next command")
  .action(async () => {
    if (!(await ownDaemonRunning())) {
      out(`cafe daemon is not running\nnext: cafe daemon start`, { running: false, base: base() });
      process.exitCode = 1;
      return;
    }
    // Health crosses protocol versions. See an active handover before requesting anything that could
    // reject the old protocol or auto-restart this daemon; keep the usual protocol gate otherwise.
    const probe = await api<any>("/api/health", {}, { probe: true });
    const mismatch = protocolAdvice(probe, false);
    const describeDaemon = (h: typeof probe, drain: ReturnType<typeof drainAdvice>) =>
      `daemon:  ${h.host}${h.isRoot ? " (root)" : ""} at ${base()}, cafe ${h.version}${drain ? ` — ${drain.detail}` : ""}`;
    const probeDrain = drainAdvice(probe);
    if (probeDrain?.handover && mismatch) {
      return out(`${describeDaemon(probe, probeDrain)}\nprotocol: ${mismatch.message}\nnext:    ${probeDrain.next}`, { running: true, health: probe, mismatch: mismatch.message, next: probeDrain.next });
    }
    const [h, snap, cfg] = await Promise.all([
      mismatch ? api<any>("/api/health") : probe,
      api<any>("/api/snapshot"),
      api<any>("/api/config").catch(() => undefined),
    ]);
    const pending: Array<{ key: string; mode: string }> = cfg?.pending ?? [];
    const drain = drainAdvice(h);
    const lines = [
      describeDaemon(h, drain),
      `router:  ${h.routerLoading ? "loading (Orders wait for it)" : `${h.router}${h.model ? ` (${h.model})` : ""}`}${h.error ? ` — ${h.error}` : ""}`,
      `root:    ${h.isRoot ? "this machine is the hub" : rootLine(h)}`,
      `tls:     ${tlsLine(h.tls)}`,
      `traffic: ${threadCount(h, snap.threads.length)} thread(s), ${snap.agents.length} agent(s), ${snap.daemons.length} machine(s)`,
    ];
    if (pending.length) {
      lines.push(`pending: ${pending.map((p) => `${p.key} (${p.mode})`).join(", ")}`);
      if (!drain) lines.push("next:    cafe config apply (hot keys) or cafe daemon restart");
    } else {
      lines.push("pending: none; config.yml and the running daemon agree");
    }
    if (snap.webStale) lines.push(`web:     the built UI on disk is newer${drain ? "" : "; cafe daemon restart"}`);
    if (drain) lines.push(`next:    ${drain.next}`);
    out(lines.join("\n"), { running: true, health: h, threads: snap.threads.length, ...(typeof h.metrics?.threadsTotal === "number" ? { threadsTotal: h.metrics.threadsTotal } : {}), agents: snap.agents.length, machines: snap.daemons.length, pending, webStale: !!snap.webStale });
  });
}
