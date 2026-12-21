import { createHash } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, sep } from "node:path";

function containedLink(root: string, path: string): boolean {
  const target = readlinkSync(path);
  if (isAbsolute(target)) return false;
  let prefix = dirname(path);
  let resolved = prefix;
  try {
    // Check each hop before `..` can cross the root. Resolve the raw prefixes so
    // `..` after a directory symlink is interpreted by the filesystem.
    for (const part of target.split(sep)) {
      if (part === ".." && resolved === root) return false;
      prefix += `${sep}${part}`;
      resolved = realpathSync.native(prefix);
      if (resolved !== root && !resolved.startsWith(`${root}${sep}`)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Record paths, kinds, modes and bytes without following a file link outside the tree. */
export function releaseTreeIdentity(path: string): string {
  if (!lstatSync(path).isDirectory()) throw new Error(`bad_package: release is not a directory: ${path}`);
  const root = realpathSync.native(path);
  const digest = createHash("sha256");
  const entry = (name: string) => {
    const path = name ? join(root, name) : root;
    const stat = lstatSync(path);
    const mode = stat.mode & 0o7777;
    if (stat.isDirectory()) {
      digest.update(`${JSON.stringify([name, "directory", mode])}\n`);
      for (const child of readdirSync(path).sort()) entry(name ? `${name}/${child}` : child);
    } else if (stat.isSymbolicLink()) {
      if (!containedLink(root, path)) throw new Error(`bad_package: release link does not resolve within the package: ${path}`);
      digest.update(`${JSON.stringify([name, "link", readlinkSync(path)])}\n`);
    } else if (stat.isFile() && stat.nlink === 1) {
      const bytes = readFileSync(path);
      digest.update(`${JSON.stringify([name, "file", mode, bytes.length])}\n`).update(bytes);
    } else {
      throw new Error(`bad_package: unsupported or multiply linked release entry: ${path}`);
    }
  };
  entry("");
  return digest.digest("hex");
}

export function assertReleaseIdentity(path: string, expected: string, phase: string): void {
  if (releaseTreeIdentity(path) !== expected) throw new Error(`bad_package: release contents changed ${phase}`);
}

export interface PreparedRelease {
  publish(): void;
  dispose(): void;
}

function reuseInstalled(expected: string, target: string): boolean {
  if (!lstatSync(target, { throwIfNoEntry: false })) return false;
  const message = `release_conflict: ${target} already exists and cannot be reused for this artifact`;
  let actual: string;
  try {
    actual = releaseTreeIdentity(target);
  } catch (cause) {
    throw new Error(message, { cause });
  }
  if (actual !== expected) throw new Error(message);
  return true;
}

/** Copy into a private sibling before drain; the caller holds the maintenance lock. */
export function prepareReleaseTree(unpacked: string, target: string, identity: string): PreparedRelease {
  if (reuseInstalled(identity, target)) return {
    publish() {
      if (!reuseInstalled(identity, target)) throw new Error(`release_conflict: ${target} disappeared after preflight`);
    },
    dispose() {},
  };
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".staging-"));
  const dispose = () => rmSync(staging, { recursive: true, force: true });
  try {
    cpSync(unpacked, staging, { recursive: true, verbatimSymlinks: true });
    assertReleaseIdentity(staging, identity, "while staging");
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    // Never make a new artifact selectable until backup and pointer switching hold the writer lease.
    publish() {
      if (reuseInstalled(identity, target)) return;
      assertReleaseIdentity(staging, identity, "before publication");
      renameSync(staging, target);
    },
    dispose,
  };
}
