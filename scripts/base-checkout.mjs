// #319 (test infra T6/T1): a throwaway checkout of a base commit for A/B scripts (stress, page gate).
//
// `git worktree add --detach` under the OS temp directory. Same dependencies as this tree: its
// node_modules is a folder of symlinks to this tree's packages, except @cafe/*, which resolve to the
// base's own packages; a different package-lock.json gets its own `npm ci`. Cleanup removes only the
// symlinks it made (never their targets), then the worktree, on exit or signal.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { git } from "./test-support.mjs";

/** Check out `base` next to `root`; returns its directory. Removed when the process exits. */
export function checkoutBase(root, base, { label = "base", log = console.log } = {}) {
  const baseDir = join(mkdtempSync(join(tmpdir(), `cafe-${label}-`)), "base");
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      const nm = join(baseDir, "node_modules");
      if (existsSync(nm) && lstatSync(nm).isDirectory()) unlinkLinks(nm);
    } catch {}
    const removed = spawnSync("git", ["worktree", "remove", "--force", baseDir], { cwd: root, stdio: "ignore" }).status === 0;
    rmSync(dirname(baseDir), { recursive: true, force: true });
    if (!removed) spawnSync("git", ["worktree", "prune"], { cwd: root, stdio: "ignore" });
  };
  process.once("exit", cleanup);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.once(signal, () => {
      cleanup();
      process.kill(process.pid, signal);
    });
  }
  git(["worktree", "add", "--detach", baseDir, base], root);
  prepareModules(root, baseDir, log, label);
  return baseDir;
}

function prepareModules(root, baseDir, log, label) {
  const lockOf = (dir) => (existsSync(join(dir, "package-lock.json")) ? readFileSync(join(dir, "package-lock.json"), "utf8") : "");
  if (lockOf(root) !== lockOf(baseDir)) {
    log(`${label}: package-lock.json differs from the base; npm ci in the base worktree`);
    const r = spawnSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: baseDir, stdio: "inherit" });
    if (r.status !== 0) throw new Error("npm ci in the base worktree failed");
    return;
  }
  const nm = join(baseDir, "node_modules");
  mkdirSync(nm);
  for (const entry of readdirSync(join(root, "node_modules"))) {
    if (entry.startsWith(".") && entry !== ".bin") continue; // caches stay per tree
    if (entry === "@cafe") continue;
    symlinkSync(join(root, "node_modules", entry), join(nm, entry));
  }
  mkdirSync(join(nm, "@cafe"));
  for (const pkg of readdirSync(join(baseDir, "packages"))) {
    if (!existsSync(join(baseDir, "packages", pkg, "package.json"))) continue;
    const name = JSON.parse(readFileSync(join(baseDir, "packages", pkg, "package.json"), "utf8")).name;
    if (name?.startsWith("@cafe/")) symlinkSync(join(baseDir, "packages", pkg), join(nm, "@cafe", basename(name)));
  }
}

/** Remove the symlinks we made (never their targets), then the directories. */
function unlinkLinks(dir) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) unlinkSync(p);
    else if (st.isDirectory()) unlinkLinks(p);
  }
  rmSync(dir, { recursive: true, force: true });
}
