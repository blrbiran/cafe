import { existsSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Order, RoutingDecision, ThreadMeta } from "@cafe/protocol";
import { tempDir, useCleanup } from "./helpers.ts";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { OPEN_SCHEMA_VERSION, SCHEMA_VERSION, Store } from "../packages/daemon/src/store.ts";
import { acquireWriterLease } from "../packages/daemon/src/writer-lease.ts";
import { openStore } from "./harness/store.ts";

/**
 * #332: a Home that commits a local-collection policy is raised to schema 13 in the same
 * transaction, so an older release (ceiling 12) refuses to open it. A Home that never commits one
 * stays at 12 and remains reversible.
 */
const cleanup = useCleanup();

const version = (home: string): number => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try {
    return (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  } finally {
    db.close();
  }
};

const from = { id: "cli:t", address: "cli@h", host: "h" };
const order: Order = { orderId: "o", threadId: "t", kind: "order", channel: "default", from, origin: "human", body: "q", chain: [], depth: 0, createdAt: 100, turn: 1, history: [] };
const policy = { version: "local-collection-v1" as const, graceMs: 40 };
const decision: RoutingDecision = { targets: ["a", "b"], mode: "multicast", reason: "two", router: "rules", candidates: [], fanout: 2 };

function homeWithThread(prefix: string): { home: string; file: string } {
  const home = tempDir(cleanup, prefix);
  const store = openStore(home);
  const file = store.threadFile("t", 100);
  const meta: ThreadMeta = {
    threadId: "t", orderId: "o", kind: "order", from, origin: "human", targets: [], status: "routing", summary: "t", summaryTurn: 1,
    createdAt: 100, file, turns: 1, replies: [], declines: [],
  };
  store.putThread(meta);
  store.close();
  return { home, file };
}

describe("local collection schema fence (#332)", () => {
  it("opens a fresh Home at the ladder target, not the readable ceiling", () => {
    expect(OPEN_SCHEMA_VERSION).toBe(12);
    expect(SCHEMA_VERSION).toBe(13);
    const home = tempDir(cleanup, "cafe-fence-fresh-");
    openStore(home).close();
    expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
  });

  it.each([
    ["order.created", { type: "order.created", order, decision, collectionPolicy: policy }],
    ["order.routed", { type: "order.routed", decision, collectionPolicy: policy }],
  ] as const)("raises %s that carries a policy", (prefix, event) => {
    const { home, file } = homeWithThread(`cafe-fence-${prefix}-`);
    const store = openStore(home);
    try {
      expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
      store.appendEvent(file, { threadId: "t", orderId: "o", host: "h", eventId: `e-${prefix}`, at: 200, event: event as never });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(SCHEMA_VERSION);
    // The fenced Home still opens (the ladder has nothing above 12 to run).
    const again = openStore(home);
    try {
      expect(again.schemaStatus()).toMatchObject({ version: SCHEMA_VERSION, target: OPEN_SCHEMA_VERSION, migrated: false });
    } finally {
      again.close();
    }
  });

  it("raises a replacement that commits a policy too", () => {
    const { home, file } = homeWithThread("cafe-fence-replaced-");
    const store = openStore(home);
    try {
      store.appendEvent(file, {
        threadId: "t", orderId: "o", host: "h", eventId: "e-replaced", at: 200,
        event: { type: "order.replaced", previousOrderId: "o0", order, decision, assignments: [], collectionPolicy: policy },
      });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(SCHEMA_VERSION);
  });

  it("does not raise a plain event or a malformed policy marker", () => {
    const { home, file } = homeWithThread("cafe-fence-bystander-");
    const store = openStore(home);
    try {
      store.appendEvent(file, { threadId: "t", orderId: "o", host: "h", eventId: "e-plain", at: 200, event: { type: "order.created", order, decision } });
      store.appendEvent(file, {
        threadId: "t", orderId: "o", host: "h", eventId: "e-bad", at: 210,
        event: { type: "order.created", order, decision, collectionPolicy: { version: "local-collection-v2", graceMs: 40 } } as never,
      });
      store.appendEvent(file, {
        threadId: "t", orderId: "o", host: "h", eventId: "e-negative", at: 220,
        event: { type: "order.created", order, decision, deadlineAt: 300, collectionPolicy: { version: "local-collection-v1", graceMs: -1 } },
      });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
  });

  it("keeps 12 when the transaction rolls back, and raises once on retry", () => {
    const { home, file } = homeWithThread("cafe-fence-rollback-");
    const store = openStore(home);
    try {
      expect(() => store.transaction(() => {
        store.appendEvent(file, { threadId: "t", orderId: "o", host: "h", eventId: "e-rollback", at: 200, event: { type: "order.created", order, decision, collectionPolicy: policy } });
        throw new Error("abort after the policy row");
      })).toThrow(/abort/);
      expect(version(home)).toBe(OPEN_SCHEMA_VERSION);
      expect(store.readEvents(file)).toHaveLength(0);
      store.appendEvent(file, { threadId: "t", orderId: "o", host: "h", eventId: "e-commit", at: 300, event: { type: "order.created", order, decision, collectionPolicy: policy } });
    } finally {
      store.close();
    }
    expect(version(home)).toBe(SCHEMA_VERSION);
  });

  it("refuses a schema above the ceiling with the unchanged message", () => {
    const home = tempDir(cleanup, "cafe-fence-above-");
    openStore(home).close();
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`); } finally { db.close(); }
    expect(() => openStore(home)).toThrow(/newer than this cafe/);
  });

  it("lets a migrate:false Store read a fenced Home without running a step", () => {
    const { home } = homeWithThread("cafe-fence-shared-");
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`); } finally { db.close(); }
    const store = new Store(home, { migrate: false });
    try {
      expect(store.schemaStatus()).toMatchObject({ version: SCHEMA_VERSION, target: 4 });
    } finally {
      store.close();
    }
  });
});

// Proof only: the running build is the predecessor. Do not assign a stop schema or add a stop
// marker to product code until the writer that understands it can enforce and recover the intent.
describe("exact-stop writer gate evidence (#399)", () => {
  it.each([false, true])("rejects the predecessor only after atomic promotion (existing collection: %s)", async (collection) => {
    const { home, file } = homeWithThread("cafe-stop-writer-");
    writeFileSync(join(home, "config.yml"), "host: h\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
    const path = join(home, "cafe.db");
    const hint = "fixture:unfenced-stop";
    const intent = "fixture:fenced-stop";
    const pair = { threadId: "t", orderId: "o" };
    const floor = SCHEMA_VERSION + 1; // Synthetic candidate; current source is the predecessor.
    const prior = collection ? 13 : 12;
    const opts = { home, bind: "127.0.0.1", port: 0, noSupervisor: true, log: () => {} };
    // Each call has a fresh committed read snapshot. No reads of the writer's uncommitted group.
    function disk() {
      const reader = new DatabaseSync(path, { readOnly: true });
      try {
        return {
          version: reader.prepare("PRAGMA user_version").get()?.user_version,
          hint: reader.prepare("SELECT value FROM kv WHERE key = ?").get(hint)?.value,
          intent: reader.prepare("SELECT value FROM kv WHERE key = ?").get(intent)?.value,
          events: reader.prepare("SELECT event_id, json FROM events ORDER BY event_id").all(),
          collection: reader.prepare("SELECT event_id FROM events WHERE json_extract(json, '$.event.collectionPolicy.version') IS NOT NULL ORDER BY event_id").all().map((row) => row.event_id),
        };
      } finally {
        reader.close();
      }
    }
    async function withWriter(fn: (store: Store) => void) {
      const active = await runDaemon(opts);
      try {
        expect(active.server.port).toBeGreaterThan(0);
        fn(active.daemon.store);
      } finally {
        await active.stop();
      }
    }
    function promote(store: Store, before: ReturnType<typeof disk>, abort = false) {
      const writer = (store as unknown as { db: DatabaseSync }).db;
      store.durably(() => {
        store.setKv(intent, pair);
        writer.exec(`PRAGMA user_version = ${floor}`);
        expect(writer.prepare("PRAGMA user_version").get()?.user_version).toBe(floor);
        expect(store.getKv(intent)).toEqual(pair);
        expect(disk()).toEqual(before);
        if (abort) throw new Error("abort candidate floor and intent together");
      });
    }

    await withWriter((store) => {
      if (collection) {
        store.ensureLogOpen();
        store.appendEvent(file, {
          threadId: "t", orderId: "o", host: "h", at: 100, eventId: "fixture-collection",
          event: { type: "order.created", order, decision, collectionPolicy: policy },
        });
      }
      store.durably(() => store.setKv(hint, pair));
    });
    expect(disk()).toMatchObject({ version: prior, hint: JSON.stringify(pair), intent: undefined, collection: collection ? ["fixture-collection"] : [] });
    // Merely writing a marker does not exclude a predecessor. It can still open and run.
    await withWriter((store) => {
      const before = disk();
      expect(() => promote(store, before, true)).toThrow("abort candidate floor and intent together");
      expect(disk()).toEqual(before);
    });
    // Rollback preserved the earlier floor. Only the committed pair changes the next startup.
    await withWriter((store) => {
      promote(store, disk());
      expect(disk()).toMatchObject({ version: floor, intent: JSON.stringify(pair) });
    });
    const committed = disk();
    expect(committed).toMatchObject({ version: floor, intent: JSON.stringify(pair), collection: collection ? ["fixture-collection"] : [] });
    await expect(runDaemon(opts).then(async (unexpected) => unexpected.stop())).rejects.toThrow(/newer than this cafe/);
    expect(() => new Store(home, { migrate: false }).close()).toThrow(/newer than this cafe/);
    expect(disk()).toEqual(committed);
    expect(existsSync(join(home, "daemon.lock"))).toBe(false);
    const release = acquireWriterLease(home);
    try { expect(release).toBeTypeOf("function"); } finally { release?.(); }
  });
});
