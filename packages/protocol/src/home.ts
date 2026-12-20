import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The Cafe Home a process uses: `CAFE_HOME`, else `~/.cafe`. Round 171: shared by the daemon's
 * `cafeHome()` and the CLI launcher (part of the cross-version contract, see version.ts), so the
 * launcher of one release finds the same Home as the release it hands over to.
 */
export function cafeHomeOf(env: Record<string, string | undefined> = process.env): string {
  return env.CAFE_HOME ?? join(homedir(), ".cafe");
}
