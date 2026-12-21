import { Command } from "commander";
import { CAFE_FILE_NAME } from "@cafe/protocol/cafe-file";
import { protocolAdvice } from "@cafe/protocol/protocol-advice";
import { tlsLine } from "../tls-line.ts";
import { drainAdvice } from "../update-line.ts";

import { api, base, ownDaemonRunning, out, requireProtocol, rootLine, threadCount } from "../context.ts";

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
    const scope = process.env.CAFE_DAEMON ? undefined : (await import("../local-management.ts")).captureHome();
    const local = scope && await scope.status();
    if (scope ? !local?.instance : !(await ownDaemonRunning())) {
      const issue = scope?.configIssue();
      out(`cafe daemon is not running\n${issue?.message ?? "next: cafe daemon start"}`, { running: false, base: local?.target ?? (issue ? undefined : base()), ...(issue ? { configError: issue.message } : {}) });
      process.exitCode = 1;
      return;
    }
    const address = local?.instance?.url ?? base();
    const h = local?.instance?.health ?? await api<any>("/api/health", {}, { probe: true });
    const drain = drainAdvice(h);
    const describeDaemon = () => `daemon:  ${h.host}${h.isRoot ? " (root)" : ""} at ${address}, cafe ${h.version}${drain ? ` — ${drain.detail}` : ""}`;
    // Status reports what is already running, never restarting it to get more information.
    const mismatch = protocolAdvice(h, !!scope);
    if (mismatch) {
      // Keep the explicit-target CLI error contract outside handovers.
      if (!scope && !drain?.handover) await requireProtocol({ origin: address, proof: h, readOnly: true });
      const next = drain?.handover ? drain.next : mismatch.next;
      return out(`${describeDaemon()}\nprotocol: ${mismatch.message}${next ? `\nnext:    ${next}` : ""}`, { running: true, base: address, health: h, mismatch: mismatch.message, next });
    }
    const issue = scope?.configIssue();
    if (issue) return out(`${describeDaemon()}\n${issue.message}`, { running: true, base: address, health: h, configError: issue.message });
    const opts = { readOnly: true };
    const [snap, cfg] = await Promise.all([
      api<any>("/api/snapshot", {}, opts).catch(() => undefined),
      api<any>("/api/config", {}, opts).catch(() => undefined),
    ]);
    const pending: Array<{ key: string; mode: string }> | undefined = cfg?.pending;
    const threads = snap ? threadCount(h, snap.threads.length) : undefined;
    const lines = [
      describeDaemon(),
      `router:  ${h.routerLoading ? "loading (Orders wait for it)" : `${h.router}${h.model ? ` (${h.model})` : ""}`}${h.error ? ` — ${h.error}` : ""}`,
      `root:    ${h.isRoot ? "this machine is the hub" : rootLine(h)}`,
      `tls:     ${tlsLine(h.tls)}`,
      snap ? `traffic: ${threads} thread(s), ${snap.agents.length} agent(s), ${snap.daemons.length} machine(s)` : "traffic: unavailable",
    ];
    if (!pending) lines.push("pending: could not read the running configuration");
    else if (pending.length) {
      lines.push(`pending: ${pending.map((p) => `${p.key} (${p.mode})`).join(", ")}`);
      if (!drain) lines.push(pending.every((p) => p.mode === "restart-required") ? "next:    cafe daemon restart" : "next:    cafe config apply (hot keys) or cafe daemon restart");
    } else {
      lines.push("pending: none; config.yml and the running daemon agree");
    }
    if (snap?.webStale) lines.push(`web:     the built UI on disk is newer${drain ? "" : "; cafe daemon restart"}`);
    if (drain) lines.push(`next:    ${drain.next}`);
    out(lines.join("\n"), { running: true, base: address, health: h, ...(snap ? { threads: snap.threads.length, agents: snap.agents.length, machines: snap.daemons.length, webStale: !!snap.webStale } : {}), ...(typeof h.metrics?.threadsTotal === "number" ? { threadsTotal: h.metrics.threadsTotal } : {}), pending });
  });
}
