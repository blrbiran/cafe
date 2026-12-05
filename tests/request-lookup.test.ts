import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { CreateOrderParams, canonicalJson } from "@cafe/protocol";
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
/** The same fingerprint `createOrder` computes: canonical JSON of the parsed request. */
const fingerprintOf = (body: string, key: string) =>
  createHash("sha256").update(canonicalJson(CreateOrderParams.parse({ body, idempotencyKey: key }))).digest("hex");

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

  it("freezes ids, records the response, and never mints a second Order", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-request-create-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const d = await startDaemon("request-create", { home, requestLookupFixture: true });
    cleanups.push(d.stop);
    const owner = "f".repeat(64);
    const post = () => fetch(`http://${d.addr}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "freeze my ids", idempotencyKey: "freeze-1", as: "cli" }),
    });
    const first = await (await post()).json() as { threadId: string; orderId: string };
    const principalId = d.daemon.store.getCallerPrincipal("human", digest(owner))!;
    const record = d.daemon.store.getRequestRecord("human", principalId, "freeze-1")!;
    expect(record).toMatchObject({ state: "responded", threadId: first.threadId, orderId: first.orderId,
      reservedThreadId: first.threadId, reservedOrderId: first.orderId });
    // The lookup answers the persisted response and the same key creates nothing new.
    const lookup = await posts(d.addr, "freeze-1", owner);
    expect((await lookup.json() as { state: string }).state).toBe("responded");
    const threadsBefore = d.daemon.store.countRequestRecords();
    const second = await (await post()).json() as { threadId: string; orderId: string };
    expect(second).toEqual(first);
    expect(d.daemon.store.countRequestRecords()).toBe(threadsBefore);
  });

  it("judges committed-without-response on restart and refuses a fresh create", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-request-committed-"));
    cleanups.push(() => rmSync(home, { recursive: true, force: true }));
    const owner = "1".repeat(64);
    const d = await startDaemon("request-committed", { home, requestLookupFixture: true });
    cleanups.push(d.stop);
    const principalId = d.daemon.store.putCallerPrincipal({ kind: "human", credentialDigest: digest(owner), principalId: "human:fixture" });
    // Freeze ids and make the journal hold a COMPLETE creation frame; no response was ever recorded.
    const threadId = "T-committed";
    const orderId = "O-committed";
    const file = d.daemon.store.threadFile(threadId, Date.now());
    d.daemon.store.appendEvent(file, { eventId: "E-created", threadId, orderId, host: "request-committed", at: Date.now(),
      event: { type: "order.created", order: { orderId, threadId, kind: "order", from: { id: "c", address: "c@h", host: "h" }, body: "x", chain: [], depth: 0, createdAt: Date.now(), turn: 1, history: [] } } });
    d.daemon.store.putRequestRecord({ principalKind: "human", principalId, requestKey: "lost-1", fingerprint: fingerprintOf("x", "lost-1"),
      state: "reserved", reservedThreadId: threadId, reservedOrderId: orderId, createdAt: Date.now() });
    await d.stop();
    cleanups.pop();

    const restarted = await startDaemon("request-committed", { home, requestLookupFixture: true });
    cleanups.push(restarted.stop);
    const lookup = await posts(restarted.addr, "lost-1", owner);
    expect(await lookup.json()).toEqual({ state: "committed", threadId, orderId });
    const retry = await fetch(`http://${restarted.addr}/api/orders`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "x", idempotencyKey: "lost-1" }),
    });
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: "order_committed" });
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