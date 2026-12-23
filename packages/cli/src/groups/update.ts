import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Command, InvalidArgumentError, Option } from "commander";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { cafeHome, loadConfig, usesHub } from "../../../daemon/src/config.ts";

import { out } from "../context.ts";
import { PlainCliError } from "../errors.ts";

/** Round 92 (#319 v9 E2): the `update` commands, registered by main.ts in their original order. */
export function registerUpdate(program: Command): void {

const update = program.command("update").description("upgrade this machine's cafe: it follows its hub by itself; check npm, apply or roll back a release");
update
  .command("status")
  .description("this machine's releases, the running one and any update in progress")
  .action(async () => {
    const s = await (await import("../update.ts")).updateStatus(cafeHome());
    const { updateLines } = await import("../update-line.ts");
    const last = s.log.at(-1);
    const hold = s.update?.hold ?? s.hold;
    const attempted = last || s.trial || hold || s.update?.updating;
    const lines = [
      // A preflight failure can leave a hold without ever writing an update log entry.
      `current:  ${s.current ? `${s.current}${s.currentTarget ? ` -> ${s.currentTarget}` : ""}` : `the installed cafe${attempted ? "" : " (no update has run on this machine)"}`}`,
      ...(s.current ? [`lastGood: ${s.lastGood ?? "(none)"}`, `previous: ${s.previousGood ?? (s.current ? "the installed cafe" : "(none)")} (cafe update rollback goes back to it)`] : []),
      `running:  ${s.running ? `${s.running.version} (pid ${s.running.pid})${s.running.draining ? " [draining]" : ""}` : `unconfirmed (${s.runningUnconfirmed})`}`,
      ...(s.trial ? [`updating: to ${s.trial.to} (${s.trial.phase}) since ${new Date(s.trial.at).toISOString()}`] : []),
      ...(last ? [`last:     ${last.action} ${last.from ?? "?"} → ${last.to ?? "?"} ${last.ok ? "ok" : `failed: ${last.error ?? ""}`}`] : []),
      ...updateLines(hold ? { ...s.update, hold } : s.update).map((line) => `update:   ${line}`),
    ];
    out(lines.join("\n"), s);
  });
update
  .command("check")
  .description("compare the running release with its hub (or npm)")
  .action(async () => {
    const { checkUpdate, describeUpdateCheck } = await import("../update.ts");
    const c = await checkUpdate(usesHub(loadConfig()));
    const { installRoot } = await import("../../../daemon/src/paths.ts");
    out(describeUpdateCheck(c, { checkout: installRoot()?.kind === "checkout" }), c);
  });
update
  .command("apply")
  .description("update this machine in place to a release of the same protocol; falls back by itself on failure")
  .addOption(new Option("--file <tgz>", "local release tarball (offline)").conflicts("version"))
  .option("--version <version>", "download this version from npm, then apply it", (value: string) => {
    if (!value || value.startsWith("-")) throw new InvalidArgumentError("give a release version after --version");
    return value;
  })
  .option("--sha256 <hex>", "expected sha256 of the tarball (optional; warns when absent)")
  .action(async (o) => {
    const updater = await import("../update.ts");
    let file: string | undefined = o.file && resolve(o.file);
    let tmp: string | undefined;
    try {
      if (!file && o.version) {
        tmp = mkdtempSync(join(tmpdir(), "cafe-update-"));
        const release = `@blrbiran/cafe@${o.version}`;
        const failed = () => new PlainCliError("release_download_failed", `could not download ${release} from npm\nnext: check that npm can fetch ${release}, or use cafe update apply --file`);
        try { execFileSync("npm", ["pack", release, "--pack-destination", tmp], { stdio: "pipe" }); }
        catch { throw failed(); }
        const tgz = readdirSync(tmp).find((f) => f.endsWith(".tgz"));
        if (!tgz) throw failed();
        file = join(tmp, tgz);
      }
      if (!file) throw new PlainCliError("missing_release", "give --file <tgz> or --version <x>\nnext: cafe update apply --help");
      const r = await updater.requestUpdate(cafeHome(), "apply", { file, ...(o.sha256 ? { sha256: o.sha256 } : {}) });
      const outcome = r as import("../update.ts").UpdateOutcome;
      printOutcome(outcome, outcome.ok ? await sessionsLine(cafeHome()) : undefined);
    } finally {
      if (tmp) rmSync(tmp, { recursive: true, force: true });
    }
  });
update
  .command("follow")
  .description("install the release this machine's hub runs now (it also does so by itself)")
  .action(async () => {
    const home = cafeHome();
    const r = await (await import("../update.ts")).requestUpdate(home, "follow");
    if ("kind" in r) {
      const hub = r.hub ? `cafe ${r.hub.version}` : "its release";
      return out(r.kind === "newer_here" ? `this machine runs a newer release than its hub (${hub}); upgrade the hub` : `this machine already runs its hub's release (${hub})`, r);
    }
    printOutcome(r, r.ok ? await sessionsLine(home) : undefined);
  });
update
  .command("rollback")
  .description("go back to the previous release (with --restore: also its database copy, losing what was written since)")
  .option("--restore", "with no daemon running: restore the database copy taken before the current release")
  .action(async (o) => {
    const updater = await import("../update.ts");
    const { ownDaemonRunning } = await import("../context.ts");
    const r = !o.restore && (await ownDaemonRunning())
      ? await updater.requestUpdate(cafeHome(), "rollback") as import("../update.ts").UpdateOutcome
      : await updater.rollbackOffline(cafeHome(), { restore: !!o.restore, installBin: realpathSync(process.argv[1]!) });
    const usesAHub = usesHub(loadConfig());
    printOutcome(r, r.next ? `the database is back as it was before cafe ${r.from}\nnext: ${r.next}` : r.ok ? [
      ...(usesAHub ? [`cafe ${r.from ?? "the release you left"} is not installed again by itself; cafe update follow brings this machine back to its hub's release`] : []),
      await sessionsLine(cafeHome()),
    ].join("\n") : undefined);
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

/** One outcome in plain words (the same for follow, apply and rollback); exit 1 when it failed. */
function printOutcome(r: import("../update.ts").UpdateOutcome, extra?: string): void {
  const head = r.pending ? `${r.action} still running` : `${r.action} ${r.ok ? "ok" : "FAILED"}`;
  out([`${head}: ${r.from ?? "?"} → ${r.to}`, ...(r.error ? [r.error] : []), ...(r.warning ? [r.warning] : []), ...(extra ? [extra] : [])].join("\n"), r);
  if (!r.ok) process.exitCode = 1;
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
