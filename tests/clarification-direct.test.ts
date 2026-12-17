import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { FAST, identity, startDaemon, waitFor, tempDir } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";
import { eventAssignments } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import type { Peer } from "@cafe/protocol/peer";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, "clarification fixture cleanup failed");
});

type Created = { threadId: string; orderId: string; decision: { needsHuman?: boolean } };

const missedModes = ["missed-publication", "missed-publication-close", "missed-publication-close-first", "missed-publication-thread-conflict", "missed-publication-notice", "missed-publication-insert", "missed-publication-commit"] as const;
it.each(["direct", "retry", "stale", "revived", "deleted", "drained", "drained-retry", "cancel", ...missedModes] as const)("handles a synchronized clarification on several Hosts (%s)", async (mode) => {
  const temp = tempDir(cleanup, "cafe-clarification-direct-");
  const home = (name: string) => {
    const dir = join(temp, name);
    mkdirSync(dir);
    return dir;
  };
  const root = await startDaemon("clar-hub", { mode: "root", home: home("root"), config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const timing = { ...FAST, unicastDeadlineMs: 15_000, linkConnectTimeoutMs: 2000 };
  const owner = await startEnrolledChild(root, "clar-owner", { home: home("owner"), timing });
  cleanup.push(owner.stop);
  const remote = await startEnrolledChild(root, "clar-worker", { home: home("worker"), timing });
  cleanup.push(remote.stop);
  const received: string[] = [];
  const resumeFile = join(temp, "worker-resume.json");
  const registerWorker = (client: CafeClient) => {
    const replies: Promise<void>[] = [];
    client.onOrder((h) => {
      if (h.order.clarificationRecipient) received.push(h.order.orderId);
      const reply = (async () => {
        // Reopened work must stay open while its predecessor's timer is fired.
        if (mode === "revived" && h.order.clarificationRecipient) return;
        await h.ack();
        if (mode === "cancel" && h.order.clarificationRecipient) return;
        await h.reply(h.order.clarificationRecipient ? "used the answer" : "need the syntax decision");
      })();
      // The owner can observe close before the replying client gets its RPC response.
      // Observe errors now; await the original promise before closing the client.
      void reply.catch(() => {});
      replies.push(reply);
    });
    const drain = () => Promise.all(replies);
    cleanup.push(async () => {
      try { await drain(); } finally { client.close(); }
    });
    return drain;
  };
  const workerClient = new CafeClient({ daemon: remote.addr, resumeStore: managedAgentResumeStore(resumeFile) });
  const drainWorker = registerWorker(workerClient);
  const workerRecord = await workerClient.connect(identity("tester"));
  const worker = { client: workerClient, rec: workerRecord! };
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
  const publish = (body: string) => worker.client.ask({
    body, escalate: true, parentOrderId: parent.orderId, parentThreadId: parent.threadId,
    ...(mode === "missed-publication-notice" ? { kind: "notice" as const } : {}),
  });
  if (missedModes.some((missed) => missed === mode)) {
    const { threadHosts } = root.daemon.store;
    const original = threadHosts.parentHostOf;
    let missed: Awaited<ReturnType<typeof publish>>;
    let publicationId: string;
    let closeId: string;
    const committed = (home: string, question: Created, eventId: string) => {
      const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
      try {
        return db.prepare("SELECT type FROM events WHERE event_id = ? AND thread_id = ? AND order_id = ?")
          .get(eventId, question.threadId, question.orderId)?.type;
      } finally {
        db.close();
      }
    };
    const close = (daemon: typeof root.daemon, q: Pick<Created, "threadId" | "orderId">) => {
      const row = daemon.store.threads.get(q.threadId);
      return row && daemon.store.readOrderClose(row.file, q.orderId);
    };
    const sourceIds = (daemon: typeof root.daemon, q: Created) => {
      const row = daemon.store.threads.get(q.threadId)!;
      return {
        publicationId: daemon.store.orderFacts.clarificationQuestion(row.file, q.orderId)!.eventId!,
        closeId: close(daemon, q)!.eventId!,
      };
    };
    threadHosts.parentHostOf = undefined;
    try {
      missed = await publish("include an example?");
      expect(missed.decision.needsHuman).toBe(true);
      await waitFor(() => close(root.daemon, missed)?.event.type === "order.closed");
      ({ publicationId, closeId } = sourceIds(remote.daemon, missed));
      for (const home of [remote.home, root.home]) {
        expect(committed(home, missed, publicationId)).toBe("order.created");
        expect(committed(home, missed, closeId)).toBe("order.closed");
      }
      const relevant = threadHosts.hostsOf(missed.threadId);
      expect(relevant.has(owner.daemon.hostId)).toBe(false);
      expect(relevant.has(owner.daemon.host)).toBe(false);
    } finally {
      threadHosts.parentHostOf = original;
    }
    const delivered = await publish("include a fixture?");
    await waitFor(() => close(owner.daemon, delivered)?.event.type === "order.closed");
    const deliveredSource = sourceIds(remote.daemon, delivered);
    expect(committed(owner.home, delivered, deliveredSource.publicationId)).toBe("order.created");
    expect(committed(owner.home, delivered, deliveredSource.closeId)).toBe("order.closed");
    const expectAbsent = () => {
      expect(owner.daemon.store.threads.get(missed.threadId)).toBeUndefined();
      expect(committed(owner.home, missed, publicationId)).toBeUndefined();
      expect(committed(owner.home, missed, closeId)).toBeUndefined();
    };
    expectAbsent();
    const browse = await fetch(`http://${owner.addr}/api/threads/${missed.threadId}`);
    expect(browse.status).toBe(200);
    expect((await browse.json()).meta).toMatchObject({ threadId: missed.threadId, orderId: missed.orderId });
    expectAbsent();

    // Model older Root responses at the RPC boundary without changing the destination Store.
    // A partial response must not create a Thread that can appear as a question nobody can answer.
    const file = root.daemon.store.threads.get(missed.threadId)!.file;
    const publication = root.daemon.store.findEventById(file, publicationId)!;
    const terminal = root.daemon.store.findEventById(file, closeId)!;
    const uplink = (owner.daemon as unknown as { uplink: Peer }).uplink;
    const request = vi.spyOn(uplink, "request");
    try {
      for (const events of [
        [publication],
        [publication, { ...terminal, orderId: parent.orderId }],
        [publication, { ...terminal, eventId: owner.daemon.closingEvent(parent.threadId, parent.orderId)!.eventId }],
        [{ ...publication, eventHostId: undefined }, { ...terminal, eventHostId: undefined }],
        [{ ...publication, eventHostId: root.daemon.hostId, originHost: undefined }, { ...terminal, eventHostId: root.daemon.hostId, originHost: undefined }],
        [{ ...publication, originHost: root.daemon.hostId }, terminal],
      ]) {
        request.mockResolvedValueOnce({ events });
        await owner.daemon.catchUpClarification(parent.threadId, missed.threadId);
        expectAbsent();
      }
      request.mockResolvedValueOnce({ events: [publication, terminal] });
      await owner.daemon.catchUpClarification(parent.threadId, missed.threadId, parent.orderId);
      expectAbsent();
    } finally { request.mockRestore(); }

    if (mode === "missed-publication-commit" || mode === "missed-publication-insert") {
      // The close alone arms the fault, either while inserting or at the outer COMMIT.
      const db = new DatabaseSync(join(owner.home, "cafe.db"));
      cleanup.push(() => db.close());
      db.exec(`CREATE TABLE question_commit_guard(id INTEGER PRIMARY KEY);
        CREATE TABLE question_commit_check(id INTEGER REFERENCES question_commit_guard(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TRIGGER fail_question_commit AFTER INSERT ON events
          WHEN new.type = 'order.closed' AND new.event_id = '${closeId}'
          BEGIN ${mode === "missed-publication-commit" ? "INSERT INTO question_commit_check VALUES (1)" : "SELECT RAISE(ABORT, 'fixture close insert refused')"}; END;`);
      owner.daemon.store.debugPragma("foreign_keys = ON");
      const groupFailed = vi.spyOn(owner.daemon.store, "onGroupFailed").mockImplementation(() => {});
      const readState = () => db.prepare("SELECT status FROM threads WHERE thread_id = ?").get(missed.threadId)?.status;
      const visible: Array<{ creation: unknown; close: unknown; phase: unknown }> = [];
      owner.daemon.on("thread", (env) => {
        if (env.threadId !== missed.threadId) return;
        visible.push({ creation: committed(owner.home, missed, publicationId), close: committed(owner.home, missed, closeId), phase: readState() });
      });
      try {
        await expect(owner.daemon.catchUpClarification(parent.threadId, missed.threadId, missed.orderId))
          .rejects.toThrow(mode === "missed-publication-commit" ? /FOREIGN KEY constraint failed/ : /fixture close insert refused/);
      } finally { groupFailed.mockRestore(); }
      expect(committed(owner.home, missed, publicationId)).toBeUndefined();
      expect(committed(owner.home, missed, closeId)).toBeUndefined();
      expect(readState()).toBeUndefined();
      expect(owner.daemon.metaOf(missed.threadId)).toBeUndefined();
      expect(visible).toEqual([]);
      db.exec("DROP TRIGGER fail_question_commit");
      owner.daemon.on("thread", (env) => {
        if (env.threadId === missed.threadId && env.event.type === "order.created") throw null;
      });
      await owner.daemon.catchUpClarification(parent.threadId, missed.threadId, missed.orderId);
      expect(visible).toEqual(Array.from({ length: 2 }, () => ({ creation: "order.created", close: "order.closed", phase: "done" })));
      return;
    }
    if (mode === "missed-publication-close-first") {
      const localFile = owner.daemon.store.threadFile(missed.threadId, publication.at);
      owner.daemon.store.appendEvent(localFile, terminal);
      await waitFor(() => committed(owner.home, missed, closeId) === "order.closed");
      await owner.daemon.catchUpClarification(parent.threadId, missed.threadId, missed.orderId);
      expect(owner.daemon.store.threads.get(missed.threadId)).toBeUndefined();
      expect(committed(owner.home, missed, publicationId)).toBeUndefined();
      expect(committed(owner.home, missed, closeId)).toBe("order.closed");
      return;
    }
    if (mode === "missed-publication-thread-conflict") {
      if (publication.event.type !== "order.created") throw new Error("expected a question creation");
      const otherOrder = "unrelated-order";
      const { parentThreadId: _parentThread, parentOrderId: _parentOrder, needsHuman: _human, ...unlinked } = publication.event.order;
      const other = { ...publication, orderId: otherOrder, originSeq: undefined, eventId: "other-creation", event: {
        ...publication.event, order: { ...unlinked, orderId: otherOrder },
      } };
      expect(owner.daemon.recordEvent(other, { from: uplink, skipTrack: true }).kind).toBe("stored");
      await waitFor(() => committed(owner.home, { ...missed, orderId: otherOrder }, other.eventId) === "order.created");
      await owner.daemon.catchUpClarification(parent.threadId, missed.threadId, missed.orderId);
      expect(committed(owner.home, missed, publicationId)).toBeUndefined();
      expect(owner.daemon.store.threads.get(missed.threadId)).toMatchObject({ orderId: otherOrder, turns: 1 });
      return;
    }
    if (mode === "missed-publication-close") {
      // A second event from a restored publisher may reuse a replication position. The Store
      // deliberately keeps its payload while clearing the colliding originSeq on this Home.
      const localFile = owner.daemon.store.threadFile(missed.threadId, publication.at);
      owner.daemon.store.appendEvent(localFile, { ...terminal, eventId: "held-reused-origin", orderId: "previous-order", originSeq: publication.originSeq });
      const extra = { ...publication, fixtureExtension: { version: 2 } };
      expect(owner.daemon.recordEvent(structuredClone(extra), { from: uplink, skipTrack: true }).kind).toBe("stored");
      await waitFor(() => committed(owner.home, missed, publicationId) === "order.created");
      expect(publication.originSeq).toBeDefined();
      expect(owner.daemon.store.findEventById(localFile, publicationId)?.originSeq).toBeUndefined();
      expect(committed(owner.home, missed, closeId)).toBeUndefined();
      const oldRoot = vi.spyOn(uplink, "request").mockResolvedValueOnce({ events: [extra, terminal] });
      try {
        await owner.daemon.catchUpClarification(parent.threadId, missed.threadId, missed.orderId);
        expect(committed(owner.home, missed, closeId)).toBe("order.closed");
      } finally { oldRoot.mockRestore(); }
    }
    await owner.daemon.catchUpClarification(parent.threadId, missed.threadId, missed.orderId);
    expect(committed(owner.home, missed, publicationId)).toBe("order.created");
    expect(committed(owner.home, missed, closeId)).toBe("order.closed");
    expect(owner.daemon.store.threads.get(missed.threadId)).toMatchObject({ orderId: missed.orderId, turns: 1 });
    if (mode === "missed-publication") {
      const ref = { threadId: missed.threadId, orderId: missed.orderId, parentThreadId: parent.threadId, clarificationOnly: true };
      await expect(uplink.request("thread/linked-detail", ref)).resolves.toMatchObject({ events: [publication, terminal] });
      root.daemon.store.appendEvent(file, { ...terminal, eventId: "fixture-second-publication-close", originSeq: undefined });
      await expect(uplink.request("thread/linked-detail", ref)).resolves.toBeNull();
    }
    return;
  }
  const clarification = await publish("include old syntax?");
  expect(clarification.decision.needsHuman).toBe(true);
  // The owner might not inherit its Host's agent-initiated child events until its next read. Use
  // the same existing Root catch-up that the answer endpoint uses while Root is reachable.
  await waitFor(async () => {
    await owner.daemon.catchUpClarification(parent.threadId, clarification.threadId);
    return owner.daemon.closingEvent(clarification.threadId, clarification.orderId)?.event.type === "order.closed";
  }, 5000);

  await drainWorker();
  if (mode === "deleted") {
    const question = (await root.daemon.childView(parent.threadId, 10)).children.find((child) => child.threadId === clarification.threadId);
    expect(question?.clarification?.state).toBe("awaiting");
    const before = owner.daemon.store.threads.get(parent.threadId)!;
    const removed = await fetch(`http://${owner.addr}/api/threads/${parent.threadId}`, { method: "DELETE" });
    expect(removed.status, await removed.clone().text()).toBe(400);
    expect(await removed.json()).toMatchObject({ error: "thread_has_dependents", message: expect.stringContaining(clarification.threadId) });
    expect(owner.daemon.store.threads.get(parent.threadId)?.orderId).toBe(parent.orderId);
    // A newer Order can rebuild the Thread while the exact older deletion remains local.
    owner.daemon.store.deleteThreads([before], "manual");
    owner.daemon.store.putThread({ ...before, orderId: "newer-parent-order", turns: before.turns + 1 });
    const merged = (await owner.daemon.childView(parent.threadId, 10)).children.find((child) => child.threadId === clarification.threadId);
    expect(merged?.clarification).toMatchObject({ state: "expired", expiredReason: "parent_deleted" });
    const answerPath = `/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`;
    const attempted = { clarificationOrderId: clarification.orderId, text: "include it" };
    expect(await (await post(answerPath, attempted, "b".repeat(64))).json()).toMatchObject({ error: "not_owner" });
    expect(await (await post(answerPath, attempted)).json()).toMatchObject({ error: "clarification_expired" });
    expect(owner.daemon.store.threads.get(clarification.threadId)).toMatchObject({ orderId: clarification.orderId, turns: 1 });
    expect(received).toEqual([]);
    return;
  }
  await root.stop();
  await waitFor(() => !owner.daemon.rootOnline && !remote.daemon.rootOnline);
  const revive = mode === "revived" || mode === "drained-retry";
  const staleWorker = mode === "stale" || revive;
  if (staleWorker) await remote.stop();
  const path = `/api/threads/${parent.threadId}/clarifications/${clarification.threadId}/answer`;
  const input = { clarificationOrderId: clarification.orderId, text: "include it" };
  const denied = await post(path, input, "b".repeat(64));
  expect(await denied.json()).toMatchObject({ error: "not_owner" });
  if (mode === "drained") {
    await owner.daemon.drain(0);
    expect(await (await post(path, input)).json()).toMatchObject({ error: "daemon_draining" });
    expect(owner.daemon.thread(clarification.threadId)?.meta).toMatchObject({ orderId: clarification.orderId, turns: 1 });
    expect(received).toEqual([]);
    return;
  }

  let failedAssignment = false;
  const append = owner.daemon.store.appendEvent.bind(owner.daemon.store);
  if (mode === "retry") {
    const fault = vi.spyOn(owner.daemon.store, "appendEvent").mockImplementation((file, event) => {
      if (!failedAssignment && event.threadId === clarification.threadId && eventAssignments(event.event).length > 0) {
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
  const retry = mode === "drained-retry" ? response : await post(path, input);
  expect(retry.status, await retry.clone().text()).toBe(200);
  const answer = await retry.json() as Created;
  if (mode === "retry") expect(failedAssignment).toBe(true);
  if (mode === "cancel") {
    const pathFor = (threadId: string, orderId: string) => `/api/threads/${threadId}/orders/${orderId}/cancel`;
    const cancelPath = pathFor(answer.threadId, answer.orderId);
    await waitFor(() => {
      const mirror = remote.daemon.store.threads.get(answer.threadId);
      return mirror?.orderId === answer.orderId && mirror.status === "working";
    });
    const redirect = await fetch(`http://${remote.addr}${cancelPath}`, { method: "POST" });
    const hint = await redirect.json();
    expect(hint).toMatchObject({ error: "owned_elsewhere", message: expect.stringContaining(`cafe cancel ${answer.threadId} --order ${answer.orderId} --operator`) });
    expect(hint.message).toContain(`Host ${owner.daemon.host}`);
    expect(await (await fetch(`http://${remote.addr}${pathFor(answer.threadId, clarification.orderId)}`, { method: "POST" })).json()).toMatchObject({ error: "stale_order" });
    expect(await (await post(pathFor(parent.threadId, answer.orderId), {})).json()).toMatchObject({ error: "order_not_in_thread" });
    expect(await (await post(cancelPath, {})).json()).toMatchObject({ error: "not_order_owner" });
    const cancelled = await fetch(`http://${owner.addr}${cancelPath}`, {
      method: "POST", headers: { "x-cafe-operator-key": readFileSync(join(owner.home, "operator.key"), "utf8") },
    });
    expect(cancelled.status, await cancelled.clone().text()).toBe(200);
    await waitFor(() => {
      const file = owner.daemon.store.threads.get(answer.threadId)!.file;
      return owner.daemon.store.readOrderClose(file, answer.orderId)?.event.type === "order.closed";
    });
    const file = owner.daemon.store.threads.get(answer.threadId)!.file;
    const events = owner.daemon.store.readOrderEvents(file, answer.orderId).map(({ event }) => event);
    expect(events).toContainEqual({ type: "order.cancelled", by: "operator" });
    expect(events).toContainEqual({ type: "order.closed", status: "cancelled" });
    return;
  }
  if (staleWorker) {
    await waitFor(() => owner.daemon.closingEvent(answer.threadId, answer.orderId)?.event.type === "order.closed", 5000);
    const events = owner.daemon.thread(answer.threadId)!.events.filter((e) => e.orderId === answer.orderId);
    expect(events.map(({ event }) => event)).toEqual(expect.arrayContaining([expect.objectContaining({ type: "order.failed", reason: "root_unreachable" }), { type: "order.closed", status: "failed" }]));
    expect(events.some(({ event }) => event.type === "order.acked" || event.type === "order.replied")).toBe(false);
    expect(received).toEqual([]);
    if (revive) {
      const revived = await startDaemon("clar-worker", { home: join(temp, "worker"), config: { port: remote.server.port, root: root.addr, security: remote.daemon.config.security }, timing });
      cleanup.push(revived.stop);
      const recoveredClient = new CafeClient({ daemon: revived.addr, resumeStore: managedAgentResumeStore(resumeFile) });
      registerWorker(recoveredClient);
      const recoveredRecord = await recoveredClient.connect(identity("tester"));
      const recoveredWorker = { client: recoveredClient, rec: recoveredRecord! };
      expect(recoveredWorker.rec.agentId).toBe(worker.rec.agentId);
      if (mode === "drained-retry") {
        await owner.daemon.drain(0);
        expect(await (await post(path, input)).json()).toMatchObject({ error: "daemon_draining" });
        expect(owner.daemon.thread(answer.threadId)?.meta.status).toBe("failed");
        expect(received).toEqual([]);
        return;
      }
      // Fire only the expired tracker's cleanup, without making the transport clocks fake.
      const schedule = globalThis.setTimeout;
      const evictions: Array<() => void> = [];
      const timers = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
        if (delay === 60_000) {
          evictions.push(() => callback(...args));
          const inert = schedule(() => {}, delay);
          clearTimeout(inert);
          return inert;
        }
        return schedule(callback, delay, ...args);
      });
      try {
        const repeated = await post(path, input);
        expect(repeated.status, await repeated.clone().text()).toBe(200);
        expect(await repeated.json()).toMatchObject({ orderId: answer.orderId });
      } finally {
        timers.mockRestore();
      }
      expect(owner.daemon.thread(answer.threadId)?.meta.status).toBe("delivering");
      expect(evictions).toHaveLength(1);
      evictions[0]!();
      expect(owner.daemon.closingEvent(answer.threadId, answer.orderId)).toBeUndefined();
      const operatorKey = readFileSync(join(owner.home, "operator.key"), "utf8");
      await expect(owner.daemon.cancel(answer.threadId, answer.orderId, { loopback: true, operatorKey })).rejects.toMatchObject({ code: "cancellation_unverified" });
      expect(owner.daemon.closingEvent(answer.threadId, answer.orderId)).toBeUndefined();
      const deletion = await fetch(`http://${owner.addr}/api/threads/${parent.threadId}`, { method: "DELETE" });
      expect(deletion.status).toBe(400);
      expect(await deletion.json()).toMatchObject({ error: "thread_has_dependents", message: expect.stringContaining(answer.orderId) });
    }
  } else {
    await waitFor(() => owner.daemon.closingEvent(answer.threadId, answer.orderId)?.event.type === "order.closed", 8000);
    expect(received).toEqual([answer.orderId]);
    const events = owner.daemon.thread(answer.threadId)!.events.filter((e) => e.orderId === answer.orderId).map(({ event }) => event);
    expect(events.find((event) => event.type === "order.closed"), JSON.stringify(events)).toMatchObject({ status: "done" });
    await expect(owner.daemon.orderResult(answer.threadId, answer.orderId)).resolves.toMatchObject({ status: "done", replies: [{ text: "used the answer" }] });
    if (mode === "direct") {
      await owner.daemon.drain(0);
      const replay = await post(path, input);
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(await replay.json()).toMatchObject({ orderId: answer.orderId });
      expect(received).toEqual([answer.orderId]);
    }
  }
}, 30_000);
