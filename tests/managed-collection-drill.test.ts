import { createServer } from "node:http";
import { setTimeout } from "node:timers/promises";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { guardedFixtureShutdown } from "../scripts/managed-collection-shutdown.ts";

const expected = { pid: 42, homeId: "fixture-home" };
const guard = { "x-cafe-expected-pid": "42", "x-cafe-expected-home": "fixture-home" };

it("forwards the original guard pair to the loopback server only after the fixture commit", async () => {
  const seen: unknown[] = [];
  const receipt = '{ "ok": true, "pid": 42, "homeId": "fixture-home" }';
  const server = createServer((request, response) => {
    seen.push(request.method, request.url, request.headers["x-cafe-expected-pid"], request.headers["x-cafe-expected-home"]);
    response.writeHead(200, { "content-type": "application/json" }).end(receipt);
  });
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const before = async () => { seen.push("collection committed"); };
    await expect(guardedFixtureShutdown(base, expected, { "x-cafe-expected-pid": "42" }, before)).rejects.toThrow(/guard/);
    await expect(guardedFixtureShutdown(base, expected, { ...guard, "x-cafe-expected-pid": "43" }, before)).rejects.toThrow(/guard/);
    await expect(guardedFixtureShutdown(base, expected, { ...guard, "x-cafe-expected-home": "other" }, before)).rejects.toThrow(/guard/);
    await expect(guardedFixtureShutdown(base, expected, guard, async () => { throw Error("candidate drifted"); })).rejects.toThrow(/drifted/);
    let finish!: () => void;
    const blocked = new Promise<void>((resolve) => { finish = resolve; });
    let pending: Promise<unknown> | undefined;
    try {
      pending = guardedFixtureShutdown(base, expected, guard, () => blocked, { timeoutMs: 5 }).catch((error: Error) => error.name);
      expect(await Promise.race([pending, setTimeout(100, "still waiting")])).toBe("TimeoutError");
    } finally { finish(); await pending; }
    const caller = new AbortController();
    let resume!: () => void;
    const waiting = new Promise<void>((resolve) => { resume = resolve; });
    const cancelled = guardedFixtureShutdown(base, expected, guard, () => waiting, { caller: caller.signal });
    caller.abort(new Error("updater stopped waiting"));
    try { await expect(cancelled).rejects.toThrow("updater stopped waiting"); }
    finally { resume(); }
    expect(seen).toEqual([]);
    expect(await guardedFixtureShutdown(base, expected, guard, before)).toEqual({ status: 200, body: receipt });
    expect(seen).toEqual(["collection committed", "POST", "/api/shutdown", "42", "fixture-home"]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
