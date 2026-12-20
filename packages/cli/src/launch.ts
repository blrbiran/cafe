import { readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { cafeHomeOf } from "@cafe/protocol/home";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";

/**
 * Round 171 (#27): the `bin/cafe.js` this process should run instead of its own install, or undefined.
 *
 * A child Home that followed its hub runs the hub's release from `<home>/current`, while the `cafe` on
 * PATH is still the install the person made. Every entry point (the terminal, the Codex hook, the
 * Claude plugin's argv, a job that names this install) starts here, so one rule picks the release:
 * this Home's `current` when it is HEALTHY (`update.json` `lastGood`: the updater's health check passed;
 * a failed candidate must not take every command, including the repair ones, down with it) and speaks
 * a NEWER protocol than this install. Otherwise this install runs itself, as before. On a hub or a
 * standalone `current` never speaks a newer protocol than the person's install, so nothing changes there.
 *
 * Part of the cross-version contract (version.ts): an older install's launcher reads a newer Home.
 * Never throws: anything unreadable means "run yourself". Cost: two small reads and a realpath.
 */
export function launchTarget(ownBin: string, env: Record<string, string | undefined> = process.env): string | undefined {
  try {
    const home = cafeHomeOf(env);
    const release = resolve(home, readlinkSync(join(home, "current")));
    // Real paths: the link may have been written through another spelling of the Home (code review M5).
    if (realpathSync(dirname(release)) !== realpathSync(join(home, "releases"))) return undefined;
    const state = JSON.parse(readFileSync(join(home, "update.json"), "utf8")) as { lastGood?: unknown } | null;
    if (state?.lastGood !== basename(release)) return undefined;
    const pkg = JSON.parse(readFileSync(join(release, "package.json"), "utf8")) as { cafe?: { protocol?: unknown } } | null;
    const protocol = pkg?.cafe?.protocol;
    if (typeof protocol !== "number" || protocol <= PROTOCOL_VERSION) return undefined;
    const bin = join(release, "bin", "cafe.js");
    return realpathSync(bin) === realpathSync(ownBin) ? undefined : bin;
  } catch {
    return undefined;
  }
}
