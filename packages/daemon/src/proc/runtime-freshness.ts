import { accessSync, closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";

const PACKAGE_NAMES = {
  pi: ["@earendil-works/pi-coding-agent", "@mariozechner/pi-coding-agent"],
  omp: ["@oh-my-pi/pi-coding-agent"],
};
const MAX_PATH_ENTRIES = 64;
const MAX_MANIFEST_BYTES = 32 * 1024;

type Runtime = keyof typeof PACKAGE_NAMES;
export type RuntimeChange = { agent: Runtime; changed: "executable" | "package" };
type MarkKind = "file" | "directory" | "directory-identity";
type FileMark = { path: string; signature: string; kind: MarkKind };
export type RuntimeLaunch = { agent: Runtime; selected: string; binary: FileMark; pkg: FileMark[] };

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

// null is positive evidence of removal/replacement; undefined (e.g. unreadable) is not.
function signature(path: string, kind: MarkKind): string | null | undefined {
  try {
    const s = statSync(path, { bigint: true });
    if (kind === "file" ? !s.isFile() : !s.isDirectory()) return null;
    const identity = `${s.dev}:${s.ino}`;
    return kind === "directory-identity" ? identity : `${identity}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch (e) {
    return missing(e) ? null : undefined;
  }
}

function mark(path: string, kind: MarkKind = "file"): FileMark | undefined {
  const observed = signature(path, kind);
  return observed ? { path, kind, signature: observed } : undefined;
}

function smallManifest(path: string): { name?: unknown; bin?: Partial<Record<Runtime, unknown>> } | undefined {
  try {
    const entry = lstatSync(path);
    if (!entry.isFile() || entry.size > MAX_MANIFEST_BYTES) return;
    const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_MANIFEST_BYTES) return;
      const buf = Buffer.alloc(st.size + 1);
      const size = readSync(fd, buf, 0, buf.length, 0);
      if (size !== st.size) return;
      return JSON.parse(buf.toString("utf8", 0, size));
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function packageMarks(agent: Runtime, binary: string): FileMark[] {
  let dir = dirname(binary);
  for (let i = 0; i < 5; i++) {
    const manifest = join(dir, "package.json");
    const pkg = smallManifest(manifest);
    const entry = pkg?.bin?.[agent];
    if (typeof pkg?.name === "string" && PACKAGE_NAMES[agent].includes(pkg.name) && typeof entry === "string" && !isAbsolute(entry)) {
      try {
        if (realpathSync.native(`${dir}/${entry}`) === binary) {
          // Check package-root replacement, not incidental changes to unrelated entries in it.
          // Pi lazily loads hashed provider chunks; that directory can change without touching
          // the entry or manifest. This is one extra stat, not a scan of the directory tree.
          return [mark(dir, "directory-identity"), mark(manifest), agent === "pi" ? mark(join(dir, "dist/bundle/chunks"), "directory") : undefined]
            .filter((file) => file !== undefined);
        }
      } catch { /* cannot establish this manifest owns the launcher */ }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [];
}

/**
 * A best-effort pre-launch snapshot of the supervisor's executable selection. Use its actual
 * command, cwd and PATH, never the CLI's PATH (or a guess about global npm roots). Do not execute
 * probes, follow arbitrary wrapper logic, or use this observation to decide whether to launch.
 */
export function observeRuntimeLaunch(agent: Runtime, bin: string, cwd: string, path: string | undefined): RuntimeLaunch | undefined {
  if (process.platform === "win32") return;
  const dirs = isAbsolute(bin) || bin.includes("/") ? [""] : path?.split(delimiter, MAX_PATH_ENTRIES + 1);
  if (!dirs || dirs.length > MAX_PATH_ENTRIES) return;
  let observed: Omit<RuntimeLaunch, "pkg"> | undefined;
  for (const dir of dirs) {
    const candidate = dir ? `${dir}/${bin}` : bin;
    // Preserve lookup semantics for `..` following symlinks instead of normalizing it away.
    const selected = isAbsolute(candidate) ? candidate : `${cwd}/${candidate}`;
    let binary: string;
    try {
      binary = realpathSync.native(selected);
    } catch (e) {
      if (missing(e)) continue;
      return;
    }
    const identity = signature(binary, "file");
    if (identity === undefined) return;
    if (identity === null) continue;
    try {
      accessSync(binary, constants.X_OK);
    } catch (e) {
      if (missing(e) || (e as NodeJS.ErrnoException).code === "EACCES") continue;
      return;
    }
    // X_OK is not proof the guard can execute that file (e.g. the shebang interpreter is gone).
    // If it can fall through to a different candidate, metadata alone cannot tell which it ran.
    if (observed && observed.binary.path !== binary) return;
    observed ??= { agent, selected, binary: { path: binary, signature: identity, kind: "file" } };
  }
  if (observed) return { ...observed, pkg: packageMarks(agent, observed.binary.path) };
}

/**
 * #344: which runtime an executable is when its name does not say (a renamed copy, a versioned path):
 * the one whose installed package manifest owns the resolved binary. A wrapper script is not
 * identified; callers keep their fallback for it.
 */
export function runtimeOf(bin: string, cwd: string, path: string | undefined): Runtime | undefined {
  for (const agent of Object.keys(PACKAGE_NAMES) as Runtime[]) {
    if (observeRuntimeLaunch(agent, bin, cwd, path)?.pkg.length) return agent;
  }
}

/** Look for positive differences only. Matching marks don't prove every loaded module is current. */
export function runtimeChange(launch: RuntimeLaunch): RuntimeChange | undefined {
  const changed = (file: FileMark) => {
    const now = signature(file.path, file.kind);
    return now !== undefined && now !== file.signature;
  };
  const change = (changed: RuntimeChange["changed"]): RuntimeChange => ({ agent: launch.agent, changed });
  try {
    if (realpathSync.native(launch.selected) !== launch.binary.path) return change("executable");
  } catch (e) {
    if (missing(e)) return change("executable");
    return;
  }
  if (launch.pkg.some(changed)) return change("package");
  if (changed(launch.binary)) return change("executable");
}
