import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Round 91 (#319 v8 D3): one atomic file writer, lifted out of `supervisor.ts`.
 *
 * The supervisor writes several small state files (team sync intent, runtime records, worker log
 * markers) and every one of them must survive a crash without leaving a half-written JSON that the
 * next start parses as reality. The pattern is the same in each place: write a sibling temp file with
 * 0600, then rename over the target — a rename is atomic on the same filesystem, so a reader never
 * sees a partial document.
 *
 * `required` distinguishes the two callers this had: a best-effort write (a log marker — a failure to
 * write must not stop a worker) from a load-bearing one (a roster intent — a failure must surface).
 */
export function writeAtomic(path: string, text: string, required = false): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    if (required) throw err;
  }
}
