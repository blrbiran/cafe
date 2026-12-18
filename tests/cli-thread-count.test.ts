import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { startDaemon, useCleanup } from "./helpers.ts";

/** #416: status reports how many Threads the daemon holds, not the snapshot's 200-row window. */
const cleanup = useCleanup();

it("reports the database total past the snapshot window", async () => {
  const d = await startDaemon("thread-count", { mode: "root" });
  cleanup.push(d.stop);
  for (let i = 0; i < 205; i++) {
    d.daemon.store.putThread({
      threadId: `t-${i}`, orderId: `o-${i}`, kind: "order", from: { id: "cli:x", address: "cli@thread-count", host: "thread-count" },
      targets: [], status: "done", summary: `t ${i}`, createdAt: 1000 + i, file: `/sessions/t-${i}.jsonl`, turns: 1, replies: [], declines: [],
    } as never);
  }
  const cafe = (...args: string[]) => promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), ...args], {
    env: { ...process.env, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  });
  const json = JSON.parse((await cafe("--json", "status")).stdout) as { threads: number; threadsTotal: number };
  expect(json).toMatchObject({ threads: 200, threadsTotal: 205 });
  expect((await cafe("status")).stdout).toContain("traffic: 205 thread(s)");
}, 30_000);
