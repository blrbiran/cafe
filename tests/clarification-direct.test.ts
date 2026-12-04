import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { barista, FAST, identity, startDaemon, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";
import { CafeClient } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

type Created = { threadId: string; orderId: string; decision: { needsHuman?: boolean } };

it.each(["direct", "retry", "stale", "revived"] as const)("handles a synchronized clarification with Root offline (%s)", async (mode) => {
  const temp = mkdtempSync(join(tmpdir(), "cafe-clarification-direct-"));
  cleanup.push(() => rmSync(temp, { recursive: true, force: true }));
  const home = (name: string) => {
    const dir = join(temp, name);
    mkdirSync(dir);
    return dir;
  };
  const root = await startDaemon("clar-hub", { mode: "root", home: home("root"), config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const timing = { ...FAST, ackTimeoutMs: 1000, unicastDeadlineMs: 15_000, linkConnectTimeoutMs: 2000 };
  const owner = await startEnrolledChild(root, "clar-owner", { home: home("owner"), timing });
  cleanup.push(owner.stop);
  const remote = await startEnrolledChild(root, "clar-worker", { home: home("worker"), timing });
  cleanup.push(remote.stop);
  const received: string[] = [];
  const resumeFile = join(temp, "worker-resume.json");
  const workerClient = new CafeClient({ daemon: remote.addr, resumeStore: managedAgentResumeStore(resumeFile) });
  workerClient.onOrder(async (h) => {
    if (h.order.clarificationRecipient) received.push(h.order.orderId);
    await h.ack();
    await h.reply(h.order.clarificationRecipient ? "used the answer" : "need the syntax decision");
  });
  const workerRecord = await workerClient.connect(identity("tester"));
  const worker = { client: workerClient, rec: workerRecord! };
  cleanup.push(() => worker.client.close());
  await waitFor(() => owner.daemon.rootOnline && remote.daemon.rootOnline && !!owner.daemon.registry.get(worker.rec.agentId));
  await waitFor(() => /^wss:/.test(owner.daemon.store.getKv<Record<string, string>>("peerUrls")?.["clar-worker"] ?? ""));

  const ownerKey = "a".repeat(64);
  const post = (path: string, data: unknown, key = ownerKey) => fetch(`http://${owner.addr}${path}`, {
    method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": key }, body: JSON.stringify(data),
  });
  const request = await post("/api/orders", { body: "check parsing", to: "tester" });
  expect(request.status, await request.clone().text()).toBe(200);
  const parent = await request.json() as Created;
  await waitFor(() => owner.daemon.closingEvent(parent.threadId, parent.orderId)?.event.type === "order.closed");
  const clarification = await worker.client.ask({ body: "include old syntax?", escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId });
  expect(clarification.decision.needsHuman).toBe(true);
  // The owner might not inherit its Host's agent-initiated child events until its next read. Use
  // the same existing Root catch-up that the answer endpoint uses while Root is reachable.
  await waitFor(async () => {
    await owner.daemon.catchUpClarification(parent.threadId, clarification.threadId);
    return owner.daemon.closingEvent(clarification.threadId, clarification.orderId)?.event.type === "order.closed";
  }, 5000);

  await root.stop();
  await waitFor(() => !owner.daemon.rootOnline && !remote.daemon.rootOnline);
  if (mode === "stale" || mode === "revived") await remote.stop();
  const path = `/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`;
  const input = { clarificationOrderId: clarification.orderId, text: "include it" };
  const denied = await post(path, input, "b".repeat(64));
  expect(await denied.json()).toMatchObject({ error: "not_owner" });

  let failedAssignment = false;
  const append = owner.daemon.store.appendEvent.bind(owner.daemon.store);
  if (mode === "retry") {
    const fault = vi.spyOn(owner.daemon.store, "appendEvent").mockImplementation((file, event) => {
      if (!failedAssignment && event.threadId === clarification.threadId && event.event.type === "order.assigned") {
        failedAssignment = true;
        throw new Error("fixture blocked first answer assignment");
      }
      return append(file, event);
    });
    cleanup.push(() => fault.mockRestore());
  }
  const response = await post(path, input);
  if (mode === "retry") {
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: "fixture blocked first answer assignment" });
  } else expect(response.status, await response.clone().text()).toBe(200);
  const retry = await post(path, input);
  expect(retry.status, await retry.clone().text()).toBe(200);
  const answer = await retry.json() as Created;
  if (mode === "retry") expect(failedAssignment).toBe(true);
  if (mode === "stale" || mode === "revived") {
    await waitFor(() => owner.daemon.closingEvent(answer.threadId, answer.orderId)?.event.type === "order.closed", 5000);
    const events = owner.daemon.thread(answer.threadId)!.events.filter((e) => e.orderId === answer.orderId);
    expect(events.map(({ event }) => event)).toEqual(expect.arrayContaining([expect.objectContaining({ type: "order.failed", reason: "root_unreachable" }), { type: "order.closed", status: "failed" }]));
    expect(events.some(({ event }) => event.type === "order.acked" || event.type === "order.replied")).toBe(false);
    expect(received).toEqual([]);
    if (mode === "revived") {
      const revived = await startDaemon("clar-worker", { home: join(temp, "worker"), config: { port: remote.server.port, root: root.addr, security: remote.daemon.config.security }, timing });
      cleanup.push(revived.stop);
      const recoveredClient = new CafeClient({ daemon: revived.addr, resumeStore: managedAgentResumeStore(resumeFile) });
      recoveredClient.onOrder(async (h) => {
        if (h.order.clarificationRecipient) received.push(h.order.orderId);
        await h.ack();
        await h.reply(h.order.clarificationRecipient ? "used the answer" : "need the syntax decision");
      });
      const recoveredRecord = await recoveredClient.connect(identity("tester"));
      const recoveredWorker = { client: recoveredClient, rec: recoveredRecord! };
      cleanup.push(() => recoveredWorker.client.close());
      expect(recoveredWorker.rec.agentId).toBe(worker.rec.agentId);
      const repeated = await post(path, input);
      expect(repeated.status, await repeated.clone().text()).toBe(200);
      expect(await repeated.json()).toMatchObject({ orderId: answer.orderId });
      expect(owner.daemon.thread(answer.threadId)?.meta.status).toBe("delivering");
    }
  } else {
    await waitFor(() => owner.daemon.closingEvent(answer.threadId, answer.orderId)?.event.type === "order.closed", 8000);
    expect(received).toEqual([answer.orderId]);
    const events = owner.daemon.thread(answer.threadId)!.events.filter((e) => e.orderId === answer.orderId).map(({ event }) => event);
    expect(events.find((event) => event.type === "order.closed"), JSON.stringify(events)).toMatchObject({ status: "done" });
    await expect(owner.daemon.orderResult(answer.threadId, answer.orderId)).resolves.toMatchObject({ status: "done", replies: [{ text: "used the answer" }] });
  }
}, 30_000);
