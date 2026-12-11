import { existsSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { cafeHome, loadConfig } from "../../../daemon/src/config.ts";

import { api, base, ensureDaemon, isLocalDaemon, out } from "../context.ts";
import { entryHere } from "../context.ts";

/** Round 92 (#319 v9 E2): the `maintenance` commands, registered by main.ts in their original order. */
export function registerMaintenance(program: Command): void {
  const here = entryHere();

const artifacts = program
  .command("artifacts")
  .description("report and collect attachment blobs no Thread points at (#186)");
artifacts
  .command("report")
  .description("list orphan attachment files (read-only)")
  .action(async () => {
    await ensureDaemon();
    const r = await api<{ dir: string; files: string[]; bytes: number }>("/api/artifacts/orphans");
    out(r.files.length ? `${r.files.length} orphan file(s), ${r.bytes} bytes under ${r.dir}\n${r.files.join("\n")}` : `no orphan attachment files under ${r.dir}`, r);
  });
artifacts
  .command("gc")
  .description("delete orphan attachment files an explicit person asked to reclaim")
  .option("--yes", "actually delete (without it, only reports)")
  .action(async (o) => {
    await ensureDaemon();
    if (!o.yes) {
      const r = await api<{ dir: string; files: string[]; bytes: number }>("/api/artifacts/orphans");
      out(r.files.length ? `${r.files.length} orphan file(s), ${r.bytes} bytes would be removed; re-run with --yes` : "no orphan attachment files to remove", r);
      return;
    }
    const r = await api<{ removed: number; bytes: number }>("/api/artifacts/orphans", { method: "DELETE" });
    out(`removed ${r.removed} orphan file(s), ${r.bytes} bytes`, r);
  });

program
  .command("doctor")
  .description("check daemon, identity, extension, skill and root; print the next command")
  .action(async () => {
    // #382: only an implicit target has to prove it is this Home's daemon; CAFE_DAEMON is a choice.
    const verifyHome = process.env.CAFE_DAEMON || !isLocalDaemon() ? undefined : cafeHome();
    const res = await (await import("../doctor.ts")).runDoctor({ base: base(), home: cafeHome(), verifyHome, cwd: process.cwd(), token: process.env.CAFE_TOKEN ?? loadConfig().token });
    const lines = res.checks.map((c) => `${c.level.padEnd(4)} ${c.name.padEnd(9)} ${c.detail}${c.next ? `\n     next: ${c.next}` : ""}`);
    lines.push((await import("../doctor.ts")).doctorSummary(res.checks));
    out(lines.join("\n"), { ok: res.ok, checks: res.checks });
    if (!res.ok) process.exitCode = 1;
  });

function lstatSafe(p: string) {
  try {
    return lstatSync(p);
  } catch {
    return undefined;
  }
}

program
  .command("skill")
  .description("manage the cafe skill for Claude Code / Codex / pi")
  .command("install")
  .description("symlink it into ~/.claude/skills/cafe and ~/.agents/skills/cafe")
  .option("--dry-run", "print what would change")
  .option("--force", "replace an existing link or directory cafe did not create")
  .action((o) => {
    // Published package: dist/cli.js with ../skills/cafe; repo: packages/cli/src → ../../../skills/cafe.
    const src = [resolve(here, "../skills/cafe"), resolve(here, "../../../skills/cafe")].find((d) => existsSync(join(d, "SKILL.md")))!;
    const targets = [join(homedir(), ".claude/skills/cafe"), join(homedir(), ".agents/skills/cafe")];
    const done: string[] = [];
    for (const t of targets) {
      const existing = lstatSafe(t);
      if (existing) {
        const isLink = existing.isSymbolicLink();
        const target = isLink ? readlinkSync(t) : undefined;
        if (target === src) {
          done.push(`${t} (already linked)`);
          continue;
        }
        // A stale link to another checkout (repo moved) is safe to repoint.
        if (isLink && !o.force) {
          if (o.dryRun) {
            done.push(`${t} -> ${src} (would repoint from ${target})`);
          } else {
            rmSync(t, { force: true });
            symlinkSync(src, t);
            done.push(`${t} -> ${src} (repointed from ${target})`);
          }
          continue;
        }
        if (o.force && !o.dryRun) {
          rmSync(t, { recursive: true, force: true });
          symlinkSync(src, t);
          done.push(`${t} -> ${src} (replaced; was ${target ?? "a directory"})`);
          continue;
        }
        done.push(`${t} (exists${isLink ? ` -> ${target}` : ""}, skipped — rerun with --force to replace)`);
        continue;
      }
      if (!o.dryRun) {
        mkdirSync(dirname(t), { recursive: true });
        symlinkSync(src, t);
      }
      done.push(o.dryRun ? `${t} -> ${src} (dry run)` : `${t} -> ${src}`);
    }
    out(done.join("\n"), { targets: done, dryRun: !!o.dryRun });
  });
}
