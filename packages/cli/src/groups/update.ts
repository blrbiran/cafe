import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Command, Option } from "commander";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { MAX_DRAIN_MS } from "@cafe/protocol";
import { secondsOption } from "../numeric-options.ts";
import { cafeHome, loadConfig, usesHub } from "../../../daemon/src/config.ts";

import { cafeVersion, out } from "../context.ts";

/** Round 92 (#319 v9 E2): the `update` commands, registered by main.ts in their original order. */
export function registerUpdate(program: Command): void {

const update = program.command("update").description("upgrade this machine's cafe: follow the hub's release, check npm, apply or roll back a release");
update
  .command("status")
  .description("current / lastGood / pending release and the running daemon")
  .action(async () => {
    const s = await (await import("../update.ts")).updateStatus(cafeHome());
    const lines = [
      `current:  ${s.current ?? "(none)"}${s.currentTarget ? ` -> ${s.currentTarget}` : ""}`,
      `lastGood: ${s.lastGood ?? "(none)"}`,
      `pending:  ${s.pending ?? "(none)"}`,
      `running:  ${s.running ? `${s.running.version} (pid ${s.running.pid})${s.running.draining ? " [draining]" : ""}` : `unconfirmed (${s.runningUnconfirmed})`}`,
      ...(s.log.length ? [`last:     ${s.log.at(-1)!.action} ${s.log.at(-1)!.ok ? "ok" : `failed: ${s.log.at(-1)!.error ?? ""}`}`] : []),
    ];
    out(lines.join("\n"), s);
  });
update
  .command("check")
  .description("running version vs the latest published version")
  .action(async () => {
    const { checkUpdate, describeUpdateCheck } = await import("../update.ts");
    const c = await checkUpdate(cafeHome());
    const { installRoot } = await import("../../../daemon/src/paths.ts");
    out(describeUpdateCheck(c, { usesHub: usesHub(loadConfig()), checkout: installRoot()?.kind === "checkout" }), c);
  });
update
  .command("apply")
  .description("stage a release, drain, switch current, start and health-check; rolls back on failure")
  .option("--file <tgz>", "local release tarball (offline)")
  .option("--version <version>", "download this version from npm, then apply it")
  .option("--sha256 <hex>", "expected sha256 of the tarball (optional; warns when absent)")
  .addOption(new Option("--timeout <s>", "drain timeout in seconds").argParser(secondsOption(true, MAX_DRAIN_MS)).default(30_000, "30"))
  .action(async (o) => {
    const updater = await import("../update.ts");
    const home = cafeHome();
    const expectedEndpoint = updater.resolveUpdateEndpoint(home, true);
    let file: string | undefined = o.file;
    let tmp: string | undefined;
    if (!file && o.version) {
      tmp = mkdtempSync(join(tmpdir(), "cafe-update-"));
      execFileSync("npm", ["pack", `@blrbiran/cafe@${o.version}`, "--pack-destination", tmp], { stdio: "pipe" });
      const tgz = readdirSync(tmp).find((f) => f.endsWith(".tgz"));
      if (!tgz) throw new Error(`npm pack produced no tarball for ${o.version}`);
      file = join(tmp, tgz);
    }
    if (!file) throw new Error("give --file <tgz> or --version <x>");
    try {
      const r = await updater.applyUpdate({ home, expectedEndpoint, file, sha256: o.sha256, drainTimeoutMs: o.timeout });
      const svc = (await import("../service.ts")).serviceFile({ platform: process.platform, node: process.execPath, bin: "", cafeHome: home, path: "" });
      const serviceNote =
        r.ok && existsSync(svc.file) && !readFileSync(svc.file, "utf8").includes(join(cafeHome(), "current", "bin", "cafe.js"))
          ? "\nautostart still points at the old entry; run `cafe daemon install` to point it at current"
          : "";
      out(
        `update ${r.ok ? "ok" : "FAILED"}: ${r.from ?? "?"} → ${r.to}${r.rolledBack ? " (rolled back)" : ""}\nhealth: ${r.health.ok ? r.health.version : r.health.error}${r.warning ? `\n${r.warning}` : ""}${serviceNote}`,
        r,
      );
      if (!r.ok) process.exitCode = 1;
    } finally {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  });
update
  .command("follow")
  .description("install the release this machine's hub runs (a machine that joined its hub with an invitation)")
  .action(async () => {
    const home = cafeHome();
    const updater = await import("../update.ts");
    const expectedEndpoint = updater.resolveUpdateEndpoint(home, true);
    const running = (await updater.updateStatus(home)).running?.version ?? cafeVersion();
    const r = await (await import("../update-follow.ts")).followHub(home, running, { expectedEndpoint });
    if (!r.followed) return out(`this machine already runs its hub's release (cafe ${r.running})`, r);
    const a = r.result;
    out(
      [
        `follow ${a.ok ? "ok" : "FAILED"}: ${a.from ?? "?"} → ${a.to} (the hub's release, protocol ${r.release.protocolVersion})`,
        `health: ${a.health.ok ? a.health.version : a.health.error}`,
        ...(a.backup ? [`database backup before the update: ${a.backup}`] : []),
        ...(a.warning ? [a.warning] : []),
        ...(a.ok ? [await sessionsLine(home)] : []),
      ].join("\n"),
      r,
    );
    if (!a.ok) process.exitCode = 1;
  });
update
  .command("rollback")
  .description("switch back to the last-known-good release and restart")
  .action(async () => {
    const r = await (await import("../update.ts")).rollbackUpdate({ home: cafeHome() });
    out(`rollback ${r.ok ? "ok" : "FAILED"}: → ${r.to}\nhealth: ${r.health.ok ? r.health.version : r.health.error}`, r);
    if (!r.ok) process.exitCode = 1;
  });

program
  // Plumbing for the updater's release probe (part of the cross-version contract): hidden from help.
  .command("protocol-version", { hidden: true })
  .description("print the wire protocol version (used by the updater's compatibility check)")
  .action(() => {
    out(String(PROTOCOL_VERSION), { protocolVersion: PROTOCOL_VERSION });
  });

program
  .command("schema-version", { hidden: true })
  .description("print the highest cafe.db schema this release opens (used by the updater's rollback check)")
  .action(async () => {
    const { SCHEMA_VERSION } = await import("@cafe/daemon");
    out(String(SCHEMA_VERSION), { schemaVersion: SCHEMA_VERSION });
  });
}

/**
 * After a follow: terminal pi sessions load the new release only through this Home's link. Settings
 * that still name the old install's file need one `cafe extension install` (code review I1).
 */
async function sessionsLine(home: string): Promise<string> {
  const { homeLinkPaths } = await import("../home-links.ts");
  const { piExtensionState } = await import("../extension.ts");
  const link = homeLinkPaths(home).extension;
  let current: string | undefined;
  try { current = realpathSync(link); } catch { /* no link yet */ }
  if (current && piExtensionState(homedir(), current).otherEntry) {
    return "terminal pi sessions here still load the old release's extension: run cafe extension install (and cafe skill install) once, then restart them";
  }
  return "restart the pi, oh-my-pi and Claude Code sessions on this machine to load it; new ones load it by themselves";
}
