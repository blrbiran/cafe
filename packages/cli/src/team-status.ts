/** Terminal Thread counts for a team/channel summary line (#234). `failed` here is the
 * Thread's own terminal status, not `cafe stats`'s undelivered-Order count. */
export function threadOutcome(t: { failedThreads?: number; doneThreads?: number }): string {
  const failed = t.failedThreads ?? 0;
  const done = t.doneThreads ?? 0;
  if (!failed && !done) return "";
  return `, ${failed} failed, ${done} done`;
}