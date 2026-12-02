import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

export type HostAgent = "pi" | "omp";

export function piSettingsPath(home = homedir()): string {
  return join(home, ".pi/agent/settings.json");
}

/**
 * #222: how old the extension file on disk is. A terminal that loaded an older copy behaves like
 * the old build, so `cafe extension status` and `cafe doctor` report this instead of only
 * installed / not installed.
 */
export function extensionFreshness(source: string, opts: { newerThan?: number } = {}): { missing?: true; size?: number; mtime?: number; stale?: boolean; path: string } {
  try {
    const st = statSync(source);
    return { path: source, size: st.size, mtime: st.mtimeMs, stale: opts.newerThan !== undefined && st.mtimeMs < opts.newerThan };
  } catch {
    return { path: source, missing: true };
  }
}

/**
 * #222: the running-process surface, next to the file's age. A headless worker is respawned by the
 * supervisor, so "restart it" is wrong advice; a TUI/omp member must be restarted by hand. Given
 * the extension's own mtime and the newest start time among registered members, say which it is.
 */
export function freshnessAdvice(fresh: { mtime?: number; missing?: true }, members: Array<{ mode?: string; startedAt?: number }>): string | undefined {
  if (!fresh.mtime || fresh.missing) return undefined;
  // #222/#268: `startedAt` MUST be the process start (`processStartedAt`), never `registeredAt` — a
  // reconnect moves registeredAt forward and would hide a genuinely older process. An older client
  // that does not report its start is UNKNOWN, never "fresh": it is exactly the member most likely
  // to run an old extension.
  const older = members.filter((m) => m.startedAt !== undefined && m.startedAt < fresh.mtime!);
  const unknown = members.filter((m) => m.startedAt === undefined);
  if (!older.length && !unknown.length) return undefined;
  const headless = older.filter((m) => m.mode === "headless").length;
  const manual = older.length - headless;
  const parts: string[] = [];
  if (manual) parts.push(`${manual} terminal member(s) started before this extension; restart them to load it`);
  if (headless) parts.push(`${headless} headless member(s) will pick it up when the daemon respawns them`);
  if (unknown.length) parts.push(`${unknown.length} member(s) run a client too old to report when it started, so whether they loaded this extension is unknown; restart them to be sure`);
  return parts.join("; ");
}

/**
 * #268: which registered Agents load the pi/omp extension at all. A Codex/Claude Bridge does not,
 * so its age says nothing about the extension. An old record without `agent` is kept (unknown).
 */
export function loadsExtension(a: { role?: string; agent?: string; status?: string }): boolean {
  return a.role === "barista" && a.status !== "offline" && (a.agent === undefined || a.agent === "pi" || a.agent === "omp");
}

/**
 * #268: the `cafe team status` note for one member. Judged by the process start only; registeredAt
 * (moved by every reconnect) is never compared with the extension. No process start = unknown.
 */
/**
 * #284: what a person reads when a member's cafe tools could not learn their parameter names on its
 * runtime. The tools still work, but a misspelled argument (e.g. parent_order_id) is no longer caught.
 */
export function toolProblemNote(problem: string): string {
  return `cafe tools cannot check their arguments here (${problem}); a misspelled argument may go unnoticed. Next: update cafe (cafe extension install) and restart this member`;
}

export function memberFreshnessNote(m: { status?: string; mode?: string; agent?: string; processStartedAt?: number; registeredAt?: number }, extensionMtime: number | undefined): string {
  if (m.status === "offline" || !extensionMtime || (m.agent && m.agent !== "pi" && m.agent !== "omp")) return "";
  const hint = m.mode === "headless" ? "the daemon respawn loads it" : "restart this terminal";
  if (m.processStartedAt === undefined) return ` [extension version unknown (older client): ${hint} to be sure]`;
  return m.processStartedAt < extensionMtime ? ` [stale extension: ${hint}]` : "";
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8")) ?? {};
  } catch {
    return {};
  }
}

function saveJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export interface PiExtensionState {
  installed: boolean;
  settingsPath: string;
  entries: string[];
  entry?: string;
}

export function piExtensionState(home: string, source: string): PiExtensionState {
  const settingsPath = piSettingsPath(home);
  const settings = readJson(settingsPath);
  const entries: string[] = Array.isArray(settings.extensions) ? settings.extensions.filter((e: unknown): e is string => typeof e === "string") : [];
  const target = resolve(source);
  const entry = entries.find((e) => resolve(e) === target);
  return { installed: entry !== undefined, settingsPath, entries, ...(entry ? { entry } : {}) };
}

export function installPiExtension(home: string, source: string, opts: { dryRun?: boolean } = {}): { changed: boolean; alreadyInstalled: boolean; settingsPath: string; dryRun?: boolean } {
  const state = piExtensionState(home, source);
  if (state.installed) return { changed: false, alreadyInstalled: true, settingsPath: state.settingsPath };
  if (opts.dryRun) return { changed: true, alreadyInstalled: false, settingsPath: state.settingsPath, dryRun: true };
  const settings = readJson(state.settingsPath);
  settings.extensions = [...state.entries, resolve(source)];
  saveJson(state.settingsPath, settings);
  return { changed: true, alreadyInstalled: false, settingsPath: state.settingsPath };
}

export function removePiExtension(home: string, source: string): { changed: boolean; settingsPath: string } {
  const settingsPath = piSettingsPath(home);
  const settings = readJson(settingsPath);
  const entries: string[] = Array.isArray(settings.extensions) ? settings.extensions.filter((e: unknown): e is string => typeof e === "string") : [];
  const target = resolve(source);
  const kept = entries.filter((e) => resolve(e) !== target);
  const changed = kept.length !== entries.length;
  if (changed) {
    settings.extensions = kept;
    saveJson(settingsPath, settings);
  }
  return { changed, settingsPath };
}

/** The host's own install command: omp links packages and single files the same way. */
export function ompExtensionCommand(action: "install" | "uninstall", source: string, opts: { dryRun?: boolean; force?: boolean }): string[] {
  return ["omp", action, source, ...(opts.dryRun ? ["--dry-run"] : []), ...(opts.force ? ["--force"] : []), "--json"];
}

export interface OmpExtensionState {
  available: boolean;
  installed: boolean;
  detail: string;
  exitCode?: number;
}

/** The useful first line of a crashed tool's output; stack frames and runtime banners are noise. */
export function summarizeProcessError(stderr: string, stdout = ""): string {
  const lines = `${stderr}\n${stdout}`
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const useful = lines.find((l) => !/^at\s/.test(l) && !/^Bun v/.test(l) && !/^Node\.js v/.test(l) && !/^node:internal/.test(l) && !/^loader-state/.test(l));
  return (useful ?? lines[0] ?? "failed").slice(0, 240);
}

export function ompExtensionState(source: string): OmpExtensionState {
  const r = spawnSync("omp", ["plugin", "list", "--json"], { encoding: "utf8", timeout: 3000 });
  if (r.error) return { available: false, installed: false, detail: "omp not found on PATH" };
  if (r.status !== 0) return { available: false, installed: false, detail: `omp exited ${r.status}: ${summarizeProcessError(r.stderr ?? "", r.stdout ?? "")}`, exitCode: r.status ?? undefined };
  const text = r.stdout;
  const installed = text.includes(source) || text.includes("@cafe/pi-extension");
  return { available: true, installed, detail: installed ? "listed by omp plugin list" : "not listed by omp plugin list" };
}

/** Walk up from the bundled extension file to its package directory (repo layout). */
export function extensionPackageDir(source: string): string | undefined {
  let dir = dirname(resolve(source));
  for (let i = 0; i < 5; i++) {
    const pkg = join(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        if (JSON.parse(readFileSync(pkg, "utf8")).name === "@cafe/pi-extension") return dir;
      } catch {
        // keep walking
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}
