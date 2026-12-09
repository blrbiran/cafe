import { describe, expect, it, vi } from "vitest";
import type { ThreadEnvelope } from "@cafe/protocol";
import { Peer } from "@cafe/protocol/peer";
import { barista, customer, FAST, identity, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";

/**
 * #319 v16 §4.1 (rev.7 C1), N37: a receiver's position is kept per `(peer, log, mode)`. Under one
 * rule it moves past rows that another rule wants: as B's Root, A sends B only the Threads B takes
 * part in, so B's position passes every other A row. When B becomes the Root and A connects to it,
 * B reads A's log under `fromChildPlain` from 0 and ends up with every A-origin row. A request in the
 * wrong mode is answered `mode_mismatch`, and the receiver closes the link; the reconnect settles it.
 */
const cleanup = useCleanup();
const timing = { ...FAST, linkConnectTimeoutMs: 2000 };

type Daemonish = { store: { readEvents(file: string): ThreadEnvelope[] }; thread(id: string): { meta: { file: string } } | undefined };
const ids = (d: Daemonish, threadId: string) => {
  const meta = d.thread(threadId)?.meta;
  return meta ? d.store.readEvents(meta.file).map((e) => e.eventId).sort() : [];
};

describe("role swap (#319 v16 N37)", () => {
  it("a child restarted as the Root receives every row its old Root wrote, also the ones its old position passed", async () => {
    const homeA = tempDir(cleanup, "cafe-swap-a-");
    const homeB = tempDir(cleanup, "cafe-swap-b-");
    let a = await startDaemon("ra", { mode: "root", home: homeA, timing, legacyHostReplication: false });
    cleanup.push(() => a.stop());
    let b = await startDaemon("rb", { home: homeB, timing, legacyHostReplication: false, config: { root: a.addr } });
    cleanup.push(() => b.stop());
    await waitFor(() => b.daemon.rootOnline);
    const aw = await barista(a.addr, identity("aw"));
    const atA = await customer(a.addr);
    // Threads of A alone: B takes no part, so they never reach B under `fromRoot`.
    const own: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await atA.ask({ body: `A only ${i}`, to: "aw" });
      await untilClosed(atA, res.threadId, res.orderId);
      own.push(res.threadId);
    }
    // Then a Thread B takes part in: its frames move B's position past A's own Threads.
    await waitFor(() => b.daemon.registry.all().some((r) => r.name === "aw"));
    const atB = await customer(b.addr);
    const shared = await atB.ask({ body: "B asks A", to: "aw" });
    await untilClosed(atB, shared.threadId, shared.orderId);
    const fromRoot = () => b.daemon.logReceiver.all().find((r) => r.peer === "ra" && r.mode === "fromRoot");
    await waitFor(() => ids(b.daemon as never, shared.threadId).length === ids(a.daemon as never, shared.threadId).length);
    const passed = fromRoot()!.pos;
    expect(passed).toBeGreaterThan(0);
    for (const id of own) expect(b.daemon.thread(id)).toBeUndefined();
    atA.close();
    atB.close();
    await aw.client.close();
    await b.stop();
    await a.stop();

    // B is the Root now, and A its child.
    b = await startDaemon("rb", { mode: "root", home: homeB, timing, legacyHostReplication: false });
    cleanup.push(() => b.stop());
    a = await startDaemon("ra", { home: homeA, timing, legacyHostReplication: false, config: { root: b.addr } });
    cleanup.push(() => a.stop());
    for (const id of own) {
      await waitFor(() => ids(b.daemon as never, id).length > 0 && JSON.stringify(ids(b.daemon as never, id)) === JSON.stringify(ids(a.daemon as never, id)), 10_000);
    }
    // The old mode's record was not read for the new rule: a new record, from 0, now past A's rows.
    const plain = b.daemon.logReceiver.all().find((r) => r.peer === "ra" && r.mode === "fromChildPlain");
    expect(plain!.pos).toBeGreaterThan(0);
    expect(b.daemon.logReceiver.all().find((r) => r.peer === "ra" && r.mode === "fromRoot")?.pos).toBe(passed);
  }, 60_000);

  it("a page asked in the wrong mode closes the link; the reconnect continues in the right one", async () => {
    const root = await startDaemon("mroot", { mode: "root", timing, legacyHostReplication: false });
    cleanup.push(root.stop);
    // The child's first page claims the wrong rule once (as if it still ran as a Root's sender).
    const request = Peer.prototype.requestSync;
    let injected = 0;
    const spy = vi.spyOn(Peer.prototype, "requestSync").mockImplementation(function (this: Peer, method, params, callback, timeout) {
      const p = params as { mode?: string };
      if (method === "log/page" && p.mode === "fromRoot" && injected === 0) {
        injected++;
        return request.call(this, method, { ...p, mode: "fromChildPlain" }, callback, timeout);
      }
      return request.call(this, method, params, callback, timeout);
    });
    cleanup.push(() => spy.mockRestore());
    const child = await startDaemon("mchild", { timing, legacyHostReplication: false, config: { root: root.addr } });
    cleanup.push(child.stop);
    await waitFor(() => injected === 1);
    const first = (child.daemon as unknown as { uplink?: Peer }).uplink;
    await waitFor(() => {
      const uplink = (child.daemon as unknown as { uplink?: Peer }).uplink;
      return !!uplink && uplink !== first && child.daemon.logReceiver.link(uplink)?.state === "live";
    }, 10_000);
    const rw = await barista(root.addr, identity("rw"));
    cleanup.push(() => rw.client.close());
    await waitFor(() => child.daemon.registry.all().some((r) => r.name === "rw"));
    const c = await customer(child.addr);
    cleanup.push(() => c.close());
    const res = await c.ask({ body: "after the mismatch", to: "rw" });
    await untilClosed(c, res.threadId, res.orderId);
    await waitFor(() => JSON.stringify(ids(root.daemon as never, res.threadId)) === JSON.stringify(ids(child.daemon as never, res.threadId)));
  }, 30_000);
});
