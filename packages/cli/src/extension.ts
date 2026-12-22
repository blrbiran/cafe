import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";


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
 * #284: what a person reads when a member's cafe tools could not learn their parameter names on its
 * runtime. The tools still work, but a misspelled argument (e.g. parent_order_id) is no longer caught.
 */
export function toolProblemNote(problem: string): string {
  return `cafe tools cannot check their arguments here (${problem}); a misspelled argument may go unnoticed. Next: update cafe (cafe extension install) and restart this member`;
}

/**
 * #268: the `cafe team status` note for one member. Judged by the process start only; registeredAt
 * (moved by every reconnect) is never compared with the extension. No process start = unknown.
 */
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

export type PiInstallWay = "extensions" | "packages";

export interface PiExtensionState {
  /** pi loads the current cafe extension (from `extensions[]`, `packages[]` or both). */
  installed: boolean;
  settingsPath: string;
  entries: string[];
  entry?: string;
  /** #314: which settings list makes pi load it; empty when not installed. */
  via: PiInstallWay[];
  /** #314: the `packages[]` source that loads cafe's package, as written in settings. */
  packageSource?: string;
  /** #313: an `extensions[]` entry still naming cafe's old entry file (`src/index.ts`). */
  legacyEntry?: string;
  /**
   * Round 171 (code review I1): a cafe extension entry that loads ANOTHER installation's file (an older
   * install a Home moved away from, e.g. after `cafe update follow`). pi loads it and this daemon refuses it.
   */
  otherEntry?: string;
}

/**
 * #314: resolve a settings path the way pi does — `~` and `file://` expanded, relative paths taken
 * from the settings directory (~/.pi/agent), not from the cwd.
 */
function resolvePiPath(input: string, baseDir: string, home: string): string {
  let p = input.trim();
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = join(home, p.slice(2));
  else if (/^file:\/\//.test(p)) p = fileURLToPath(p);
  return isAbsolute(p) ? resolve(p) : resolve(baseDir, p);
}

/** pi's non-local package sources; everything else is a local path. */
function isLocalPackageSource(source: string): boolean {
  return !/^(npm|git|github|http|https|ssh|builtin):/.test(source.trim());
}

/** Symlinks resolved as far as the path exists, so a removed file (#313's old entry) still compares. */
function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonicalPath(parent), basename(path));
  }
}

function samePath(a: string, b: string): boolean {
  return a === b || canonicalPath(a) === canonicalPath(b);
}

/**
 * A cafe pi extension entry of any install: a release's dist/pi-extension.js, a checkout's source (#313's
 * old entry too), or a Cafe Home's link. The path shape alone is not enough where the file exists:
 * another project may ship a dist/pi-extension.js, so its package must be cafe's. A missing file is
 * judged by its shape (pi cannot load it anyway).
 */
function looksLikeCafeExtension(path: string): boolean {
  const release = /(?:^|[\\/])dist[\\/]pi-extension\.js$/.test(path);
  const source = /[\\/]pi-extension[\\/]src[\\/](?:cafe|index)\.ts$/.test(path);
  const link = /[\\/]extension[\\/]cafe\.js$/.test(path);
  if (!release && !source && !link) return false;
  if (!existsSync(path)) return true;
  const manifest = join(dirname(path), release || source ? ".." : ".", "package.json");
  const name = readJson(manifest).name;
  return name === "@blrbiran/cafe" || name === "@cafe/pi-extension";
}

/** The published layout: the package around the bundled file, whose `pi.extensions` is only that file. */
function manifestPackageDir(entry: string): string | undefined {
  let dir = dirname(entry);
  for (let i = 0; i < 3; i++) {
    const listed: unknown = readJson(join(dir, "package.json")).pi?.extensions;
    if (Array.isArray(listed) && listed.length && listed.every((e) => typeof e === "string" && resolve(dir, e) === entry)) return dir;
    dir = dirname(dir);
  }
  return undefined;
}

/** What counts as cafe's own in pi's settings: the current entry, its package dir, and the old entry (#313). */
function cafeTargets(source: string): { entry: string; packageDir?: string; legacy?: string } {
  const entry = resolve(source);
  const repoDir = extensionPackageDir(source);
  const packageDir = repoDir ?? manifestPackageDir(entry);
  const legacy = repoDir ? join(repoDir, "src/index.ts") : undefined;
  return { entry, ...(packageDir ? { packageDir } : {}), ...(legacy && legacy !== entry ? { legacy } : {}) };
}

function packageSourceOf(p: unknown): string | undefined {
  if (typeof p === "string") return p;
  if (p && typeof p === "object" && typeof (p as { source?: unknown }).source === "string") return (p as { source: string }).source;
  return undefined;
}

/** pi's settings, with predicates for which entries are cafe's own. */
function piSettings(home: string, source: string) {
  const settingsPath = piSettingsPath(home);
  const settings = readJson(settingsPath);
  const entries: string[] = Array.isArray(settings.extensions) ? settings.extensions.filter((e: unknown): e is string => typeof e === "string") : [];
  const packages: unknown[] = Array.isArray(settings.packages) ? settings.packages : [];
  const baseDir = dirname(settingsPath);
  const t = cafeTargets(source);
  const isCurrent = (e: string) => {
    const r = resolvePiPath(e, baseDir, home);
    return samePath(r, t.entry) || (t.packageDir !== undefined && samePath(r, t.packageDir));
  };
  const isLegacy = (e: string) => t.legacy !== undefined && samePath(resolvePiPath(e, baseDir, home), t.legacy);
  /** Any install's cafe extension that is not the current one (Round 171). */
  const isOther = (e: string) => !isCurrent(e) && !isLegacy(e) && looksLikeCafeExtension(resolvePiPath(e, baseDir, home));
  const isCafePackage = (p: unknown) => {
    const src = packageSourceOf(p);
    return src !== undefined && isLocalPackageSource(src) && isCurrent(src);
  };
  return { settingsPath, settings, entries, packages, isCurrent, isLegacy, isOther, isCafePackage };
}

export function piExtensionState(home: string, source: string): PiExtensionState {
  const c = piSettings(home, source);
  const entry = c.entries.find(c.isCurrent);
  const pkg = c.packages.find(c.isCafePackage);
  const legacyEntry = c.entries.find(c.isLegacy);
  const otherEntry = c.entries.find(c.isOther);
  const via: PiInstallWay[] = [...(entry !== undefined ? ["extensions" as const] : []), ...(pkg !== undefined ? ["packages" as const] : [])];
  return {
    installed: via.length > 0,
    settingsPath: c.settingsPath,
    entries: c.entries,
    via,
    ...(entry !== undefined ? { entry } : {}),
    ...(pkg !== undefined ? { packageSource: packageSourceOf(pkg) } : {}),
    ...(legacyEntry !== undefined ? { legacyEntry } : {}),
    ...(otherEntry !== undefined ? { otherEntry } : {}),
  };
}

/** #314/#313: how pi loads cafe, in one phrase for `cafe extension status` and `cafe doctor`. */
export function describePiInstall(state: PiExtensionState): string {
  const old = state.legacyEntry ? `; also the old entry ${state.legacyEntry} (cafe extension install removes it)` : "";
  if (state.installed) return `installed via ${state.via.join(" and ")}${old}`;
  if (state.legacyEntry) return `installed with the old entry ${state.legacyEntry}; run cafe extension install to switch to the new one`;
  return "not installed";
}

/**
 * Add cafe to pi's `extensions[]`. Round 171 (#27): `entry` is what is written, normally this Home's
 * link (`<home>/extension/cafe.js`), which every daemon start points at the release it runs. Every
 * other cafe entry (another install's file, the #313 old entry, a direct path to this install) is
 * replaced in place by it, so pi never loads two copies and the person's order is kept. The package
 * form (#314) already loads cafe and is left alone.
 */
export function installPiExtension(
  home: string,
  source: string,
  opts: { dryRun?: boolean; entry?: string } = {},
): { changed: boolean; alreadyInstalled: boolean; settingsPath: string; via: PiInstallWay[]; migratedFrom?: string; dryRun?: boolean } {
  const state = piExtensionState(home, source);
  const c = piSettings(home, source);
  const target = opts.entry ?? resolve(source);
  const baseDir = dirname(c.settingsPath);
  const isCafe = (e: string) => c.isCurrent(e) || c.isLegacy(e) || looksLikeCafeExtension(resolvePiPath(e, baseDir, home)) || resolvePiPath(e, baseDir, home) === resolve(target);
  const viaPackage = c.packages.some(c.isCafePackage);
  let placed = viaPackage;
  let migratedFrom: string | undefined;
  const entries = c.entries.flatMap((e) => {
    if (!isCafe(e)) return [e];
    if (e !== target) migratedFrom ??= e;
    if (placed) return [];
    placed = true;
    return [target];
  });
  if (!placed) entries.push(target);
  const changed = JSON.stringify(entries) !== JSON.stringify(c.entries);
  const base = { settingsPath: c.settingsPath, ...(migratedFrom ? { migratedFrom } : {}) };
  if (!changed) return { changed: false, alreadyInstalled: true, via: state.via, ...base };
  if (opts.dryRun) return { changed: true, alreadyInstalled: state.installed, via: state.installed ? state.via : ["extensions"], dryRun: true, ...base };
  c.settings.extensions = entries;
  saveJson(c.settingsPath, c.settings);
  return { changed: true, alreadyInstalled: state.installed, via: piExtensionState(home, source).via, ...base };
}

export function removePiExtension(home: string, source: string): { changed: boolean; settingsPath: string; removed: { extensions: number; packages: number } } {
  const c = piSettings(home, source);
  // #314/#313: cafe's own entries only — the current file, its package dir, or the old src/index.ts.
  const keptEntries = c.entries.filter((e) => !c.isCurrent(e) && !c.isLegacy(e) && !c.isOther(e));
  const keptPackages = c.packages.filter((p) => !c.isCafePackage(p));
  const removed = { extensions: c.entries.length - keptEntries.length, packages: c.packages.length - keptPackages.length };
  const changed = removed.extensions + removed.packages > 0;
  if (changed) {
    if (removed.extensions) c.settings.extensions = keptEntries;
    if (removed.packages) c.settings.packages = keptPackages;
    saveJson(c.settingsPath, c.settings);
  }
  return { changed, settingsPath: c.settingsPath, removed };
}

export type ExtensionAction = "install" | "uninstall";
export type ExtensionOutcome =
  | { ok: true; detail: string }
  | { ok: false; detail: string; next: string; exitCode?: number };

/** The host's own install command: omp links packages and single files the same way. */
export function ompExtensionCommand(action: ExtensionAction, source: string, opts: { dryRun?: boolean; force?: boolean }): ["omp", ...string[]] {
  return ["omp", action, source, ...(opts.dryRun ? ["--dry-run"] : []), ...(opts.force ? ["--force"] : []), "--json"];
}

export function updateOmpExtension(action: ExtensionAction, source: string, opts: { dryRun?: boolean; force?: boolean }): ExtensionOutcome {
  const cmd = ompExtensionCommand(action, source, opts);
  if (opts.dryRun) return { ok: true, detail: `would run ${cmd.join(" ")}` };

  const [bin, ...args] = cmd;
  const r = spawnSync(bin, args, { encoding: "utf8" });
  if (!r.error && r.status === 0) return { ok: true, detail: action === "install" ? "installed" : "uninstalled" };

  const next = "run `omp --version`, check the oh-my-pi installation, then retry";
  if (r.error) {
    const operation = r.pid ? "complete" : "start";
    const code = (r.error as NodeJS.ErrnoException).code;
    return { ok: false, detail: `could not ${operation} omp (${code ?? "unknown error"})`, next };
  }
  const reason = summarizeProcessError(r.stderr ?? "", r.stdout ?? "");
  if (r.signal) return { ok: false, detail: `omp terminated by ${r.signal}: ${reason}`, next };
  return { ok: false, detail: reason, next, exitCode: r.status ?? undefined };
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
