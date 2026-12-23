import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Command, Option } from "commander";
import { MAX_DRAIN_MS, PROTOCOL_VERSION, type DaemonRecord } from "@cafe/protocol";
import { integerOption, secondsOption } from "../numeric-options.ts";
import { installVersion } from "../launch.ts";
import { cafeHome, type ConfigDiff, describeConfigChange, loadConfig, patchConfig, setConfigValue } from "../../../daemon/src/config.ts";
import { authorizeDaemonStart } from "../../../daemon/src/daemon-stop.ts";
import { fingerprintOf, issueLeaf, localAddresses, SAN_REQUIREMENT, sanList, validSanName } from "../../../daemon/src/tls/certs.ts";
import { CliError, PlainCliError } from "../errors.ts";
import { readLeaf, tlsPaths, writeLeaf } from "../../../daemon/src/tls/store.ts";
import { readTlsConfig } from "../../../daemon/src/tls/trust.ts";
import { tlsLine } from "../tls-line.ts";
import { webLine } from "../web-line.ts";

import { protocolAdvice } from "@cafe/protocol/protocol-advice";
import { api, assertNotForeign, awaitManagedStart, cafeVersion, ensureDaemon, healthy, out, rootLine, stdoutLogMark, threadCount, versionLines } from "../context.ts";
import { captureHome, localStatusApi } from "../local-management.ts";
import { entryHere } from "../context.ts";
import { drainAdvice, updateLines } from "../update-line.ts";

/** Round 92 (#319 v9 E2): the `daemon` commands, registered by main.ts in their original order. */
export function registerDaemon(program: Command): void {
  const here = entryHere();

const daemon = program.command("daemon").description("manage the local daemon");
daemon
  .command("run")
  .description("run the daemon in the foreground")
  .option("--root", "run as the Root Daemon")
  .option("--port <port>", "listen port (0 picks a free one)", integerOption(0, 65_535))
  .action(async (o) => {
    const { runDaemon, TrialSuperseded, DaemonStartStopped } = await import("@cafe/daemon");
    // Round 172 (#27 A2): an in-place update re-runs `<release>/bin/cafe.js daemon run <these options>`.
    const at = process.argv.findIndex((a, i) => a === "daemon" && process.argv[i + 1] === "run");
    const execve = (process as { execve?: (file: string, args: string[], env?: NodeJS.ProcessEnv) => never }).execve;
    let running: Awaited<ReturnType<typeof runDaemon>>;
    try {
      running = await runDaemon({
        mode: o.root ? "root" : undefined, port: o.port, version: cafeVersion(),
        ...(process.argv[1] ? { install: { bin: process.argv[1], version: installVersion(process.argv[1]) } } : {}),
        handover: {
          fromBin: join(here, "..", "bin", "cafe.js"),
          options: at >= 0 ? process.argv.slice(at + 2) : [],
          execve: (file, args, env = process.env) => {
            if (!execve) throw new PlainCliError("node_unsupported", "this Node cannot replace the process (process.execve)");
            return execve(file, args, env);
          },
          exit: (code) => process.exit(code),
        },
      });
    } catch (err) {
      // A trial that lost this Home to another daemon leaves without touching anything (spec §3.4).
      if (err instanceof TrialSuperseded || err instanceof DaemonStartStopped) { console.error(`cafe: ${err.message}`); process.exit(0); }
      throw err;
    }
    const stop = async () => {
      await running.stop();
      process.exit(0);
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    // Round 161: an upgraded cafe reaches the next Claude Code session (spec 2026-12-19 member failure truth
    // §2.3). After start, so this Home's daemon lease is held; a failure never stops the daemon.
    try {
      const plugin = (await import("../claude-plugin.ts")).refreshClaudePlugin(cafeHome(), [process.execPath, join(here, "..", "bin", "cafe.js")]);
      if (plugin === "updated") running.daemon.log("updated the cafe Claude Code plugin; new Claude Code sessions load it");
    } catch (err) {
      running.daemon.log(`could not update the cafe Claude Code plugin: ${(err as Error).message}`);
    }
    // Round 162: the Codex session hook's node / cafe stay working after an upgrade (its command, which
    // Codex's trust is keyed by, never changes).
    try {
      const hook = (await import("../codex-hook.ts")).refreshCodexHook(cafeHome(), [process.execPath, join(here, "..", "bin", "codex-hook.mjs")]);
      if (hook === "updated") running.daemon.log("updated the cafe Codex session hook");
    } catch (err) {
      running.daemon.log(`could not update the cafe Codex session hook: ${(err as Error).message}`);
    }
    // Round 171 (#27): terminal pi/omp sessions and the skill load this Home's links; they follow the
    // release this daemon runs (a child that followed its hub, an update), never one install's files.
    try {
      const { refreshHomeLinks } = await import("../home-links.ts");
      const { defaultExtensionPath } = await import("../../../daemon/src/paths.ts");
      const { hostPaths } = await import("./maintenance.ts");
      if (refreshHomeLinks(cafeHome(), { extension: defaultExtensionPath(), skill: hostPaths(here).skillSrc, version: cafeVersion() })) {
        running.daemon.log("pointed this Home's extension and skill links at this release");
      }
    } catch (err) {
      running.daemon.log(`could not update this Home's extension and skill links: ${(err as Error).message}`);
    }
  });
daemon
  .command("start")
  .description("start the daemon in the background if not running")
  .option("--root", "run as the Root Daemon (also persisted to config)")
  // An editor extension starting cafe on the way: it does not override a person's `cafe daemon stop`.
  .addOption(new Option("--auto").hideHelp().conflicts("root"))
  .action(async (o) => {
    const scope = captureHome();
    // A running plain daemon is restarted into the role, not left as it was.
    const hub = o.root ? await import("../hub.ts") : undefined;
    const role = hub ? await hub.becomeRoot({ implicit: false, scope }) : undefined;
    const { url, health: h } = await scope.start({ auto: o.auto });
    const line = `cafe daemon running on ${url} (host ${h.host}${h.isRoot ? ", root" : ""}, pid ${h.pid})`;
    const roleLine = role && hub?.becameRootLine(role);
    out(roleLine ? `${roleLine}\n${line}` : line, { ...h, ...role });
  });
daemon
  .command("stop")
  .description("stop the background daemon")
  .action(async () => {
    const scope = captureHome();
    const stopped = await scope.stop();
    const issue = scope.configIssue();
    out(`${stopped ? "cafe daemon stopped" : "cafe daemon is not running"}${issue ? `\n${issue.message}` : ""}`, {
      running: false, ...(stopped ? { stopped: true } : {}), ...(issue ? { configError: issue.message } : {}),
    });
  });
daemon
  .command("restart")
  .description("stop and start the daemon (config changes marked restart required)")
  .action(async () => {
    const { url, health: h } = await (await import("../hub.ts")).restartDaemon();
    out(`cafe daemon restarted on ${url} (host ${h.host}${h.isRoot ? ", root" : ""}, pid ${h.pid})`, h);
  });
daemon
  .command("backup")
  .option("--to <file>", "new output file (default: <CAFE_HOME>/backups/<version>-<time>.db); an existing file is never replaced")
  .description("back up the local Cafe database without stopping the daemon")
  .action(async ({ to }: { to?: string }) => {
    const { backupDatabase } = await import("../database-backup.ts");
    // Round 171 (walkthrough P2-6): the upgrade recipe says "back up each Home"; a default file makes
    // that one command, named by the release that wrote it and the time, so it never collides.
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
    const file = to ?? join(cafeHome(), "backups", `${cafeVersion()}-${stamp}.db`);
    if (!to) mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const result = await backupDatabase(cafeHome(), file);
    out(`backed up local database (schema ${result.schemaVersion}) to ${result.file}`, result);
  });
daemon
  .command("renew-cert")
  .description("reissue this Host's TLS leaf for every address it has (a running daemon swaps it in place)")
  .option("--san <name>", "also name this address or DNS name (kept in security.tls.sans); repeatable", (v: string, prev: string[]) => [...prev, v], [] as string[])
  .action(async (o: { san: string[] }) => {
    const cfg = loadConfig();
    const tls = readTlsConfig(cfg);
    if (tls.mode !== "tls") throw new PlainCliError("tls_required", "TLS is off (security.mode: plaintext), so there is no certificate\nnext: cafe config set security.mode tls, then cafe daemon restart");
    // Extra names are remembered, so the next automatic renewal keeps them (#91).
    if (!o.san.every(validSanName)) throw new CliError("bad_request", `${SAN_REQUIREMENT}\nnext: cafe daemon renew-cert --help`);
    const added = o.san.map((s) => s.trim()).filter((s) => !cfg.security.tls.sans.includes(s));
    if (added.length) {
      patchConfig(cafeHome(), () => {
        const current = loadConfig().security.tls.sans;
        cfg.security.tls.sans = [...new Set([...current, ...added])];
        return [[["security", "tls", "sans"], cfg.security.tls.sans]];
      });
    }
    const sans = sanList({ host: cfg.host, advertise: cfg.advertise, lan: localAddresses(), extra: cfg.security.tls.sans });
    if (await healthy()) {
      // The running daemon reissues in place and swaps the leaf for new connections; on a child it
      // asks the Root for the leaf.
      const r = await api<{ fingerprint256: string }>("/api/tls/renew", { method: "POST", body: JSON.stringify({ sans, extra: cfg.security.tls.sans }) });
      out(`reissued leaf for ${cfg.host} naming ${sans.join(", ")} (fingerprint ${r.fingerprint256}); new connections use it, no restart needed`, { ...r, sans });
      return;
    }
    const caPath = tls.ca ?? tlsPaths(cafeHome(), cfg.host).caPath;
    const caKeyPath = caPath.endsWith(".crt") ? `${caPath.slice(0, -4)}.key` : `${caPath}.key`;
    if (!existsSync(caPath)) throw new PlainCliError("no_ca", `no CA at ${caPath}\nnext: copy the Root's ca.crt here (\`cafe root show\` on the Root prints it) and start the daemon once`);
    const ca = { cert: readFileSync(caPath, "utf8"), key: existsSync(caKeyPath) ? readFileSync(caKeyPath, "utf8") : "", fingerprint256: fingerprintOf(readFileSync(caPath, "utf8")) };
    if (!ca.key) {
      throw new PlainCliError("daemon_stopped",
        `this Host has no CA key (only the Root signs certificates) and its daemon is not running\nnext: cafe daemon start (it asks the Root for a leaf naming ${sans.join(", ")})`,
      );
    }
    // Re-sign the key that is already on disk. A fresh key would change this Host's identity: the key
    // fingerprint bound at enrolment would no longer match, and peers would refuse it until the Host
    // is enrolled again.
    const leaf = await issueLeaf(ca, sans, 90, readLeaf(cafeHome(), cfg.host)?.key);
    writeLeaf(cafeHome(), cfg.host, { cert: leaf.cert, key: leaf.key || readLeaf(cafeHome(), cfg.host)?.key || "" });
    out(`reissued leaf for ${cfg.host} naming ${sans.join(", ")} (fingerprint ${leaf.fingerprint256}); written to ${tlsPaths(cafeHome(), cfg.host).leafCertPath}`, { ...leaf, key: undefined, sans });
  });
daemon
  .command("drain")
  .description("stop accepting new Orders and wait for open ones (for a controlled update); stays drained until restart")
  .addOption(new Option("--timeout <s>", "how long to wait for open Orders").argParser(secondsOption(true, MAX_DRAIN_MS)).default(30_000, "30"))
  .action(async (o) => {
    await ensureDaemon();
    const r = await api<{ waitedMs: number; openThreads: number; retryable: string[] }>("/api/drain", {
      method: "POST",
      body: JSON.stringify({ timeoutMs: o.timeout }),
    });
    out(
      `drained in ${r.waitedMs}ms; ${r.openThreads} open thread(s)${r.retryable.length ? `; retryable: ${r.retryable.join(", ")}` : ""}\nnext: cafe daemon restart (or cafe update apply) to accept Orders again`,
      r,
    );
  });
daemon
  .command("rename")
  .argument("<host>")
  .argument("<name>")
  .description("Root: change another Daemon's display name (works while it is offline)")
  .action(async (hostName: string, name: string) => {
    const rec = await api<DaemonRecord>("/api/hosts/rename", { method: "POST", body: JSON.stringify({ host: hostName, displayName: name }) });
    out(`renamed ${rec.host} to ${rec.displayName}`, rec);
  });
daemon
  .command("install")
  .description("start the daemon at login and restart it if it crashes (launchd on macOS, systemd --user on Linux)")
  .option("--root", "make this machine the Root (saved to config.yml, kept even if autostart does not install)")
  .option("--dry-run", "print the service file and commands without installing")
  .action(async (o) => {
    // After a controlled update, `current` is the release the service should run;
    // before any update there is no `current`, so use this CLI's own entry.
    const currentBin = join(cafeHome(), "current", "bin", "cafe.js");
    const f = (await import("../service.ts")).serviceFile({
      platform: process.platform,
      node: process.execPath,
      bin: existsSync(currentBin) ? currentBin : join(here, "..", "bin", "cafe.js"),
      cafeHome: cafeHome(),
      path: (await import("../service.ts")).servicePath(process.env.PATH),
    });
    // #386: the role lives in config.yml only. `--root` sets it the way `daemon start --root` does, once
    // every ownership check has passed; the install transaction never touches config and never undoes it.
    const toRoot = o.root === true && loadConfig(f.cafeHome).mode !== "root";
    if (o.dryRun) {
      await assertNotForeign(f.cafeHome, "local-preview");
      const observation = (await import("../service.ts")).assertServiceInstallable(f);
      if (observation.kind === "owned") {
        return out(`# ${f.file}\n${f.content}\n# existing job: use cafe daemon install to recheck and replace it`, { ...f, load: [] });
      }
      const role = toRoot ? "# first: set mode: root in config.yml (kept even if the install fails)\n" : "";
      return out(`${role}# ${f.file}\n${f.content}\n# then: ${f.load.map((c) => c.join(" ")).join(" && ")}`, { ...f, setsRoot: toRoot });
    }
    // #319 v20 B2: ownership is checked under the job lock before the role, shutdown or the definition. A service
    // job that belongs to another Home, or cannot be read back, stops the command here.
    const localPort = loadConfig(f.cafeHome).port;
    const localBase = `http://127.0.0.1:${localPort}`;
    const runningHere = (expectedPid?: number) => assertNotForeign(f.cafeHome, "local-preview", localPort, expectedPid);
    let roleSaved = false;
    let reenabled = false;
    const mark = stdoutLogMark(f.cafeHome);
    try {
      const { installManagedService } = await import("../service.ts");
      ({ reenabled } = await captureHome(f.cafeHome).manage(() => installManagedService(f, {
        verifyRunning: runningHere,
        shutdown: async () => {
          const response = await fetch(`${localBase}/api/shutdown`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(3000) });
          if (!response.ok) throw new PlainCliError("shutdown_rejected", `could not stop the local daemon: HTTP ${response.status}`);
        },
        waitStopped: async () => {
          for (let i = 0; i < 50 && (await runningHere()); i++) await new Promise((r) => setTimeout(r, 100));
          await (await import("../../../daemon/src/release/maintenance-lock.ts")).waitDaemonLeaseFree(f.cafeHome);
        },
        prepare: toRoot ? () => { setConfigValue("mode", "root", f.cafeHome); roleSaved = true; } : undefined,
        beforeStart: () => {
          // There is a Home to stop even before a newly registered job first gets CPU time.
          loadConfig(f.cafeHome, { persist: true });
          authorizeDaemonStart(f.cafeHome);
        },
      })));
    } catch (error) {
      if (roleSaved && error instanceof Error) {
        error.message += "\nAutostart was not installed, but mode: root is saved in config.yml: the daemon runs as the Root from its next start (cafe daemon restart if it is running).";
      }
      throw error;
    }
    const notes = [
      ...(reenabled ? [`launchd had ${f.label} disabled; autostart is enabled again`] : []),
      ...(roleSaved ? ["this machine is now the Root (mode: root saved in config.yml)"] : []),
    ].map((n) => `; ${n}`).join("");
    // The local listener, like the ownership checks above (not a CAFE_DAEMON target).
    await awaitManagedStart(f.cafeHome, mark, `installed ${f.file}${notes}`, () => runningHere());
    out(`installed ${f.file}; daemon running${notes}`, { file: f.file, setsRoot: roleSaved, reenabled });
  });
daemon
  .command("uninstall")
  .description("stop starting the daemon at login (also stops it)")
  .action(async () => {
    const f = (await import("../service.ts")).serviceFile({ platform: process.platform, node: process.execPath, bin: "", cafeHome: cafeHome(), path: "" });
    out((await import("../service.ts")).uninstallService(f) ? `removed ${f.file}` : "autostart was not installed", { file: f.file });
  });
daemon
  .command("status")
  .description("show daemon status")
  .action(async () => {
    const scope = captureHome();
    const issue = scope.configIssue();
    let instance;
    try { ({ instance } = await scope.status()); }
    catch (error) {
      if (!issue) throw error;
      return out(`${(error as Error).message}\n${issue.message}`, { running: null, configError: issue.message });
    }
    if (!instance) {
      // #492: like `cafe status`; nothing to report on is a failure a script can test.
      process.exitCode = 1;
      return out(`cafe daemon is not running\n${issue?.message ?? "next: cafe daemon start"}`, { running: false, ...(issue ? { configError: issue.message } : {}) });
    }
    const { url, health: h } = instance;
    if (issue) return out(`cafe daemon running on ${url} (pid ${h.pid})\n${issue.message}`, { running: true, url, pid: h.pid, configError: issue.message });
    const { version, protocolVersion, schema, tls, update } = h;
    const health = { version, protocolVersion, schema, draining: !!h.draining, tls, update };
    const drain = drainAdvice(h);
    // Round 169: right after a rebuild the running daemon may still speak the previous protocol;
    // status says so (and how to fix it) instead of failing on the requests below.
    const mismatch = protocolAdvice(h, true);
    if (mismatch) {
      const next = drain?.handover ? drain.next : mismatch.next;
      const drainLine = drain ? `\ndrain:     ${drain.detail}` : "";
      return out(`host:      ${h.host}\nversion:   ${version ?? "unknown"}\nprotocol:  ${protocolVersion ?? 1} (this cafe speaks ${PROTOCOL_VERSION})${drainLine}\nnext:      ${next}`, { running: true, host: h.host, ...health, mismatch: mismatch.message, next });
    }
    const s = await localStatusApi(instance, "/api/snapshot");
    const cfg = await localStatusApi<{ pending?: ConfigDiff[] }>(instance, "/api/config");
    const pending = cfg.pending ?? [];
    const settings = await localStatusApi<{ web?: { https: string[] } }>(instance, "/api/settings").catch(() => ({}) as { web?: { https: string[] } });
    out(
      [
        `host:      ${s.host}${s.isRoot ? " (root)" : ""}`,
        `mode:      ${s.isRoot ? "root" : "daemon"}`,
        `version:   ${version ?? "unknown"}`,
        // #319 v17 §3.E: the schema a person's home is on, and whether this start migrated it.
        ...(schema ? [`schema:    v${schema.version}${schema.migrated ? ` (migrated from v${schema.from} on this start)` : ""}`] : []),
        ...(drain ? [`drain:     ${drain.detail}`] : []),
        `url:       ${url}`,
        `web:       ${webLine(url, settings.web?.https)}`,
        `advertise: ${scope.config().advertise ?? "(not set; other machines use any local address)"}`,
        `root:      ${s.isRoot ? "this machine is the hub" : rootLine(h)}`,
        `tls:       ${tlsLine(tls)}`,
        `router:    ${h.routerLoading ? "loading (Orders wait for it)" : `${h.router}${h.model ? ` (${h.model})` : ""}`}`,
        `agents:    ${s.agents.length}`,
        // #416: the snapshot is a recent window (200); the total is what the daemon's database holds.
        `threads:   ${threadCount(h, s.threads.length)}`,
        ...(pending.length
          ? [`pending:   ${pending.map(describeConfigChange).join(", ")}${drain ? "" : pending.some((p) => p.mode === "hot") ? "; run `cafe config apply` and/or `cafe daemon restart`" : "; run `cafe daemon restart`"}`]
          : []),
        ...versionLines(s.daemons),
        ...updateLines(update).map((line) => `update:    ${line}`),
        ...(drain ? [`next:      ${drain.next}`] : []),
      ].join("\n"),
      { running: true, ...s, ...health, threads: s.threads.length, ...(typeof h.metrics?.threadsTotal === "number" ? { threadsTotal: h.metrics.threadsTotal } : {}), routerModel: h.model, routerError: h.error, pendingConfig: pending },
    );
  });
}
