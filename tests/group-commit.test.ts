import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../packages/daemon/src/store.ts";
import { Peer } from "@cafe/protocol/peer";
import { barista, customer, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";

/**
 * Round 93 group commit (docs/superpowers/specs/2026-12-08-group-commit-design.md, user decision:
 * fail-stop, per-callback groups). The contract: nothing that reflects an event leaves the process
 * before the COMMIT that contains it.
 */
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); vi.restoreAllMocks(); });

const EVENT_ID = /"eventId":"([0-9A-Z]{26})"/g;

describe("group commit", () => {
  it("sends no frame naming an event before another connection can read that event", async () => {
    const d = await startDaemon("gc-order");
    cleanup.push(d.stop);
    const reader = new DatabaseSync(join(d.home, "cafe.db"), { readOnly: true });
    cleanup.push(() => reader.close());
    const committed = reader.prepare("SELECT 1 FROM events WHERE event_id = ?");
    const early: string[] = [];
    let checked = 0;
    const sendNow = (Peer.prototype as unknown as { sendNow: (data: string) => void }).sendNow;
    vi.spyOn(Peer.prototype as unknown as { sendNow: (data: string) => void }, "sendNow").mockImplementation(function (this: Peer, data: string) {
      if (this.gate) {
        for (const [, id] of data.matchAll(EVENT_ID)) {
          checked++;
          // Events received from elsewhere and not stored here (none in this one-Host test) would be
          // the only legitimate miss; a local event must be readable from a second connection.
          if (!committed.get(id)) early.push(id!);
        }
      }
      return sendNow.call(this, data);
    });
    const b = await barista(d.addr, identity("worker"));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const orders = await Promise.all(Array.from({ length: 6 }, (_, i) => c.ask({ to: "worker", body: `gate ${i}` })));
    await Promise.all(orders.map((o) => untilClosed(c, o.threadId, o.orderId)));
    expect(checked).toBeGreaterThan(0);
    expect(early).toEqual([]);
  });

  it("is fail-stop when a group's COMMIT fails: none of its frames leave", async () => {
    const fatal = vi.fn();
    const d = await startDaemon("gc-fatal", { onFatal: fatal });
    cleanup.push(d.stop);
    const b = await barista(d.addr, identity("worker"));
    cleanup.push(() => b.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const store = d.daemon.store as unknown as { control: (sql: string) => void; commitGroup: () => void };
    const control = store.control.bind(store);
    const commitGroup = store.commitGroup.bind(store);
    let inGroupCommit = false;
    let armed = true;
    vi.spyOn(store, "commitGroup").mockImplementation(() => { inGroupCommit = true; try { commitGroup(); } finally { inGroupCommit = false; } });
    vi.spyOn(store, "control").mockImplementation((sql: string) => {
      if (armed && inGroupCommit && sql === "COMMIT") { armed = false; throw new Error("forced group commit failure"); }
      return control(sql);
    });
    const reader = new DatabaseSync(join(d.home, "cafe.db"), { readOnly: true });
    cleanup.push(() => reader.close());
    const committed = reader.prepare("SELECT 1 FROM events WHERE event_id = ?");
    const leaked: string[] = [];
    const sendNow = (Peer.prototype as unknown as { sendNow: (data: string) => void }).sendNow;
    vi.spyOn(Peer.prototype as unknown as { sendNow: (data: string) => void }, "sendNow").mockImplementation(function (this: Peer, data: string) {
      if (this.gate) for (const [, id] of data.matchAll(EVENT_ID)) if (!committed.get(id)) leaked.push(id!);
      return sendNow.call(this, data);
    });
    void c.ask({ to: "worker", body: "doomed question" }).catch(() => undefined);
    await waitFor(() => fatal.mock.calls.length > 0, 5_000);
    expect((fatal.mock.calls[0]![0] as Error).message).toBe("forced group commit failure");
    await new Promise((r) => setTimeout(r, 100));
    expect(leaked).toEqual([]);
  });

  it("is fail-stop when SQLite drops the whole grouped transaction under a savepoint (v10 review I1)", () => {
    const dir = mkdtempSync(join(tmpdir(), "cafe-gc-lost-"));
    const store = new Store(dir);
    cleanup.push(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const failed = vi.fn();
    store.onGroupFailed = failed;
    const db = (store as unknown as { db: DatabaseSync }).db;
    expect(() => store.group(() => store.transaction(() => {
      // What SQLITE_FULL / IOERR do: the whole transaction is gone, not just the savepoint.
      db.exec("ROLLBACK");
      throw new Error("disk full");
    }))).toThrow("disk full");
    expect(failed).toHaveBeenCalledTimes(1);
    expect(store.inGroup).toBe(false);
    // The next write opens its own group instead of riding a transaction the old commit would close.
    store.group(() => store.setKv("after", 1));
    expect(store.inGroup).toBe(true);
    store.commitGroup();
    expect(store.getKv<number>("after")).toBe(1);
  });
});
