import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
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
