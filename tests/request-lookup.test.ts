import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "./helpers.ts";

/**
 * K1b D first slice: the read-only adjudication route exists only under `requestLookupFixture`.
 * A production Home must gain no table, no route and no principal write; the fixture Home answers
 * only the exact revalidated principal that owns the record.
 */

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const tableNames = (home: string) => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  } finally {
    db.close();
  }
};

const digest = (credential: string) => createHash("sha256").update(credential).digest("hex");

const posts = (addr: string, key: string | undefined, owner = "a".repeat(64)) => fetch(`http://${addr}/api/orders/request${key ? `?key=${encodeURIComponent(key)}` : ""}`, {
  headers: { "x-cafe-order-owner": owner },
});

describe("request lookup (K1b D, fixture)", () => {
  it("does not exist in a production Home: no table, 404, no body", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-request-prod-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const d = await startDaemon("request-prod", { home });
    cleanups.push(d.stop);

    expect(tableNames(home)).not.toContain("request_records");
    expect(await posts(d.addr, "event-1")).toMatchObject({ status: 404 });
    expect(tableNames(home)).not.toContain("request_records");
  });

  it("answers only the owning principal under the fixture", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-request-fixture-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const d = await startDaemon("request-fixture", { home, requestLookupFixture: true });
    cleanups.push(d.stop);
    expect(tableNames(home)).toContain("request_records");

    const owner = "b".repeat(64);
    const ownerCredential = "b".repeat(64);
    const principal = `human:${digest(ownerCredential)}`;
    d.daemon.store.putRequestRecord({
      principalKind: "human", principalId: principal, requestKey: "event-1", fingerprint: "fp-1",
      state: "committed", threadId: "T1", orderId: "O1", reservedThreadId: "T1", reservedOrderId: "O1",
      createdAt: Date.now(),
    });

    const mine = await posts(d.addr, "event-1", owner);
    expect(mine.status).toBe(200);
    expect(await mine.json()).toEqual({ state: "committed", threadId: "T1", orderId: "O1" });

    // A different credential is a different principal: the record is invisible, not a 403 oracle.
    expect(await posts(d.addr, "event-1", "c".repeat(64))).toMatchObject({ status: 404 });
    // An unknown key for the owner is also not found.
    expect(await posts(d.addr, "event-2", owner)).toMatchObject({ status: 404 });
    // The lookup never creates a principal.
    expect(d.daemon.store.getCallerPrincipal("human", "a".repeat(64))).toBeUndefined();
  });

  it("maps unresolved states without inventing ids", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-request-states-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const d = await startDaemon("request-states", { home, requestLookupFixture: true });
    cleanups.push(d.stop);
    const principal = `human:${digest("d".repeat(64))}`;
    const seed = (state: "reserved" | "unknown" | "unwritten") => d.daemon.store.putRequestRecord({
      principalKind: "human", principalId: principal, requestKey: state, fingerprint: "fp",
      state, ...(state === "unwritten" ? { reservedThreadId: "RT", reservedOrderId: "RO" } : {}), createdAt: Date.now(),
    });
    seed("reserved");
    seed("unknown");
    seed("unwritten");

    for (const key of ["reserved", "unknown"]) {
      const res = await posts(d.addr, key, "d".repeat(64));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ state: "unresolved" });
    }
    const unwritten = await posts(d.addr, "unwritten", "d".repeat(64));
    expect(await unwritten.json()).toEqual({ state: "unwritten", threadId: "RT", orderId: "RO" });
  });

  it("returns a persisted original response only while it is live", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-request-response-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const d = await startDaemon("request-response", { home, requestLookupFixture: true });
    cleanups.push(d.stop);
    const principal = `human:${digest("e".repeat(64))}`;
    const seed = (expiresAt?: number) => d.daemon.store.putRequestRecord({
      principalKind: "human", principalId: principal, requestKey: "event-1", fingerprint: "fp",
      state: "responded", threadId: "T1", orderId: "O1", responseJson: JSON.stringify({ threadId: "T1", orderId: "O1" }),
      createdAt: Date.now(), ...(expiresAt !== undefined ? { expiresAt } : {}),
    });
    seed(Date.now() + 60_000);
    const live = await posts(d.addr, "event-1", "e".repeat(64));
    expect(await live.json()).toEqual({ state: "responded", response: { threadId: "T1", orderId: "O1" } });

    seed(Date.now() - 1);
    expect(await posts(d.addr, "event-1", "e".repeat(64))).toMatchObject({ status: 404 });
  });
});