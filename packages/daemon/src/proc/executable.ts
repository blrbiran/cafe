import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

/**
 * The absolute path of the executable `binary` names: itself when absolute, else the first executable
 * file of that name on `path`. A relative entry is skipped: a worker runs in the project, whose own `pi`
 * must not be picked up. Symlinks stay as they are, because a launcher can depend on its name. The CLI's "the daemon does not see it yet"
 * check (walkthrough P2-4) and `cafe setup` use this one lookup.
 */
export function findExecutable(binary: string, path: string): string | undefined {
  const candidates = isAbsolute(binary) ? [binary] : /[\\/]/.test(binary) ? [] : path.split(delimiter)
    .filter(isAbsolute).map((dir) => join(dir, binary));
  for (const candidate of candidates) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* missing or not executable: keep looking on PATH */ }
  }
}
