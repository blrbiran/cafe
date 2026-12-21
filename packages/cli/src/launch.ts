import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { cafeHomeOf } from "@cafe/protocol/home";
import { PROTOCOL_VERSION, TRIAL_DONE_ENV, preferRelease } from "@cafe/protocol/version";

type Pkg = { name?: unknown; version?: unknown; cafe?: { protocol?: unknown; handover?: unknown } } | null;
type State = { lastGood?: unknown; followed?: unknown; trial?: { pid?: unknown; to?: unknown }; pinned?: { to?: unknown; install?: unknown } } | null;

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;

/** The version of the install `ownBin` belongs to: a release's package.json, or a checkout's root one. */
export function installVersion(ownBin: string): string | undefined {
  for (const rel of ["../package.json", "../../../package.json"]) {
    try {
      const pkg = readJson<Pkg>(resolve(dirname(ownBin), rel));
      if (pkg && pkg.name !== "@cafe/cli" && typeof pkg.version === "string") return pkg.version;
    } catch { /* try the next */ }
  }
  return undefined;
}

/**
 * The `bin/cafe.js` this process should run instead of its own install, or undefined (#27).
 *
 * Every entry point (the terminal, the Codex hook, the Claude plugin's argv, the autostart job) runs
 * this first, so it is the one place that decides which release runs on a Home (Round 172, spec
 * 2026-12-21-cafe-in-place-handover-design.md §3.1):
 *   1. A handover in this very process (`update.json` `trial.pid` is this PID) runs the trial's release,
 *      when it declares `cafe.handover: 1`. Its own launcher must not redirect it (a rollback to an older
 *      release while a newer one is `current`).
 *   2. This Home's `current`, when it passed its health check (`lastGood`) and `preferRelease` says it
 *      should run instead of this install: a newer version or protocol, or another build of a version
 *      this Home followed from its hub (never another build over a hub's or a developer's own install).
 *   2b. `current` when a person rolled back to it (`pinned`) and this install is the one that was there
 *      then: a rollback is not undone by a restart because the install is newer (code review M5).
 *   3. Otherwise this install.
 *
 * Part of the cross-version contract (version.ts): an older install's launcher reads a newer Home.
 * Never throws: anything unreadable means "run yourself". Cost: a few small reads and realpaths.
 */
export function launchTarget(ownBin: string, env: Record<string, string | undefined> = process.env, pid = process.pid): string | undefined {
  try {
    const home = cafeHomeOf(env);
    const releases = realpathSync(join(home, "releases"));
    const self = realpathSync(ownBin);
    const run = (dir: string) => {
      const bin = join(dir, "bin", "cafe.js");
      return realpathSync(bin) === self ? undefined : bin;
    };
    let state: State = null;
    try { state = readJson<State>(join(home, "update.json")); } catch { /* no state: rules 2–3 */ }
    const trial = state?.trial;
    // A process that already fell back from its trial never goes back into it (code review I2).
    if (trial && trial.pid === pid && env[TRIAL_DONE_ENV] !== String(pid) && typeof trial.to === "string" && basename(trial.to) === trial.to) {
      const dir = join(home, "releases", trial.to);
      if (readJson<Pkg>(join(dir, "package.json"))?.cafe?.handover === 1) return run(dir);
    }
    const release = resolve(home, readlinkSync(join(home, "current")));
    // Real paths: the link may have been written through another spelling of the Home (code review M5).
    if (realpathSync(dirname(release)) !== releases) return undefined;
    const name = basename(release);
    if (state?.lastGood !== name) return undefined;
    const pkg = readJson<Pkg>(join(release, "package.json"));
    const own = installVersion(ownBin);
    // A rollback a person chose holds over this install while it is still the install of that moment (M5).
    const pinned = state.pinned;
    if (pinned?.to === name && typeof pinned.install === "string" && pinned.install === own) return run(release);
    if (typeof pkg?.version !== "string" || typeof pkg.cafe?.protocol !== "number" || !own) return undefined;
    const prefer = preferRelease({ version: pkg.version, protocol: pkg.cafe.protocol }, { version: own, protocol: PROTOCOL_VERSION }, { builds: state.followed === name });
    return prefer ? run(release) : undefined;
  } catch {
    return undefined;
  }
}
