import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ThreadMeta } from "@cafe/protocol";
import { tempDir, useCleanup } from "./helpers.ts";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { SCHEMA_VERSION, Store } from "../packages/daemon/src/store.ts";
import { acquireWriterLease } from "../packages/daemon/src/writer-lease.ts";
import { openStore } from "./harness/store.ts";
import { schemaShape, toBridgeHome, type SchemaShape } from "./harness/schema.ts";

/** The structure the published cafe 0.2.0 gives a Home, new or updated from 0.1.5. */
const released = JSON.parse(readFileSync(new URL("./fixtures/schema-0.2.0.json", import.meta.url), "utf8")) as SchemaShape;

/**
 * The schema is created whole and only moves forward: a Home cafe 0.2.0 left (14) is finished once by the
 * daemon; an older or a newer one is refused with its content untouched.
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

const setVersion = (home: string, v: number) => {
  const db = new DatabaseSync(join(home, "cafe.db"));
  try { db.exec(`PRAGMA user_version = ${v}`); } finally { db.close(); }
};

const kv = (home: string): Record<string, unknown> => {
  const db = new DatabaseSync(join(home, "cafe.db"), { readOnly: true });
  try { return Object.fromEntries((db.prepare("SELECT key, value FROM kv").all() as Array<{ key: string; value: string }>).map((r) => [r.key, JSON.parse(r.value)])); } finally { db.close(); }
};
const digest = (home: string) => createHash("sha256").update(readFileSync(join(home, "cafe.db"))).digest("hex");
const codeOf = (fn: () => unknown): string | undefined => {
  try { fn(); } catch (error) { return (error as { code?: string }).code; }
  return undefined;
};

describe("a new Home", () => {
  it.each([true, false])("has the structure cafe 0.2.0 gave one, minus what only old data needed (daemon: %s)", (migrate) => {
    const home = tempDir(cleanup, "cafe-schema-new-");
    new Store(home, { migrate }).close();
    const { journal_export: _gone, ...tables } = released.tables;
    expect(schemaShape(home)).toEqual({ ...released, tables });
    expect(version(home)).toBe(SCHEMA_VERSION);
    expect(kv(home)).toEqual({ logId: expect.stringMatching(/^[0-9a-f]{32}$/), journalMirrorRowid: 0, searchRowid: 0 });
  });

  it("is not reported as updated, and its next open changes nothing", () => {
    const home = tempDir(cleanup, "cafe-schema-again-");
    const first = openStore(home);
    expect(first.schemaStatus()).toEqual({ version: SCHEMA_VERSION, from: 0, migrated: false, target: SCHEMA_VERSION });
    first.close();
    const again = new Store(home, { migrate: true });
    expect(again.schemaStatus()).toEqual({ version: SCHEMA_VERSION, from: SCHEMA_VERSION, migrated: false, target: SCHEMA_VERSION });
    again.close();
  });
});

describe("a Home cafe 0.2.0 left", () => {
  it("is finished once by the daemon and keeps its content", () => {
    const { home } = homeWithThread("cafe-bridge-");
    toBridgeHome(home);
    const store = new Store(home, { migrate: true });
    expect(store.schemaStatus()).toEqual({ version: SCHEMA_VERSION, from: 14, migrated: true, target: SCHEMA_VERSION });
    expect(store.threads.get("t")).toMatchObject({ orderId: "o" });
    store.close();
    const fresh = tempDir(cleanup, "cafe-bridge-fresh-");
    openStore(fresh).close();
    expect(schemaShape(home)).toEqual(schemaShape(fresh));
    expect(Object.keys(kv(home)).filter((k) => /^(stateFile:|journalMirror$|participantsPruned|originAppliedBuilt|followupAtClose)/.test(k))).toEqual([]);
  });

  // v4-32 (#311): nothing that is stopped today may start after the update.
  it("stores old team states in today's form", () => {
    const { home } = homeWithThread("cafe-bridge-team-");
    const spec = { name: "x", members: [{ name: "run" }, { name: "idle" }, { name: "missing" }, { name: "safety" }, { name: "term", mode: "tui" }] };
    const old = {
      spec, rosterDir: "/r", rosterRootId: "id", committedHash: "h", pendingSpec: { name: "x", members: [{ name: "added" }] },
      members: { run: { launchHash: "1", wanted: true }, idle: { launchHash: "2", wanted: false }, safety: { launchHash: "3", wanted: false, restartWanted: true } },
    };
    const current = { version: 2, spec, rosterDir: "/n", members: { idle: { launchHash: "2" } }, stopped: ["run"] };
    toBridgeHome(home, `INSERT INTO state_team_sync(key, value) VALUES ('/r', '${JSON.stringify(old)}'), ('/n', '${JSON.stringify(current)}');`);
    const store = new Store(home, { migrate: true });
    const states = store.state.map<Record<string, unknown>>("team_sync");
    store.close();
    expect(Object.keys(states)).toEqual(["/r", "/n"]);
    expect(states["/r"]).toEqual({
      ...old, members: { run: { launchHash: "1" }, idle: { launchHash: "2" }, safety: { launchHash: "3" } },
      stopped: ["idle", "missing", "added"], held: ["safety"],
    });
    expect(states["/n"]).toEqual(current);
  });

  it("is copied before the first start of this release changes it, and not again on the next start", async () => {
    const { home } = homeWithThread("cafe-bridge-copy-");
    writeFileSync(join(home, "config.yml"), "host: h\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
    toBridgeHome(home);
    const logs: string[] = [];
    const run = async () => (await runDaemon({ home, bind: "127.0.0.1", port: 0, noSupervisor: true, version: "0.3.0", log: (m) => logs.push(m) })).stop();
    await run();
    const copies = readdirSync(join(home, "backups"));
    expect(copies).toEqual(["0.3.0-pre-update"]);
    expect(version(join(home, "backups", copies[0]!))).toBe(14);
    expect(logs.filter((m) => m.includes(join(home, "backups", copies[0]!)))).toHaveLength(1);
    await run();
    expect(readdirSync(join(home, "backups"))).toEqual(copies);
  });

  it("says where the copy is even when the start fails afterwards", async () => {
    const { home } = homeWithThread("cafe-bridge-busy-");
    const taken = createServer().listen(0, "127.0.0.1");
    await once(taken, "listening");
    try {
      writeFileSync(join(home, "config.yml"), "host: h\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
      toBridgeHome(home);
      const logs: string[] = [];
      await expect(runDaemon({ home, bind: "127.0.0.1", port: (taken.address() as AddressInfo).port, noSupervisor: true, version: "0.3.0", log: (m) => logs.push(m) })).rejects.toThrow();
      expect(logs.join("\n")).toContain(join(home, "backups", "0.3.0-pre-update"));
    } finally {
      taken.close();
    }
  });

  it("is left to the daemon by everything else, and changes nothing when the copy cannot be made", async () => {
    const { home } = homeWithThread("cafe-bridge-shared-");
    writeFileSync(join(home, "config.yml"), "host: h\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
    toBridgeHome(home);
    const before = digest(home);
    expect(() => new Store(home, { migrate: false })).toThrow(/next: cafe daemon restart/);
    expect(codeOf(() => new Store(home, { migrate: false }))).toBe("schema_too_old");
    writeFileSync(join(home, "backups"), "in the way");
    await expect(runDaemon({ home, bind: "127.0.0.1", port: 0, noSupervisor: true, version: "0.3.0", log: () => {} })).rejects.toThrow();
    expect(digest(home)).toBe(before);
  });

  it.each([
    ["a state file it had not moved", "DELETE FROM kv WHERE key = 'stateFile:teams.json';", /not finished updating this Home \(teams\.json\)[^]*0\.2\.0/],
    ["a state file it could not read", `UPDATE kv SET value = '"corrupt:bad scopes"' WHERE key = 'stateFile:team-write-scopes.json';`, /could not read team-write-scopes\.json \(bad scopes\)[^]*next: correct/],
    ["a state file whose fault takes several lines", `UPDATE kv SET value = '"corrupt:bad\\n{"' WHERE key = 'stateFile:teams.json';`, /^cafe 0\.2\.0 could not read teams\.json \(bad \{\).*\nnext: correct[^\n]*$/],
    ["follow-up outcomes it had not corrected", "DELETE FROM kv WHERE key = 'followupAtClose';", /earlier conversations/],
    ["conversations it had not taken in", "DELETE FROM kv WHERE key = 'journalMirror';", /earlier conversations/],
  ])("is refused unchanged when 0.2.0 left %s", (_what, sql, message) => {
    const { home } = homeWithThread("cafe-bridge-unfinished-");
    toBridgeHome(home, sql);
    const before = digest(home);
    expect(() => new Store(home, { migrate: true })).toThrow(message);
    expect(codeOf(() => new Store(home, { migrate: true }))).toBe("bridge_unfinished");
    expect(digest(home)).toBe(before);
  });
});

describe("a Home this release cannot use", () => {
  it.each([0, 1, 4, 13])("at schema %i is refused unchanged, naming the way through 0.2.0", (at) => {
    const { home } = homeWithThread("cafe-schema-old-");
    setVersion(home, at);
    const before = digest(home);
    for (const migrate of [true, false]) {
      expect(() => new Store(home, { migrate })).toThrow(/before 0\.2\.0[^]*next: install cafe 0\.2\.0/);
      expect(codeOf(() => new Store(home, { migrate }))).toBe("schema_too_old");
    }
    expect(digest(home)).toBe(before);
  });

  it("from a newer cafe is refused", () => {
    const { home } = homeWithThread("cafe-schema-above-");
    setVersion(home, SCHEMA_VERSION + 1);
    expect(() => openStore(home)).toThrow(/newer than this cafe/);
    expect(codeOf(() => openStore(home))).toBe("schema_too_new");
  });
});

describe("stop-era state maps (#410/#401)", () => {
  const record = { threadId: "t", orderId: "o", requestedAt: 1, requestedBy: "cli:t", operationId: "op" };

  it("keeps the first stop record", () => {
    const { home } = homeWithThread("cafe-stop-first-");
    const store = openStore(home);
    try {
      expect(store.recordTaskStop("t\u0000o", record)).toEqual(record);
      expect(store.recordTaskStop("t\u0000o", { ...record, operationId: "other" })).toEqual(record);
    } finally {
      store.close();
    }
    const again = openStore(home);
    try { expect(again.taskStops()).toEqual({ "t\u0000o": record }); } finally { again.close(); }
  });

  it("stops a task through a Store that never created the stop table", () => {
    const { home } = homeWithThread("cafe-stop-old-");
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec("DROP TABLE IF EXISTS state_task_stops"); } finally { db.close(); }
    const store = new Store(home, { migrate: false });
    try {
      expect(store.taskStops()).toEqual({});
      store.markTaskStopApplied("t\u0000o");
      expect(store.recordTaskStop("t\u0000o", record)).toEqual(record);
      expect(store.taskStops()).toEqual({ "t\u0000o": record });
    } finally {
      store.close();
    }
  });

  it("reads and writes withdrawals through a Store that never created their tables", () => {
    const { home } = homeWithThread("cafe-withdraw-old-");
    const db = new DatabaseSync(join(home, "cafe.db"));
    try { db.exec("DROP TABLE IF EXISTS state_withdrawn_orders; DROP TABLE IF EXISTS state_withdrawal_outbox"); } finally { db.close(); }
    const store = new Store(home, { migrate: false });
    try {
      expect(store.withdrawnOrders()).toEqual({});
      expect(store.withdrawalOutbox()).toEqual([]);
      store.withdrawalDelivered("T", "h");
      store.durably(() => store.queueWithdrawal({ threadId: "T", orderIds: ["o"], hosts: ["h"], queuedAt: 1 }));
      expect(store.withdrawalOutbox()).toEqual([{ threadId: "T", orderIds: ["o"], hosts: ["h"], queuedAt: 1 }]);
      store.recordWithdrawn([{ key: "h\u0000T\u0000o", record: { host: "h", at: 1 } }]);
      expect(store.withdrawnOrders()).toEqual({ "h\u0000T\u0000o": { host: "h", at: 1 } });
      store.withdrawalDelivered("T", "h");
      expect(store.withdrawalOutbox()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("creates a missing state map on the daemon's open", () => {
    const home = tempDir(cleanup, "cafe-state-open-");
    openStore(home).close();
    const raw = new Store(home, { migrate: false });
    (raw as unknown as { db: { exec(sql: string): void } }).db.exec("DROP TABLE IF EXISTS state_task_stops");
    raw.close();
    const store = openStore(home);
    try {
      expect(store.taskStops()).toEqual({});
      store.recordTaskStop("t\0o", { threadId: "t", orderId: "o", requestedAt: 1, requestedBy: "me", operationId: "op" });
      expect(Object.keys(store.taskStops())).toEqual(["t\0o"]);
    } finally {
      store.close();
    }
  });
});

// A synthetic candidate floor proves the writer gate itself (a database above SCHEMA_VERSION is refused).
describe("exact-stop writer gate evidence (#399)", () => {
  it("rejects the predecessor only after atomic promotion", async () => {
    const { home } = homeWithThread("cafe-stop-writer-");
    writeFileSync(join(home, "config.yml"), "host: h\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
    const path = join(home, "cafe.db");
    const hint = "fixture:unfenced-stop";
    const intent = "fixture:fenced-stop";
    const pair = { threadId: "t", orderId: "o" };
    const floor = SCHEMA_VERSION + 1; // Synthetic candidate; current source is the predecessor.
    const prior = SCHEMA_VERSION;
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
      store.durably(() => store.setKv(hint, pair));
    });
    expect(disk()).toMatchObject({ version: prior, hint: JSON.stringify(pair), intent: undefined });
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
    expect(committed).toMatchObject({ version: floor, intent: JSON.stringify(pair) });
    await expect(runDaemon(opts).then(async (unexpected) => unexpected.stop())).rejects.toThrow(/newer than this cafe/);
    expect(() => new Store(home, { migrate: false }).close()).toThrow(/newer than this cafe/);
    expect(disk()).toEqual(committed);
    expect(existsSync(join(home, "daemon.lock"))).toBe(false);
    const release = acquireWriterLease(home);
    try { expect(release).toBeTypeOf("function"); } finally { release?.(); }
  });
});
