import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";
import { expect, it, vi } from "vitest";
import { FAST, barista, customer, identity, startDaemon, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

it.each(["plaintext", "tls"] as const)("a refused close: the log retries it on Host links (protocol 5); a direct link keeps the gap (%s)", async (mode) => {
  const homes = Array.from({ length: 3 }, () => mkdtempSync(join(tmpdir(), "cafe-host-notify-gap-")));
  const cleanup: Array<() => void | Promise<void>> = [];
  const timing = { ...FAST, heartbeatIntervalMs: 15_000 };
  try {
    const root = await startDaemon("gap-root", { home: homes[0], mode: "root", bind: "127.0.0.1", timing,
      config: { security: mode === "tls" ? { mode, tls: { port: 0 } } : { mode } } });
    cleanup.push(root.stop);
    const child = (name: string, home: string) => mode === "tls"
      ? startEnrolledChild(root, name, { home, timing })
      : startDaemon(name, { home, bind: "127.0.0.1", timing, config: { root: root.addr } });
    const owner = await child("gap-owner", homes[1]!);
    cleanup.push(owner.stop);
    const receiver = await child("gap-receiver", homes[2]!);
    cleanup.push(receiver.stop);
    let parked: { body: string; until: Promise<void> } | undefined;
    const worker = await barista(receiver.addr, identity("gap-worker"), async (order) => {
      await order.ack();
      const hold = parked;
      if (hold?.body === order.order.body) await hold.until;
      await order.reply("done");
    });
    cleanup.push(() => worker.client.close());
    const caller = await customer(owner.addr);
    cleanup.push(() => caller.close());
    await waitFor(() => owner.daemon.rootOnline && receiver.daemon.rootOnline && !!owner.daemon.registry.get(worker.rec.agentId), 8000);
    await waitFor(() => !!owner.daemon.store.getKv<Record<string, string>>("peerUrls")?.["gap-receiver"], 8000);

    // #319 v16 (protocol 5): a Host link's log retries the refused close from its position, so the gap
    // heals on the child↔Root routes; a direct link is still live-only and keeps it.
    const assertGap = async (sender: typeof owner, target: typeof owner, direction: string, healed: boolean) => {
      let blocked: ThreadEnvelope | undefined;
      let receivingHost: string | undefined;
      let expected: string | undefined;
      let release!: () => void;
      const body = `temporarily fenced close ${direction}`;
      parked = { body, until: new Promise<void>((resolve) => { release = resolve; }) };
      const baseline = target.daemon.recordEvent.bind(target.daemon);
      const gate = vi.spyOn(target.daemon, "recordEvent").mockImplementation((env, opts) => {
        if (!blocked && opts?.from && env.orderId === expected && env.event.type === "order.closed" && env.host === owner.daemon.host) {
          blocked = env;
          receivingHost = opts.from.hostIdentity?.hostId;
          throw new RpcError("assignment_pending", "isolated test: temporarily fenced receiver");
        }
        return baseline(env, opts);
      });
      try {
        const affected = await caller.ask({ body, to: worker.rec.address });
        expected = affected.orderId;
        release();
        const journal = (d: typeof owner) => d.daemon.thread(affected.threadId)?.events.map((e) => [e.host, e.event.type]);
        await waitFor(() => {
          if (blocked?.orderId === affected.orderId) return true;
          throw new Error(`${direction}: sender ${JSON.stringify(journal(sender))}, target ${JSON.stringify(journal(target))}, decision ${JSON.stringify(affected.decision)}`);
        }, 8000);
        expect(blocked).toMatchObject({ threadId: affected.threadId, orderId: affected.orderId,
          event: { type: "order.closed", status: "done" } });
        expect(receivingHost).toBe(mode === "tls" ? sender.daemon.hostId : undefined);
        const readExact = (d: typeof owner, threadId: string, orderId: string) => {
          const meta = d.daemon.store.threads.get(threadId);
          return meta ? d.daemon.store.readOrderEvents(meta.file, orderId) : [];
        };
        expect(readExact(sender, affected.threadId, affected.orderId).filter((e) => e.eventId === blocked?.eventId)).toHaveLength(1);
        gate.mockRestore();
        const control = await caller.ask({ body: `healthy close ${direction}`, to: worker.rec.address });
        await waitFor(() => readExact(target, control.threadId, control.orderId).some((e) => e.event.type === "order.closed"), 8000);
        const affectedEvents = readExact(target, affected.threadId, affected.orderId);
        expect(affectedEvents.some((e) => e.event.type === "order.created")).toBe(true);
        if (healed) await waitFor(() => readExact(target, affected.threadId, affected.orderId).some((e) => e.eventId === blocked?.eventId), 8000);
        else expect(affectedEvents.some((e) => e.eventId === blocked?.eventId)).toBe(false);
      } finally {
        release();
        parked = undefined;
        gate.mockRestore();
      }
    };

    await assertGap(owner, root, "child to Root", true);
    await assertGap(root, receiver, "Root to child", true);
    await root.stop();
    await waitFor(() => !owner.daemon.rootOnline && !receiver.daemon.rootOnline, 8000);
    await assertGap(owner, receiver, "offline direct link", false);
  } finally {
    while (cleanup.length) await cleanup.pop()!();
    for (const home of homes) rmSync(home, { recursive: true, force: true });
  }
}, 45_000);
