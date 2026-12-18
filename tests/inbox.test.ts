import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { barista, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

/** #397 (spec 2026-12-19 inbox): the caller's questions first, then the Threads they started. */
const cleanup = useCleanup();

it("lists the questions this owner can answer and the Threads it started, past any recent-window", async () => {
  const d = await startDaemon("inbox", { mode: "root" });
  cleanup.push(d.stop);
  const dev = await barista(d.addr, identity("dev"));
  cleanup.push(() => dev.client.close());
  const mine = "b".repeat(64);
  const theirs = "c".repeat(64);
  const ask = (body: string, key: string) => d.daemon.createOrder({ kind: "order", body, to: "dev" }, undefined, key);
  const parent = await ask("pick a release date", mine);
  const other = await ask("someone else's work", theirs);
  await waitFor(() => [parent, other].every(({ threadId, orderId }) => d.daemon.closingEvent(threadId, orderId)?.event.type === "order.closed"));
  const question = await dev.client.ask({ body: "Friday or Monday?", escalate: true, parentThreadId: parent.threadId, parentOrderId: parent.orderId });
  await dev.client.ask({ body: "which branch?", escalate: true, parentThreadId: other.threadId, parentOrderId: other.orderId });
  // Bury both under 250 newer agent-started Threads: the old 200-row window never saw them.
  for (let i = 0; i < 250; i++) {
    d.daemon.store.putThread({
      threadId: `noise-${i}`, orderId: `noise-${i}-o`, kind: "order", from: { id: dev.rec.agentId, address: "dev#1@x", host: d.daemon.host },
      targets: [], status: "done", summary: "noise", createdAt: Date.now() + 1000 + i, file: `/sessions/noise-${i}.jsonl`, turns: 1, replies: [], declines: [],
    } as never);
  }

  const view = await d.daemon.inbox(mine);
  expect(view.questions.map((q) => [q.parent.threadId, q.question.threadId])).toEqual([[parent.threadId, question.threadId]]);
  expect(view.questions[0]!.question.clarification).toMatchObject({ question: "Friday or Monday?", state: "awaiting" });
  expect(view.threads.map((t) => t.threadId)).toEqual([parent.threadId]);
  expect((await d.daemon.inbox(theirs)).threads.map((t) => t.threadId)).toEqual([other.threadId]);

  // Over HTTP: the credential is required, and the view is the same.
  const get = (key?: string) => fetch(`http://${d.addr}/api/inbox`, { headers: key ? { "x-cafe-order-owner": key } : {} });
  expect((await get()).status).toBe(401);
  expect(await (await get(mine)).json()).toMatchObject({ questions: [{ question: { threadId: question.threadId } }], threads: [{ threadId: parent.threadId }], hasMore: false });

  // The CLI reads its own owner key from its Home.
  const home = tempDir(cleanup, "cafe-inbox-cli-");
  writeFileSync(join(home, "order-owner.key"), mine, { mode: 0o600 });
  const cli = (...args: string[]) => promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), ...args], {
    env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  });
  const text = (await cli("inbox")).stdout;
  expect(text).toContain("needs your answer (1)");
  expect(text).toContain("Friday or Monday?");
  expect(text).toContain(`cafe answer ${parent.threadId} ${question.threadId} '<answer>'`);
  expect(text).toContain("your conversations");
  expect(text).not.toContain("someone else's work");
  expect(JSON.parse((await cli("--json", "inbox")).stdout)).toMatchObject({ threads: [{ threadId: parent.threadId }] });
  expect(JSON.parse((await cli("--json", "inbox", "--as", "nobody")).stdout)).toMatchObject({ questions: [], threads: [], hasMore: false });
  // --as narrows by the customer name on the daemon (so pages and counts stay true), never widens.
  const ops = await d.daemon.createOrder({ kind: "order", body: "ops work", to: "dev", as: "ops" }, undefined, mine);
  expect((await d.daemon.inbox(mine, { asName: "ops" })).threads.map((t) => t.threadId)).toEqual([ops.threadId]);
  expect((await d.daemon.inbox(mine, { asName: "ops" })).questions).toEqual([]);
  expect((await d.daemon.inbox(mine)).threads.map((t) => t.threadId)).toEqual([ops.threadId, parent.threadId]);
  expect((await get(mine).then(() => fetch(`http://${d.addr}/api/inbox?as=${encodeURIComponent("bad name!")}`, { headers: { "x-cafe-order-owner": mine } }))).status).toBe(400);

  // Answered: the question leaves the inbox (the Thread stays).
  await d.daemon.answerClarification(parent.threadId, question.threadId, { clarificationOrderId: question.orderId, text: "Friday" }, mine);
  const after = await d.daemon.inbox(mine);
  expect(after.questions).toEqual([]);
  expect(after.threads.map((t) => t.threadId)).toEqual([ops.threadId, parent.threadId]);
});
