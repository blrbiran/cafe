import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, sep } from "node:path";

/**
 * The absolute path of the executable `binary` names: itself when absolute, else the first executable
 * file of that name on `path`. A relative entry is skipped: a worker runs in the project, whose own `pi`
 * must not be picked up. Symlinks stay as they are, because a launcher can depend on its name, and the
 * path is not normalized: `link/..` is the parent of the link's target. The CLI's "the daemon does not
 * see it yet" check (walkthrough P2-4) and `cafe setup` use this one lookup.
 */
export function findExecutable(binary: string, path: string): string | undefined {
  const candidates = isAbsolute(binary) ? [binary] : /[\\/]/.test(binary) ? [] : path.split(delimiter)
    .filter(isAbsolute).map((dir) => `${dir}${sep}${binary}`);
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* missing or not executable: keep looking on PATH */ }
  }
}
