/**
 * #319 v18 §3.B.5: the "still running" status predicate, dependency-free so the web UI can import it
 * without pulling zod into its bundle (the trap recorded in the handoff). The Daemon, CLI, Web and
 * pi/omp extension used to spell the three statuses out by hand; `tests/status-predicate.test.ts`
 * pins the one function and the call sites.
 */
export const OPEN_STATUSES = ["routing", "delivering", "working"] as const;

/** Whether a Thread is still running: routing, delivering, or working. */
export function isOpenStatus(status: string | undefined): boolean {
  return status === "routing" || status === "delivering" || status === "working";
}