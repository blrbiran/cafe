import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  EXACT_ORDER_ROW_LIMIT,
  LegacyHistoryEvidenceError,
  MISSING_ID_LIMIT,
  compareLegacyHistory,
} from "../scripts/legacy-history-evidence.ts";

/**
 * #376: the offline evidence stage compares one exact Order on two closed, synthetic snapshots.
 * Nothing here contacts a Host or a live Cafe home, and no assertion depends on an Order body.
 */

const T = "thread-exact";
const O = "order-exact";
const PEER = "root";
const SECRET_BODY = "TOP SECRET order body";
const SECRET_REPLY_ONE = "reply-one-secret";
const SECRET_REPLY_TWO = "reply-two-secret";
const SECRET_BODY_HASH = "a".repeat(64);
const ROOT = process.cwd();
const dirs: string[] = [];

afterEach(() => {
  process.chdir(ROOT);
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "cafe-legacy-evidence-"));
  dirs.push(dir);
  return dir;
}

const created = (overrides: { threadId?: string; orderId?: string; body?: string } = {}) => ({
  type: "order.created",
  order: {
    orderId: overrides.orderId ?? O, threadId: overrides.threadId ?? T, kind: "order",
    from: { id: "cli:owner", address: "cli@root", host: "root" },
    body: overrides.body ?? SECRET_BODY, createdAt: 1, turn: 1, chain: [], depth: 0, history: [],
  },
});
const assigned = () => ({ type: "order.assigned", assignment: { assignmentId: "as-1", targetAgentId: "worker", targetHostId: "root", bodyHash: SECRET_BODY_HASH } });
const replied = (text: string) => ({ type: "order.replied", agentId: "worker", assignmentId: "as-1", text, final: false });

interface EventSpec {
  eventId: string; threadId?: string; orderId?: string; host?: string; eventHostId?: string;
  originHost?: string; originSeq?: number; type?: string; event?: Record<string, unknown>; rawJson?: string;
}

interface SnapshotSpec {
  threads?: string[];
  events?: EventSpec[];
  kv?: Record<string, unknown>;
  logReceived?: Array<{ peer: string; logId: string; mode: string; pos: number | bigint }>;
  deleted?: Array<{ threadId: string; originHost: string; reason?: string; orders?: string[] }>;
}

function snapshot(dir: string, name: string, spec: SnapshotSpec = {}): string {
  const file = join(dir, name);
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE threads (thread_id TEXT PRIMARY KEY);
      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE log_received (peer TEXT NOT NULL, log_id TEXT NOT NULL, mode TEXT NOT NULL, pos INTEGER NOT NULL,
        PRIMARY KEY (peer, log_id, mode)) WITHOUT ROWID;
      CREATE TABLE deleted_threads (thread_id TEXT NOT NULL, origin_host TEXT NOT NULL, reason TEXT NOT NULL DEFAULT 'retention',
        orders TEXT, PRIMARY KEY (thread_id, origin_host)) WITHOUT ROWID;
      CREATE TABLE events (event_id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, order_id TEXT NOT NULL, seq INTEGER NOT NULL,
        at INTEGER NOT NULL, host TEXT NOT NULL, event_host_id TEXT, json TEXT NOT NULL, type TEXT NOT NULL DEFAULT '',
        origin_host TEXT, origin_seq INTEGER);
    `);
    const thread = db.prepare("INSERT INTO threads(thread_id) VALUES (?)");
    db.exec("BEGIN");
    for (const id of spec.threads ?? []) thread.run(id);
    const kv = db.prepare("INSERT INTO kv(key, value) VALUES (?, ?)");
    for (const [key, value] of Object.entries(spec.kv ?? {})) kv.run(key, JSON.stringify(value));
    const event = db.prepare(`INSERT INTO events(event_id, thread_id, order_id, seq, at, host, event_host_id, json, type, origin_host, origin_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    (spec.events ?? []).forEach((item, index) => {
      const threadId = item.threadId ?? T;
      const orderId = item.orderId ?? O;
      const host = item.host ?? "root";
      const json = item.rawJson ?? JSON.stringify({
        eventId: item.eventId, threadId, orderId, host, at: 1,
        ...(item.eventHostId === undefined ? {} : { eventHostId: item.eventHostId }),
        ...(item.originHost === undefined ? {} : { originHost: item.originHost, originSeq: item.originSeq }),
        event: item.event,
      });
      event.run(item.eventId, threadId, orderId, index + 1, 1, host, item.eventHostId ?? null, json,
        item.type ?? (item.event?.type as string | undefined) ?? "", item.originHost ?? null, item.originSeq ?? null);
    });
    const received = db.prepare("INSERT INTO log_received(peer, log_id, mode, pos) VALUES (?, ?, ?, ?)");
    for (const row of spec.logReceived ?? []) received.run(row.peer, row.logId, row.mode, row.pos);
    const deleted = db.prepare("INSERT INTO deleted_threads(thread_id, origin_host, reason, orders) VALUES (?, ?, ?, ?)");
    for (const row of spec.deleted ?? []) deleted.run(row.threadId, row.originHost, row.reason ?? "retention", row.orders === undefined ? null : JSON.stringify(row.orders));
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return file;
}

const sourceEvents = (): EventSpec[] => [
  { eventId: "src-created", type: "order.created", event: created(), host: "root", eventHostId: "HID-root", originHost: "root", originSeq: 1 },
  { eventId: "src-assigned", type: "order.assigned", event: assigned(), host: "root", eventHostId: "HID-root", originHost: "root", originSeq: 2 },
  { eventId: "src-reply-a", type: "order.replied", event: replied(SECRET_REPLY_ONE), host: "root", eventHostId: "HID-root", originHost: "root", originSeq: 3 },
  { eventId: "src-reply-b", type: "order.replied", event: replied(SECRET_REPLY_TWO), host: "root", eventHostId: "HID-root", originHost: "root", originSeq: 4 },
];
const receiverEvents = (): EventSpec[] => [
  { eventId: `${O}:created`, type: "order.created", event: created(), host: "child", eventHostId: "HID-child", originHost: "child", originSeq: 1 },
  { eventId: "src-reply-a", type: "order.replied", event: replied(SECRET_REPLY_ONE), host: "root", eventHostId: "HID-root", originHost: "root", originSeq: 3 },
];

function pair(overrides: { source?: SnapshotSpec; receiver?: SnapshotSpec } = {}): { source: string; receiver: string } {
  const dir = tempDir();
  const source = snapshot(dir, "source.db", {
    threads: [T], events: sourceEvents(), kv: { logId: "log-current", retiredLogIds: ["log-old"] },
    ...overrides.source,
  });
  const receiver = snapshot(dir, "receiver.db", {
    threads: [T], events: receiverEvents(),
    logReceived: [{ peer: PEER, logId: "log-current", mode: "fromRoot", pos: 4 }],
    ...overrides.receiver,
  });
  return { source, receiver };
}

const compare = (files: { source: string; receiver: string }, threadId = T, orderId = O, peer = PEER) =>
  compareLegacyHistory(files.source, files.receiver, threadId, orderId, peer);
const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
const codeOf = (fn: () => unknown): string => {
  try { fn(); } catch (error) {
    expect(error).toBeInstanceOf(LegacyHistoryEvidenceError);
    return (error as LegacyHistoryEvidenceError).code;
  }
  throw new Error("expected LegacyHistoryEvidenceError");
};

describe("legacy history evidence", () => {
  it("classifies a synthetic creation, names missing IDs in source order, and reports the cursor", () => {
    const report = compare(pair());
    expect(report.version).toBe(1);
    expect(report.evidenceOnly).toBe(true);
    expect(report.authentication).toBe("not_attempted");
    expect(report.exactOrder.source).toEqual({ rows: 4, truncated: false });
    expect(report.exactOrder.receiver).toEqual({ rows: 2, truncated: false });
    expect(report.creation).toMatchObject({
      classification: "synthetic", payload: "identical", type: "same", hostMismatch: true,
      matchedPair: { sourceEventId: "src-created", receiverEventId: `${O}:created`, id: "different" },
    });
    expect(report.missing).toMatchObject({ order: "source_position", count: 3, absentCount: 2, listed: 3, truncated: false });
    expect(report.missing.ids.map((row) => [row.eventId, row.representedBy])).toEqual([
      ["src-created", "synthetic_creation"], ["src-assigned", "absent"], ["src-reply-b", "absent"],
    ]);
    expect(report.receivePosition).toMatchObject({
      status: "available", reason: "none", value: 4, sourceLogId: "log-current", sourceLogHi: 4,
      positionRow: { eventId: "src-reply-b", threadId: T, orderId: O },
    });
    expect(report.uncertainty).toEqual(expect.arrayContaining(["host_slug_differs", "sequence_equal_origin_differs", "event_host_id_differs"]));
    const text = JSON.stringify(report);
    for (const secret of [SECRET_BODY, SECRET_REPLY_ONE, SECRET_REPLY_TWO, SECRET_BODY_HASH]) expect(text).not.toContain(secret);
  });

  it("does not let a same-Order row in another Thread count as this Order", () => {
    const report = compare(pair({
      source: { events: [...sourceEvents(), { eventId: "other-created", threadId: "thread-other", type: "order.created", event: created({ threadId: "thread-other" }) }] },
      receiver: { events: [...receiverEvents(), { eventId: "src-created", threadId: "thread-other", type: "order.created", event: created({ threadId: "thread-other" }), host: "child" }] },
    }));
    expect(report.exactOrder.source.rows).toBe(4);
    expect(report.exactOrder.receiver.rows).toBe(2);
    expect(report.creation.classification).toBe("synthetic");
    expect(report.missing.ids.find((row) => row.eventId === "src-created")?.representedBy).toBe("id_collision_elsewhere");
    expect(report.collisions.items).toEqual([
      { eventId: "src-created", kind: "same_id_elsewhere", source: { threadId: T, orderId: O }, receiver: { threadId: "thread-other", orderId: O } },
    ]);
    expect(report.blockers).toContain("receiver_id_collision");
  });

  it("does not label arbitrary differing creation IDs as synthetic", () => {
    const report = compare(pair({ receiver: { events: [
      { eventId: "another-canonical-id", type: "order.created", event: created(), host: "root" },
    ] } }));
    expect(report.creation).toMatchObject({ classification: "conflicting", payload: "identical" });
    expect(report.missing.ids.find((row) => row.eventId === "src-created")?.representedBy).toBe("absent");
  });

  it("treats a divergent creation as conflicting and two competing creations as unproven", () => {
    const divergent = compare(pair({
      receiver: { events: [{ eventId: "rcv-created", type: "order.created", event: created({ body: "different" }), host: "child" }, ...receiverEvents().slice(1)] },
    }));
    expect(divergent.creation).toMatchObject({ classification: "conflicting", payload: "different", matchedPair: null });
    expect(divergent.missing.ids.find((row) => row.eventId === "src-created")?.representedBy).toBe("absent");
    expect(divergent.blockers).toContain("creation_conflicting");

    const duplicate = compare(pair({
      receiver: { events: [...receiverEvents(), { eventId: "rcv-created-2", type: "order.created", event: created(), host: "child" }] },
    }));
    expect(duplicate.creation).toMatchObject({ classification: "duplicate_competing", matchedPair: null });
    expect(duplicate.creation.receiver).toHaveLength(2);
    expect(duplicate.blockers).toContain("creation_duplicate_competing");
  });

  it("reports an unparsable creation payload without calling it a match", () => {
    const report = compare(pair({
      receiver: { events: [{ eventId: "rcv-created", type: "order.created", rawJson: "{not-json", host: "child" }, ...receiverEvents().slice(1)] },
    }));
    expect(report.creation).toMatchObject({ classification: "unparsable", matchedPair: null });
    expect(report.consistency.receiver).toMatchObject({ scanned: 2, unparsable: 1 });
    expect(report.consistency.receiver.issues).toEqual([{ eventId: "rcv-created", issue: "unparsable_json" }]);
    expect(report.blockers).toEqual(expect.arrayContaining(["creation_unparsable", "receiver_rows_unparsable"]));
  });

  it("reports a tombstone, a missing receiver Thread, and a stale or ambiguous cursor", () => {
    const tombstoned = compare(pair({ receiver: { deleted: [{ threadId: T, originHost: "origin-a", reason: "manual", orders: [O] }] } }));
    expect(tombstoned.thread.receiverTombstones).toEqual([{ originHost: "origin-a", reason: "manual", mentionsOrder: true }]);
    expect(tombstoned.blockers).toContain("receiver_tombstone_manual");

    expect(compare(pair({ receiver: { threads: [] } })).blockers).toContain("receiver_thread_absent");
    expect(compare(pair({ receiver: { deleted: [{ threadId: T, originHost: "o", reason: "retention", orders: [O.toUpperCase()] }] } })).thread.receiverTombstones[0]!.mentionsOrder).toBe(false);

    const ambiguous = compare(pair({ receiver: { logReceived: [
      { peer: PEER, logId: "log-current", mode: "fromRoot", pos: 4 },
      { peer: PEER, logId: "log-current", mode: "fromChildTls", pos: 2 },
    ] } }));
    expect(ambiguous.receivePosition).toMatchObject({ status: "ambiguous", reason: "conflicting_modes", value: null });

    const stale = compare(pair({ receiver: { logReceived: [{ peer: PEER, logId: "log-old", mode: "fromRoot", pos: 4 }] } }));
    expect(stale.receivePosition).toMatchObject({ status: "unavailable", reason: "stale_log_id", value: null });
    expect(stale.receivePosition.rows[0]).toMatchObject({ logId: "log-old", retired: true, current: false });

    const unsafe = compare(pair({ receiver: { logReceived: [{ peer: PEER, logId: "log-current", mode: "fromRoot", pos: 9_007_199_254_740_994n }] } }));
    expect(unsafe.receivePosition).toMatchObject({ status: "invalid", reason: "unsafe_position", value: null });
  });

  it("keeps exact IDs case-sensitive", () => {
    const wrong = compare(pair(), T.toUpperCase(), O.toUpperCase());
    expect(wrong.exactOrder.source.rows).toBe(0);
    expect(wrong.creation.classification).toBe("no_source");
    expect(wrong.missing.count).toBe(0);

    const report = compare(pair({ receiver: { events: [...receiverEvents(), { eventId: "SRC-REPLY-B", type: "order.replied", event: replied("upper") }] } }));
    expect(report.missing.ids.map((row) => row.eventId)).toContain("src-reply-b");
    expect(report.missing.ids.map((row) => row.eventId)).not.toContain("SRC-REPLY-B");
  });

  it("bounds the exact-Order scan and the listed missing IDs", () => {
    const bulk = Array.from({ length: EXACT_ORDER_ROW_LIMIT + 1 }, (_, index): EventSpec => ({ eventId: `bulk-${index}`, type: "order.replied", event: replied("bulk") }));
    const report = compare(pair({
      source: { events: bulk },
      receiver: { events: [], logReceived: [{ peer: PEER, logId: "log-current", mode: "fromRoot", pos: EXACT_ORDER_ROW_LIMIT + 1 }] },
    }));
    expect(report.exactOrder.source).toEqual({ rows: EXACT_ORDER_ROW_LIMIT, truncated: true });
    expect(report.missing).toMatchObject({ count: EXACT_ORDER_ROW_LIMIT, listed: MISSING_ID_LIMIT, truncated: true });
    expect(report.missing.ids).toHaveLength(MISSING_ID_LIMIT);
    expect(report.blockers).toEqual(expect.arrayContaining(["source_scan_truncated", "creation_no_source"]));
  });

  it("rejects WAL/journal sidecars without changing any file", () => {
    const files = pair();
    const before = { source: sha(files.source), receiver: sha(files.receiver) };
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecar = `${files.source}${suffix}`;
      writeFileSync(sidecar, "sidecar");
      const sidecarHash = sha(sidecar);
      expect(codeOf(() => compare(files))).toBe("snapshot_not_closed");
      expect({ source: sha(files.source), receiver: sha(files.receiver) }).toEqual(before);
      expect(sha(sidecar)).toBe(sidecarHash);
      rmSync(sidecar);
    }
    expect(compare(files).creation.classification).toBe("synthetic");
  });

  it("returns the same report on rerun and writes nothing beside the snapshots", () => {
    const files = pair();
    const before = { source: sha(files.source), receiver: sha(files.receiver) };
    const first = compare(files);
    expect(compare(files)).toEqual(first);
    expect({ source: sha(files.source), receiver: sha(files.receiver) }).toEqual(before);
    for (const file of [files.source, files.receiver]) {
      for (const suffix of ["-wal", "-shm", "-journal"]) expect(existsSync(`${file}${suffix}`)).toBe(false);
    }
  });

  it("resolves URI-looking arguments as literal filesystem paths", () => {
    const dir = tempDir();
    const source = snapshot(dir, "file:source?x#y.db", { threads: [T], events: sourceEvents(), kv: { logId: "log-current" } });
    const receiver = snapshot(dir, "receiver.db", { threads: [T], events: receiverEvents(), logReceived: [{ peer: PEER, logId: "log-current", mode: "fromRoot", pos: 4 }] });
    const previous = process.cwd();
    try {
      process.chdir(dir);
      const report = compareLegacyHistory("file:source?x#y.db", receiver, T, O, PEER);
      expect(report.query.sourceFile).toBe("file:source?x#y.db");
      expect(report.snapshots.source.file).toBe(realpathSync(source));
      expect(codeOf(() => compareLegacyHistory("file:missing.db", receiver, T, O, PEER))).toBe("snapshot_missing");
    } finally {
      process.chdir(previous);
    }
  });

  it("closes both snapshots on success and on a schema failure", () => {
    const files = pair();
    const close = vi.spyOn(DatabaseSync.prototype, "close");
    compare(files);
    expect(close).toHaveBeenCalledTimes(2);

    close.mockClear();
    const dir = tempDir();
    const broken = join(dir, "no-events.db");
    const raw = new DatabaseSync(broken);
    raw.exec("CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    raw.close();
    close.mockClear(); // the fixture's own close is not the comparison's
    expect(codeOf(() => compareLegacyHistory(files.source, broken, T, O, PEER))).toBe("snapshot_schema");
    expect(close).toHaveBeenCalledTimes(2);
  });
});
