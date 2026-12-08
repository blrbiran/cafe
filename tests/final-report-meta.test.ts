import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { teamResumeStore } from "../packages/pi-extension/src/cafe.ts";
import { customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

// #292: the front door's real conclusion is its result report (`order.reported`), but the list and
// `--json` meta only carried `replies` — the last interim progress. The report has its own field.
it("carries the result report in the Thread meta, apart from interim replies (#292)", async () => {
  const cafeHome = mkdtempSync(join(tmpdir(), "cafe-292-"));
  const saved = process.env.CAFE_HOME;
  process.env.CAFE_HOME = cafeHome;
  cleanup.push(() => { process.env.CAFE_HOME = saved; rmSync(cafeHome, { recursive: true, force: true }); });
  const d = await startDaemon("r292", { mode: "root" });
  cleanup.push(d.stop);
  d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "orch", duty: "orchestrator", channels: ["lab"] }] }));
  const me = identity("orch", { team: "lab", teamChannel: "lab", member: "orch", duty: "orchestrator", channels: ["lab"], mode: "headless" });
  const orch = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
  cleanup.push(() => orch.close());
  orch.onOrder((h) => void h.ack().then(() => { h.markDispatched?.(); return h.reply("dev's fix order is running", true); }).catch(() => {}));
  await orch.connect(me);
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  const order = await c.ask({ body: "fix the parser", channel: "lab" });
  await untilClosed(c, order.threadId, order.orderId);
  const long = `R done. ${"details ".repeat(150)}`;
  await orch.report({ threadId: order.threadId, orderId: order.orderId, text: long });
  type Meta = { orderId: string; replies: Array<{ text: string }>; finalReport?: { orderId: string; text: string; truncated?: boolean; length?: number } };
  const detail = async () => (await (await fetch(`http://${d.addr}/api/threads/${order.threadId}`)).json()) as { meta: Meta };
  await waitFor(async () => !!(await detail()).meta.finalReport, 5000);
  const full = (await detail()).meta;
  expect(full.finalReport).toMatchObject({ orderId: order.orderId, text: long });
  expect(full.replies.map((r) => r.text)).toEqual(["dev's fix order is running"]);
  // The list reads the stored row, which is flushed shortly after the event (activity writes batch).
  const listed = async () => ((await (await fetch(`http://${d.addr}/api/threads?limit=8&channel=lab`)).json()) as Meta[]).find((t) => t.orderId === order.orderId);
  await waitFor(async () => !!(await listed())?.finalReport, 5000);
  const row = (await listed())!;
  expect(row.finalReport).toMatchObject({ orderId: order.orderId, truncated: true, length: long.length });
  expect(row.finalReport!.text.startsWith("R done.")).toBe(true);
  expect(row.finalReport!.text.length).toBeLessThanOrEqual(600);
  // #319 v9 B1: a `full=1` channel page is the "whole conclusion" view. The task projection used to
  // re-run the list clip on it, so the report came back cut to 600 chars with no way to get the rest.
  const page = (await (await fetch(`http://${d.addr}/api/channels/lab/threads?full=1`)).json()) as { threads: Meta[] };
  const fullRow = page.threads.find((t) => t.orderId === order.orderId)!;
  expect(fullRow.finalReport).toMatchObject({ orderId: order.orderId, text: long });
  expect(fullRow.finalReport!.truncated).toBeUndefined();
  // The same Thread is the same list view in the snapshot and in /api/threads (one projection).
  const snap = (await (await fetch(`http://${d.addr}/api/snapshot`)).json()) as { threads: Array<Meta & { threadId: string }> };
  const listedAgain = ((await (await fetch(`http://${d.addr}/api/threads?limit=8`)).json()) as Array<Meta & { threadId: string }>).find((t) => t.orderId === order.orderId);
  expect(snap.threads.find((t) => t.orderId === order.orderId)).toEqual(listedAgain);
});

// r55 (#292): after a follow-up Order the stored report belongs to the previous turn. The list must not
// offer it as the conclusion of the current one (CLI and Web already compared orderIds; scripts did not).
it("drops a previous turn's result report from the list once a follow-up Order starts (r55, #292)", async () => {
  const cafeHome = mkdtempSync(join(tmpdir(), "cafe-292b-"));
  const saved = process.env.CAFE_HOME;
  process.env.CAFE_HOME = cafeHome;
  cleanup.push(() => { process.env.CAFE_HOME = saved; rmSync(cafeHome, { recursive: true, force: true }); });
  const d = await startDaemon("r292b", { mode: "root" });
  cleanup.push(d.stop);
  d.daemon.publishRoster(d.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "orch", duty: "orchestrator", channels: ["lab"] }] }));
  const me = identity("orch", { team: "lab", teamChannel: "lab", member: "orch", duty: "orchestrator", channels: ["lab"], mode: "headless" });
  const orch = new CafeClient({ daemon: d.addr, resumeStore: teamResumeStore(me) });
  cleanup.push(() => orch.close());
  let second = false;
  orch.onOrder((h) => void h.ack().then(() => { h.markDispatched?.(); return second ? undefined : h.reply("working on it", true); }).catch(() => {}));
  await orch.connect(me);
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  const order = await c.ask({ body: "fix the parser", channel: "lab" });
  await untilClosed(c, order.threadId, order.orderId);
  await orch.report({ threadId: order.threadId, orderId: order.orderId, text: "first turn: parser fixed" });
  type Meta = { orderId: string; threadId: string; finalReport?: { orderId: string } };
  const listed = async () => ((await (await fetch(`http://${d.addr}/api/threads?limit=8&channel=lab`)).json()) as Meta[]).find((t) => t.threadId === order.threadId);
  await waitFor(async () => !!(await listed())?.finalReport, 5000);
  second = true;
  const follow = await c.ask({ body: "now the lexer", threadId: order.threadId });
  await waitFor(async () => (await listed())?.orderId === follow.orderId, 5000);
  const row = (await listed())!;
  expect(row.finalReport).toBeUndefined();
  const page = (await (await fetch(`http://${d.addr}/api/channels/lab/threads?full=1`)).json()) as { threads: Meta[] };
  const full = page.threads.find((t) => t.threadId === order.threadId);
  expect(full).toBeDefined();
  expect(full!.finalReport).toBeUndefined();
});
