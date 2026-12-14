import assert from "node:assert/strict";
import type { IncomingHttpHeaders } from "node:http";

/** Fixture transport only. Never invent a successful receipt or forward a stale request. */
export async function guardedFixtureShutdown(base: string, expected: { pid: number; homeId: string }, incoming: IncomingHttpHeaders,
  before: (signal: AbortSignal, deadline: number) => Promise<void>,
  { timeoutMs = 2100, headers = {}, caller }: { timeoutMs?: number; headers?: Record<string, string>; caller?: AbortSignal } = {}) {
  assert.match(base, /^http:\/\/127\.0\.0\.1:\d+$/, "expected the isolated loopback fixture");
  const pid = incoming["x-cafe-expected-pid"];
  const home = incoming["x-cafe-expected-home"];
  assert(pid === String(expected.pid) && home === expected.homeId, "candidate shutdown guard is missing or changed");
  const deadline = performance.now() + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
  signal.throwIfAborted();
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { await Promise.race([aborted, before(signal, deadline)]); }
  finally { signal.removeEventListener("abort", onAbort); }
  signal.throwIfAborted();
  // The callback may include synchronous native and disk observations; the timer alone can't bound them.
  assert(performance.now() < deadline, "candidate shutdown guard budget expired");
  const response = await fetch(`${base}/api/shutdown`, {
    method: "POST", headers: { ...headers, "x-cafe-expected-pid": pid, "x-cafe-expected-home": home }, redirect: "error", signal,
  });
  const body = await response.text();
  signal.throwIfAborted();
  assert(performance.now() < deadline, "candidate shutdown receipt exceeded the guard budget");
  return { status: response.status, body };
}
