import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { startDaemon, useCleanup } from "./helpers.ts";

/** #420: a tail filter that can never match fails before the stream opens; a good one still streams. */
const cleanup = useCleanup();

it("refuses an unknown type, Thread or machine, and streams a valid filter", async () => {
  const d = await startDaemon("tail-filters", { mode: "root" });
  cleanup.push(d.stop);
  const order = await d.daemon.createOrder({ kind: "order", body: "hello" });
  const status = async (q: string) => {
    const res = await fetch(`http://${d.addr}/api/events?${q}`, { signal: AbortSignal.timeout(2000) });
    const body = res.headers.get("content-type")?.includes("json") ? await res.json() as { message?: string } : (res.body?.cancel(), {});
    return { status: res.status, message: (body as { message?: string }).message ?? "" };
  };
  expect(await status("type=nosuchtype")).toMatchObject({ status: 400, message: expect.stringContaining("unknown event type nosuchtype") });
  expect(await status("thread=nope")).toMatchObject({ status: 404, message: expect.stringContaining("no Thread nope") });
  expect(await status("host=nohost")).toMatchObject({ status: 400, message: expect.stringContaining("no machine 'nohost'") });
  for (const ok of ["type=order.created,order.replied", `thread=${order.threadId}`, "host=tail-filters"]) expect((await status(ok)).status, ok).toBe(200);
  // The CLI exits with the reason instead of waiting (asynchronously: this daemon runs in-process).
  const run = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "tail", "--type", "nosuchtype"], {
    env: { ...process.env, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 10_000,
  }).then(() => ({ code: 0, stderr: "" }), (e: { code?: number; stderr?: string }) => ({ code: e.code, stderr: String(e.stderr) }));
  expect(run.code).toBe(1);
  expect(run.stderr).toContain("unknown event type nosuchtype");
}, 30_000);
