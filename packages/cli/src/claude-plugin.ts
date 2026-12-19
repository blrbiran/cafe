import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * `cafe claude install`: puts the cafe Claude Code plugin (claude-plugin/, a mod) into a local marketplace under
 * CAFE_HOME and registers it with Claude Code at user scope. The plugin then runs `cafe session-host` in every
 * interactive Claude Code session; sessions in a directory with a Barista `.cafe` answer questions.
 */
export const MARKETPLACE = "cafe-local";
export const PLUGIN = "cafe";

const here = dirname(fileURLToPath(import.meta.url));

/** The plugin source: next to dist/ in the published package, or claude-plugin/ at the repo root. */
export function pluginSource(): string {
  const found = [resolve(here, "../claude-plugin"), resolve(here, "../../../claude-plugin")].find((d) => existsSync(join(d, ".claude-plugin/plugin.json")));
  if (!found) throw new Error("cannot find the cafe Claude Code plugin (claude-plugin/)");
  return found;
}

export interface ClaudePluginPlan {
  /** The marketplace folder (CAFE_HOME/claude-marketplace). */
  marketplace: string;
  /** The plugin folder inside it. */
  plugin: string;
  /** How the plugin starts cafe: [node, cafe.js]. */
  argv: string[];
  commands: string[][];
}

export function claudePluginPlan(cafeHome: string, argv: string[], claude = "claude"): ClaudePluginPlan {
  const marketplace = join(cafeHome, "claude-marketplace");
  return {
    marketplace,
    plugin: join(marketplace, PLUGIN),
    argv,
    commands: [
      [claude, "plugin", "marketplace", "add", marketplace],
      [claude, "plugin", "install", `${PLUGIN}@${MARKETPLACE}`],
    ],
  };
}

/** Writes the marketplace folder with this install's argv (`cafe claude install`). Claude Code reads the plugin
 * in place from it: a changed copy takes effect at the next session start or `/reload-plugins`. */
export function writeClaudePlugin(plan: ClaudePluginPlan, source = pluginSource()): void {
  syncPlugin(plan.marketplace, expectedFiles(plan.argv, source));
}

/**
 * Round 161 (spec 2026-12-19 member failure truth §2.3): the daemon calls this at start, so an upgraded cafe
 * reaches the next Claude Code session without anyone re-running `cafe claude install`. Nothing happens unless
 * the plugin was installed. A working argv in the copy is kept (a dev checkout or another release starting the
 * daemon must not take the plugin over); a broken one (its node or cafe.js gone) is replaced with `argv`.
 */
export function refreshClaudePlugin(cafeHome: string, argv: string[], source = pluginSource()): "absent" | "unchanged" | "updated" {
  const plan = claudePluginPlan(cafeHome, argv);
  if (!existsSync(plan.plugin)) return "absent";
  let kept: string[] | undefined;
  try {
    const old = (JSON.parse(readFileSync(join(plan.plugin, "cafe.json"), "utf8")) as { argv?: unknown }).argv;
    if (Array.isArray(old) && old.length >= 2 && old.every((a) => typeof a === "string") && existsSync(old[0]) && existsSync(old[1])) kept = old as string[];
  } catch {
    // missing or unreadable: write this install's argv
  }
  return syncPlugin(plan.marketplace, expectedFiles(kept ?? argv, source)) ? "updated" : "unchanged";
}

/** Every file of the marketplace folder, by path relative to it. */
function expectedFiles(argv: string[], source: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const hooks = join(source, "hooks");
  for (const name of (readdirSync(hooks, { recursive: true }) as string[]).sort()) {
    if (statSync(join(hooks, name)).isFile()) files.set(join(PLUGIN, "hooks", name), readFileSync(join(hooks, name)));
  }
  // A content-derived version, so a loader that keys its copy by version (older Claude Code's cache) sees a new one.
  const manifest = JSON.parse(readFileSync(join(source, ".claude-plugin/plugin.json"), "utf8")) as { version?: string };
  const digest = createHash("sha256");
  for (const [name, bytes] of files) digest.update(name).update("\0").update(bytes).update("\0");
  digest.update(JSON.stringify(manifest));
  const version = `${String(manifest.version ?? "0.0.0").split("+")[0]}+${digest.digest("hex").slice(0, 8)}`;
  files.set(join(PLUGIN, ".claude-plugin/plugin.json"), Buffer.from(`${JSON.stringify({ ...manifest, version }, null, 2)}\n`));
  files.set(join(PLUGIN, "cafe.json"), Buffer.from(`${JSON.stringify({ argv }, null, 2)}\n`));
  files.set(".claude-plugin/marketplace.json", Buffer.from(`${JSON.stringify(
    {
      name: MARKETPLACE,
      owner: { name: "cafe" },
      description: "The cafe plugin from this machine's cafe install (written by `cafe claude install`, kept current by the daemon)",
      plugins: [{ name: PLUGIN, source: `./${PLUGIN}`, description: "This Claude Code session answers cafe questions for its directory's .cafe identity" }],
    },
    null,
    2,
  )}\n`));
  return files;
}

/**
 * Makes `root` hold `files`: each changed file is written to a temp file beside it and renamed over the old one,
 * so no file is ever half-written and the folder never disappears; files the plugin no longer has (and a temp
 * file a crash left) are removed. One refresher per Home: the daemon calls it holding the Home's lease.
 * Returns whether anything changed.
 */
function syncPlugin(root: string, files: Map<string, Buffer>): boolean {
  let changed = false;
  for (const [rel, bytes] of files) {
    const path = join(root, rel);
    let current: Buffer | undefined;
    try {
      current = readFileSync(path);
    } catch {
      // new file
    }
    if (current?.equals(bytes)) continue;
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
    changed = true;
  }
  const pluginDir = join(root, PLUGIN);
  for (const name of readdirSync(pluginDir, { recursive: true }) as string[]) {
    const rel = join(PLUGIN, name);
    if (files.has(rel) || !statSync(join(root, rel), { throwIfNoEntry: false })?.isFile()) continue;
    rmSync(join(root, rel), { force: true });
    changed = true;
  }
  return changed;
}

export type ClaudePluginState = "installed" | "missing" | "unknown";

/**
 * Whether Claude Code actually has the plugin registered. Asking `claude plugin list` is the only trustworthy
 * signal: the local marketplace folder under CAFE_HOME only means `writeClaudePlugin` ran, not that the two
 * `claude plugin ...` commands after it succeeded (#55).
 */
export function claudePluginState(claude = "claude"): { state: ClaudePluginState; detail: string } {
  const r = spawnSync(claude, ["plugin", "list"], { encoding: "utf8", timeout: 20_000 });
  if (r.error) {
    const err = r.error as NodeJS.ErrnoException & { code?: string };
    // spawnSync reports a timeout as an error *and* as a signal; name the timeout, it is actionable.
    if (err.code === "ETIMEDOUT") return { state: "unknown", detail: `claude plugin list timed out after 20s; check that Claude Code starts (${claude})` };
    return { state: "unknown", detail: err.code === "ENOENT" ? `claude not found (${claude})` : `claude plugin list failed: ${err.message}` };
  }
  const text = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (r.signal) {
    // Killed by the system (OOM, a sandbox, code signature). `status` is null here, and "exited null"
    // told nobody anything (#58); name the signal and what to check.
    return { state: "unknown", detail: `claude plugin list was killed by ${r.signal}; Claude Code itself may be broken (try \`claude --version\`, or reinstall it)` };
  }
  if (r.status !== 0) {
    const line = text.trim().split("\n").at(-1) ?? "";
    return { state: "unknown", detail: `claude plugin list exited ${r.status}${line ? `: ${line.slice(0, 120)}` : ""}` };
  }
  if (text.includes(`${PLUGIN}@${MARKETPLACE}`)) return { state: "installed", detail: `plugin ${PLUGIN}@${MARKETPLACE}` };
  return { state: "missing", detail: `run \`cafe claude install\` for session pause/resume` };
}
