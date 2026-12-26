import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { afterEach } from "vitest";
import { CafeClient, keepAlive, type OrderHandle } from "@cafe/protocol/client";
import type { AgentIdentity, ThreadEnvelope } from "@cafe/protocol";
import { runDaemon, type Running, type RunOptions } from "@cafe/daemon";
import { Store } from "../packages/daemon/src/store.ts";

/**
 * A cleanup stack that runs after each test, last in first out (#319 v10 D1: 130 files each wrote
 * this by hand). Call it at module or `describe` level.
 */
export function useCleanup(): Array<() => unknown> {
  const stack: Array<() => unknown> = [];
  afterEach(async () => {
    while (stack.length) await stack.pop()!();
  });
  return stack;
}

/** A scratch directory removed by `cleanup` after the test. */
export function tempDir(cleanup: Array<() => unknown>, prefix = "cafe-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// #235: a single scale lets an unusually slow box enlarge every timer at once.
const TIME_SCALE = Math.max(1, Number(process.env.CAFE_TEST_TIME_SCALE) || 1);
const scaled = (ms: number) => Math.round(ms * TIME_SCALE);
/**
 * The test daemons' default timers (#319 T2). The lease and deadline timers are generous: they only
 * fire when something is broken, and a test that is not about them must not fail because a busy
 * machine (load 40-100) stretched a cross-Host trip past a sub-second lease. A passing test that
 * is not about them never waits for them, so a long value costs nothing. The ack lease is 8 s; the
 * post-ack lease is heartbeat × HEARTBEAT_MISSES = 6 s; a broadcast with a silent target closes
 * after 8 s.
 *
 * A test that waits for one of these timers (no ack, lost, deadline, broadcast expiry, or a
 * redelivery retried on the ack interval) sets the short value in its own timing, e.g.
 * `{ ...FAST, ackTimeoutMs: SHORT.ackTimeoutMs }`, with a comment. The reconnect timers stay short:
 * they only make a reconnect come sooner.
 */
export const FAST = { ackTimeoutMs: scaled(8000), heartbeatIntervalMs: scaled(2000), broadcastDeadlineMs: scaled(8000), reconnectMinMs: scaled(50), reconnectMaxMs: scaled(200) };
/** The old sub-second timers, for the tests that check those timers expire. */
export const SHORT = { ackTimeoutMs: scaled(300), heartbeatIntervalMs: scaled(200), broadcastDeadlineMs: scaled(800) };

export async function startDaemon(host: string, opts: Partial<RunOptions> & { config?: Record<string, unknown> } = {}): Promise<Running & { home: string; addr: string }> {
  // A caller may supply its own home (e.g. a TLS test that pre-seeds certs); otherwise a scratch
  // home is created, which the returned stop() removes.
  const supplied = opts.home;
  const home = supplied ?? mkdtempSync(join(tmpdir(), `cafe-${host}-`));
  // Tests default to plaintext transport (the production default is TLS): a fixed TLS port would
  // collide across dozens of parallel test daemons. The TLS suites opt in with an explicit
  // `security` block.
  const config = { security: { mode: "plaintext" }, ...opts.config };
  writeFileSync(join(home, "config.yml"), stringify({ host, token: "t0k", port: 0, advertise: "127.0.0.1", ...(opts.mode ? { mode: opts.mode } : {}), ...config }));
  const r = await runDaemon({ home, timing: FAST, log: () => {}, noSupervisor: true, webDist: join(home, "no-web"), ...opts });
  const addr = `127.0.0.1:${r.server.port}`;
  const stop = r.stop;
  let stopped: Promise<void> | undefined;
  return Object.assign(r, {
    home,
    addr,
    // Only a scratch home this helper created is removed here; a caller-supplied home is theirs.
    stop: () => (stopped ??= (async () => {
      await stop();
      if (!supplied) rmSync(home, { recursive: true, force: true });
    })()),
  });
}

export function identity(name: string, extra: Partial<AgentIdentity> = {}): AgentIdentity {
  return { name, description: "", tags: [], scope: [], role: "barista", concurrency: 1, mode: "headless", cwd: "/tmp",
    // A terminal session always names its process; this test's own stands for it.
    ...(extra.mode === "tui" ? { pid: process.pid } : {}), ...extra };
}

/** A scripted Barista. `behave` decides what to do with each Order. */
export async function barista(
  addr: string,
  id: AgentIdentity,
  behave: (h: OrderHandle) => Promise<void> = async (h) => {
    await h.ack();
    await h.reply(`${id.name} says: ${h.order.body}`);
  },
) {
  const c = new CafeClient({ daemon: addr });
  // Keep the Order alive while `behave` runs: the daemon arms its lease on ack (heartbeat ×
  // HEARTBEAT_MISSES), so a slow scripted Barista would otherwise be declared lost before it
  // replies. Beat at the SHORT interval so a test daemon on SHORT timers is covered too.
  // Heartbeats before ack are ignored.
  c.onOrder((h) => {
    const stopBeat = keepAlive(h, SHORT.heartbeatIntervalMs);
    void behave(h)
      .catch(() => {})
      .finally(stopBeat);
  });
  // As the Pi/OMP extension does: a session that takes start permissions (#410) announces its
  // unsettled grants on every registration (#422 reads "announced since start" as reconnected).
  if (id.toolFeatures?.includes("order-start")) c.manageTaskGrants(() => []);
  const rec = await c.connect(id);
  return { client: c, rec: rec! };
}

export async function customer(addr: string) {
  const c = new CafeClient({ daemon: addr });
  await c.connect();
  return c;
}

/** Collect thread events until `order.closed`. 12 s, not 5 s: under a full parallel
 * run the fake Codex/Claude processes can be slow to start and 5 s flaked.
 *
 * Pass `orderId` for a follow-up: the `ask()` response can beat the WebSocket
 * broadcast of the new `order.created`, and without the id the helper would
 * treat the previous turn's close as this turn's end (#6). */
export function untilClosed(
  c: CafeClient,
  threadId: string,
  orderIdOrTimeout?: string | number,
  timeoutMs = 12_000,
): Promise<ThreadEnvelope[]> {
  const orderId = typeof orderIdOrTimeout === "string" ? orderIdOrTimeout : undefined;
  if (typeof orderIdOrTimeout === "number") timeoutMs = orderIdOrTimeout;
  return new Promise((resolve, reject) => {
    // Start from what the client already saw: a fast Barista can close the
    // Thread between `ask()` resolving and this listener being attached.
    const all = c.recentEvents(threadId);
    const turnStart = orderId
      ? all.findIndex((e) => e.event.type === "order.created" && e.orderId === orderId)
      : all.map((e) => e.event.type).lastIndexOf("order.created");
    // With an orderId that has not arrived yet, collect nothing from older turns.
    const events = turnStart >= 0 ? all.slice(turnStart) : [];
    const done = (env: ThreadEnvelope) => env.event.type === "order.closed" && (!orderId || env.orderId === orderId);
    const seen = new Set(events.map((e) => e.eventId));
    if (events.some(done)) return resolve(events);
    const t = setTimeout(() => reject(new Error(`thread ${threadId} not closed; got ${events.map((e) => e.event.type).join(",")}`)), timeoutMs);
    const off = c.onThreadEvent((env) => {
      if (env.threadId !== threadId || seen.has(env.eventId)) return;
      seen.add(env.eventId);
      events.push(env);
      if (done(env)) {
        clearTimeout(t);
        off();
        resolve(events);
      }
    });
  });
}

/** The text of the turn's `order.replied` event, if it has one. */
export const replyOf = (events: ThreadEnvelope[]): string | undefined =>
  (events.find((e) => e.event.type === "order.replied")?.event as { text: string } | undefined)?.text;

/** The turn's `order.declined` event, if it declined. */
export const declineOf = (events: ThreadEnvelope[]): { reason: string; unavailable?: boolean } | undefined =>
  events.find((e) => e.event.type === "order.declined")?.event as { reason: string; unavailable?: boolean } | undefined;

/**
 * Poll until true. A predicate that throws (a file the writer has not created yet) counts as "not yet".
 * #319 T2: the default is generous (10 s, under the 20 s per-test timeout): a wait that succeeds
 * returns at once, so the length only costs time when the test is failing anyway. A test that asserts
 * something does NOT happen within a window passes its own short timeout.
 */
export const WAIT_TIMEOUT_MS = scaled(10_000);

/** #235: the default wait grows with CAFE_TEST_TIME_SCALE like the FAST timers. */
export async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = WAIT_TIMEOUT_MS): Promise<void> {
  const start = Date.now();
  let last: unknown;
  for (;;) {
    try {
      if (await fn()) return;
    } catch (err) {
      last = err;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs} ms${last ? ` (last error: ${(last as Error).message ?? String(last)})` : ""}`);
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** `waitFor` with an explicit base timeout and scale (used to test the scaling itself). */
export async function scaledWaitFor(fn: () => boolean | Promise<boolean>, baseMs: number, scale: number): Promise<void> {
  return waitFor(fn, Math.round(baseMs * Math.max(1, scale)));
}

/**
 * Round 96 (#319 v12 §3.7): the daemon's own state (Supervisor, rosters, path grants) lives in the
 * home's cafe.db. Tests that used to read or write the state files go through these, with the same
 * names and JSON shapes the files had. One Store per home, opened on first use.
 */
const stateStores = new Map<string, Store>();
export function stateStore(home: string): Store {
  let store = stateStores.get(home);
  if (!store || store.isClosed) {
    store = new Store(home, { migrate: false });
    stateStores.set(home, store);
  }
  return store;
}

type StateFileName = "baristas.json" | "baristas.runtime.json" | "team-write-scopes.json" | "team-sync.json" | "team-sync.dropped.json" | "team-relocations.json" | "teams.json" | "team-path-grants.json";

export function readState<T = any>(home: string, file: StateFileName): T {
  const s = stateStore(home);
  switch (file) {
    case "baristas.json": return s.state.list("barista_specs") as T;
    case "baristas.runtime.json": return Object.values(s.state.map("barista_runtime")) as T;
    case "team-write-scopes.json": return s.state.list("team_write_scopes") as T;
    case "team-sync.json": return s.state.map("team_sync") as T;
    case "team-sync.dropped.json": return s.state.dropped() as T;
    case "team-relocations.json": {
      const pending = s.getKv("teamRelocationPending");
      return { relocatedRoots: s.state.map("team_relocated_roots"), ...(pending ? { pending } : {}) } as T;
    }
    case "teams.json": return Object.values(s.state.map("team_rosters")) as T;
    case "team-path-grants.json": return s.state.list("team_path_grants") as T;
  }
}

/** Whether a state that used to be a file has ever been written (the file existed). */
export function hasState(home: string, file: StateFileName): boolean {
  const s = stateStore(home);
  if (file === "team-write-scopes.json") return s.getKv("rosterWriteScopesBootstrapped") === true;
  if (file === "teams.json") return s.getKv("rosterBookLoaded") === true;
  const value = readState(home, file);
  return Array.isArray(value) ? value.length > 0 : Object.keys(value as object).length > 0;
}

export function writeState(home: string, file: StateFileName, value: unknown): void {
  const s = stateStore(home);
  s.durably(() => {
    switch (file) {
      case "baristas.json": return s.state.replaceList("barista_specs", value as unknown[]);
      case "baristas.runtime.json": return s.state.replaceMap("barista_runtime", Object.fromEntries((value as Array<{ pid: number }>).map((e) => [String(e.pid), e])));
      case "team-write-scopes.json": s.state.replaceList("team_write_scopes", value as unknown[]); return s.setKv("rosterWriteScopesBootstrapped", true);
      case "team-sync.json": return s.state.replaceMap("team_sync", value as Record<string, unknown>);
      case "team-sync.dropped.json": for (const e of value as Array<{ at: number; state: unknown }>) s.state.appendDropped(e.at, e.state); return;
      case "team-relocations.json": {
        const v = value as { relocatedRoots: Record<string, unknown>; pending?: unknown };
        s.state.replaceMap("team_relocated_roots", v.relocatedRoots);
        return v.pending ? s.setKv("teamRelocationPending", v.pending) : s.deleteKv("teamRelocationPending");
      }
      case "teams.json": s.state.replaceMap("team_rosters", Object.fromEntries((value as Array<{ host: string; team: string; channel: string }>).map((r) => [`${r.host}/${r.team}/${r.channel}`, r]))); return s.setKv("rosterBookLoaded", true);
      case "team-path-grants.json": return s.state.replaceList("team_path_grants", value as unknown[]);
    }
  });
}
