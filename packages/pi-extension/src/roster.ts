import { dirname } from "node:path";
import { CafeFileError, findCafeFile, readCafeFile } from "@cafe/protocol/cafe-file";

/**
 * #202: find the roster directory (`the folder holding a team .cafe`) by walking up from `cwd`.
 * `/cafe-team` used to demand CAFE_TEAM_DIR even when the extension could see the roster itself.
 * A broken `.cafe` on the way up is skipped rather than fatal, so a stale copy beside a worktree
 * does not hide the real roster; `skipped` says which file and why.
 */
export function discoverRoster(cwd: string): { dir?: string; skipped: string[] } {
  const skipped: string[] = [];
  let start: string | undefined = cwd;
  while (start) {
    const file = findCafeFile(start);
    if (!file) return { skipped };
    try {
      if (readCafeFile(file).team) return { dir: dirname(file), skipped };
    } catch (error) {
      skipped.push(error instanceof CafeFileError ? error.detail : (error as Error).message);
    }
    const parent = dirname(dirname(file));
    if (parent === start) return { skipped };
    start = parent;
  }
  return { skipped };
}