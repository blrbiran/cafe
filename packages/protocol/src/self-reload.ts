/**
 * Round 187: how often a session tries to load newer code before it leaves that to a person. The CLI
 * (`self-replace.ts`) and the pi extension (`self-reload.ts`) share it. The count is in the environment
 * because it must survive `execve` and an in-process extension reload.
 */
export const RELOADS_ENV = "CAFE_RELOADS";
/** During an update the launcher picks the new release only once its health check passed. */
const DELAYS_MS = [0, 10_000, 60_000, 5 * 60_000];

export const reloads = {
  /** Attempts since the last connection that worked. More than 0 at startup: this is the reloaded code. */
  count: (): number => Number(process.env[RELOADS_ENV]) || 0,
  /** The wait before the next attempt; undefined when there is none left. */
  delay: (): number | undefined => DELAYS_MS[reloads.count()],
  add(): void { process.env[RELOADS_ENV] = String(reloads.count() + 1); },
  reset(): void { delete process.env[RELOADS_ENV]; },
};

/** The first dial of reloaded code failed in a way that an update still in progress explains: keep dialling. */
export const mayPass = (error: unknown): boolean => {
  const code = (error as { code?: string }).code;
  return !code || code === "protocol_mismatch" || code === "timeout";
};
