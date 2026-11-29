import { dirname } from "node:path";
import { findCafeFile, readCafeFile } from "@cafe/protocol/cafe-file";

/**
 * #202: find the roster directory (`the folder holding a team .cafe`) by walking up from `cwd`.
 * `/cafe-team` used to demand CAFE_TEAM_DIR even when the extension could see the roster itself.
 * A broken `.cafe` on the way up is skipped rather than fatal, so a stale copy beside a worktree
 * does not hide the real roster.
 */
export function discoverRoster(cwd: string): string | undefined {
  let start: string | undefined = cwd;
  while (start) {
    const file = findCafeFile(start);
    if (!file) return undefined;
    try {
      if (readCafeFile(file).team) return dirname(file);
    } catch {
      // A broken or partial .cafe: keep walking up from its parent.
    }
    const parent = dirname(dirname(file));
    if (parent === start) return undefined;
    start = parent;
  }
  return undefined;
}