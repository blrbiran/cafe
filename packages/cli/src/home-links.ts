import { mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Round 171 (#27): stable paths in a Cafe Home that always lead to the release this Home's daemon runs.
 *
 * A terminal pi/omp session loads the path written into its settings, and Claude Code and Codex read
 * the skill through a link. Pointing those at one installation's files meant a Home that moved to
 * another release (a child that followed its hub, an `update apply`) kept loading the old one. They
 * point here instead, and the daemon repoints these links at its own release whenever it starts.
 *
 *   <home>/extension/cafe.js       → the release's pi extension (pi and omp follow the link, checked
 *                                    with both runtimes, including a `.js` link to the `.ts` source)
 *   <home>/extension/package.json  → makes the directory a package omp can install (omp installs
 *                                    package directories, not files)
 *   <home>/skill                   → the release's skills/cafe directory
 *
 * Part of the cross-version contract (version.ts). Each link is replaced atomically (tmp + rename).
 */
export function homeLinkPaths(home: string): { extensionDir: string; extension: string; skill: string } {
  const extensionDir = join(home, "extension");
  return { extensionDir, extension: join(extensionDir, "cafe.js"), skill: join(home, "skill") };
}

/** Point this Home's links at one release's files. True when anything changed. */
export function refreshHomeLinks(home: string, release: { extension: string; skill: string; version: string }): boolean {
  const paths = homeLinkPaths(home);
  mkdirSync(paths.extensionDir, { recursive: true });
  const manifest = `${JSON.stringify({ name: "@cafe/pi-extension", version: release.version, type: "module", pi: { extensions: ["./cafe.js"] } }, null, 2)}\n`;
  let changed = relink(paths.extension, release.extension);
  changed = writeIfChanged(join(paths.extensionDir, "package.json"), manifest) || changed;
  changed = relink(paths.skill, release.skill) || changed;
  return changed;
}

function relink(path: string, target: string): boolean {
  try {
    if (readlinkSync(path) === target) return false;
  } catch {
    // absent, or not a link: replaced below (a directory there makes rename fail, which is reported)
  }
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  renameSync(tmp, path);
  return true;
}

function writeIfChanged(path: string, text: string): boolean {
  try {
    if (readFileSync(path, "utf8") === text) return false;
  } catch {
    // absent
  }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
  return true;
}
