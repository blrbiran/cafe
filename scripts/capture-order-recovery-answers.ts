#!/usr/bin/env node
/**
 * Phase 3 (#319) control arm: freeze what `recover()` decides today.
 *
 * The OrderCore rework replaces the live delivery machine and the recovery replay with one
 * reducer. Before deleting the old replay, capture its answers for a set of adversarial journals;
 * after the rework the same scenarios are replayed and must produce the same answers.
 *
 * Do **not** re-record this fixture to make a failing test pass. A diff is a behaviour change in
 * the new implementation. Re-record only when the change is deliberate, and say so in the commit.
 *
 *   node scripts/capture-order-recovery-answers.ts            # writes tests/fixtures/order-recovery-answers.json
 *   node scripts/capture-order-recovery-answers.ts --print    # prints instead of writing
 *
 * Wall-clock fields are normalized: `lastProgressAt` becomes `"now"` when recovery just set it,
 * otherwise its offset from `createdAt`; `deadlineAt` is recorded relative to the progress base.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";
import { CafeConfig } from "../packages/daemon/src/config.ts";
import { Daemon } from "../packages/daemon/src/daemon.ts";
import { Store } from "../packages/daemon/src/store.ts";

// The journal's absolute clock is this run's start. Every captured answer is *relative* to it
// (`lastProgress`/`deadlineFromCreated`/`hardDeadlineFromCreated`), so the fixture is stable across
// runs while still exercising the real "restart sets lastProgressAt = Date.now()" rule.
const at = Date.now();
const host = "h1";
const from = { id: "cli:owner", address: "cli@h1", host };

type Seed = { seq: number };
const nextEvent = (seed: Seed, threadId: string, orderId: string, event: Record<string, unknown>, extra: Partial<ThreadEnvelope> = {}): ThreadEnvelope =>
  ({ eventId: `${threadId}-e${++seed.seq}`, threadId, orderId, host, at: at + seed.seq, event, ...extra } as unknown as ThreadEnvelope);

const order = (threadId: string, orderId: string, turn = 1, extra: Record<string, unknown> = {}) => ({
  orderId, threadId, kind: "order" as const, from, body: `body-${orderId}`, createdAt: at, turn, chain: [], depth: 0, history: [], ...extra,
});
const routed = (targets: string[], mode = "unicast", extra: Record<string, unknown> = {}) =>
  ({ type: "order.routed", decision: { targets, mode, reason: "test route", router: "rules", candidates: [], ...extra } });
const assigned = (agentId: string, assignmentId: string) =>
  ({ type: "order.assigned", assignment: { assignmentId, targetAgentId: agentId, targetHostId: "hid-1", bodyHash: "0".repeat(64) } });
const delivered = (agentId: string, assignmentId: string) => ({ type: "order.delivered", agentId, assignmentId });
const acked = (agentId: string, assignmentId: string) => ({ type: "order.acked", agentId, assignmentId });

export interface RecoveryScenario {
  name: string;
  /** Events in append order. */
  events: ThreadEnvelope[];
  /** The persisted meta row recovery starts from (orderId may be stale on purpose). */
  meta: Partial<ThreadMeta> & { threadId: string; orderId: string; status?: ThreadMeta["status"] };
}

function metaFor(s: RecoveryScenario, file: string): ThreadMeta {
  const created = s.events.find((e) => e.event.type === "order.created" || e.event.type === "order.replaced")!;
  const body = created.event.type === "order.created" || created.event.type === "order.replaced" ? created.event.order : order(s.meta.threadId, s.meta.orderId);
  const base: ThreadMeta = {
    threadId: s.meta.threadId,
    orderId: s.meta.orderId,
    kind: body.kind,
    from: body.from,
    targets: [],
    status: s.meta.status ?? "working",
    summary: s.meta.threadId,
    summaryTurn: 1,
    createdAt: at,
    file,
    turns: 1,
    replies: [],
    declines: [],
  };
  // The scenario may override the row on purpose (a stale orderId after a committed replacement);
  // identity and file stay fixed.
  return Object.assign(base, s.meta, { threadId: s.meta.threadId, orderId: s.meta.orderId, file });
}

export function scenarios(): RecoveryScenario[] {
  const S: RecoveryScenario[] = [];
  let seed: Seed;

  const add = (s: Omit<RecoveryScenario, "events"> & { events: (mk: (threadId: string, orderId: string, event: Record<string, unknown>, extra?: Partial<ThreadEnvelope>) => ThreadEnvelope) => RecoveryScenario["events"] }) => {
    const mk = (threadId: string, orderId: string, event: Record<string, unknown>, extra?: Partial<ThreadEnvelope>) => nextEvent(seed, threadId, orderId, event, extra);
    S.push({ name: s.name, meta: s.meta, events: s.events(mk) });
  };

  // 1. A clarification (needsHuman) Order: recovery closes it done without any routed event.
  seed = { seq: 0 };
  add({ name: "needs-human-closes-done", meta: { threadId: "t-needs-human", orderId: "o1" },
    events: (mk) => [mk("t-needs-human", "o1", { type: "order.created", order: order("t-needs-human", "o1", 1, { needsHuman: true }) })] });

  // 2. A committed replacement whose meta still points at the previous Order: recovery folds the
  //    new Order's journal and must resume the undelivered replacement target.
  seed = { seq: 0 };
  add({ name: "replaced-undelivered", meta: { threadId: "t-replaced", orderId: "o1" },
    events: (mk) => [
      mk("t-replaced", "o1", { type: "order.created", order: order("t-replaced", "o1") }),
      mk("t-replaced", "o1", routed(["a"])),
      mk("t-replaced", "o2", { type: "order.replaced", previousOrderId: "o1", order: order("t-replaced", "o2", 2), decision: { targets: ["a"], mode: "unicast", reason: "replace", router: "explicit", candidates: [] }, assignments: [{ assignmentId: "a-o2", targetAgentId: "a", targetHostId: "hid-1", bodyHash: "0".repeat(64) }], deadlineAt: at + 60_000 }),
    ] });

  // 3. A decline from an agent that was never a target: recovery records it done, live tracking would ignore it.
  seed = { seq: 0 };
  add({ name: "declined-not-a-target", meta: { threadId: "t-decline-stranger", orderId: "o1" },
    events: (mk) => [
      mk("t-decline-stranger", "o1", { type: "order.created", order: order("t-decline-stranger", "o1") }),
      mk("t-decline-stranger", "o1", routed(["a"])),
      mk("t-decline-stranger", "o1", assigned("a", "as-a-dnt")),
      mk("t-decline-stranger", "o1", delivered("a", "as-a-dnt")),
      mk("t-decline-stranger", "o1", acked("a", "as-a-dnt")),
      mk("t-decline-stranger", "o1", { type: "order.declined", agentId: "b", reason: "not mine" }),
    ] });

  // 4. A failure after a final reply: recovery overwrites done with failed; live keeps done.
  seed = { seq: 0 };
  add({ name: "failed-after-replied", meta: { threadId: "t-fail-after", orderId: "o1" },
    events: (mk) => [
      mk("t-fail-after", "o1", { type: "order.created", order: order("t-fail-after", "o1") }),
      mk("t-fail-after", "o1", routed(["a"])),
      mk("t-fail-after", "o1", assigned("a", "as-a-far")),
      mk("t-fail-after", "o1", delivered("a", "as-a-far")),
      mk("t-fail-after", "o1", acked("a", "as-a-far")),
      mk("t-fail-after", "o1", { type: "order.replied", agentId: "a", assignmentId: "as-a-far", text: "answer", final: true }),
      mk("t-fail-after", "o1", { type: "order.failed", agentId: "a", reason: "late failure" }),
    ] });

  // 5. A final reply whose close never landed: recovery closes done.
  seed = { seq: 0 };
  add({ name: "final-reply-no-close", meta: { threadId: "t-final-noclose", orderId: "o1" },
    events: (mk) => [
      mk("t-final-noclose", "o1", { type: "order.created", order: order("t-final-noclose", "o1") }),
      mk("t-final-noclose", "o1", routed(["a"])),
      mk("t-final-noclose", "o1", assigned("a", "as-a-frn")),
      mk("t-final-noclose", "o1", delivered("a", "as-a-frn")),
      mk("t-final-noclose", "o1", acked("a", "as-a-frn")),
      mk("t-final-noclose", "o1", { type: "order.replied", agentId: "a", assignmentId: "as-a-frn", text: "answer", final: true }),
    ] });

  // 6. An acked target after a restart: recovery gives it a fresh idle window from now.
  seed = { seq: 0 };
  add({ name: "acked-idle-after-restart", meta: { threadId: "t-acked-idle", orderId: "o1" },
    events: (mk) => [
      mk("t-acked-idle", "o1", { type: "order.created", order: order("t-acked-idle", "o1") }),
      mk("t-acked-idle", "o1", routed(["a"])),
      mk("t-acked-idle", "o1", assigned("a", "as-a-air")),
      mk("t-acked-idle", "o1", delivered("a", "as-a-air")),
      mk("t-acked-idle", "o1", acked("a", "as-a-air")),
    ] });

  // 7. Multicast with one final answer and one silent target: recovery does not arm grace.
  seed = { seq: 0 };
  add({ name: "multicast-grace-not-rearmed", meta: { threadId: "t-grace", orderId: "o1" },
    events: (mk) => [
      mk("t-grace", "o1", { type: "order.created", order: order("t-grace", "o1") }),
      mk("t-grace", "o1", routed(["a", "b"], "multicast")),
      mk("t-grace", "o1", assigned("a", "as-a-mgr")),
      mk("t-grace", "o1", assigned("b", "as-b-mgr")),
      mk("t-grace", "o1", delivered("a", "as-a-mgr")),
      mk("t-grace", "o1", delivered("b", "as-b-mgr")),
      mk("t-grace", "o1", acked("a", "as-a-mgr")),
      mk("t-grace", "o1", acked("b", "as-b-mgr")),
      mk("t-grace", "o1", { type: "order.replied", agentId: "a", assignmentId: "as-a-mgr", text: "answer", final: true }),
    ] });

  // 8. collect:all with one final and one skipped decline.
  seed = { seq: 0 };
  add({ name: "collect-all-skip", meta: { threadId: "t-collect", orderId: "o1" },
    events: (mk) => [
      mk("t-collect", "o1", { type: "order.created", order: order("t-collect", "o1", 1, { collect: "all" }) }),
      mk("t-collect", "o1", routed(["a", "b"], "multicast")),
      mk("t-collect", "o1", assigned("a", "as-a-cas")),
      mk("t-collect", "o1", assigned("b", "as-b-cas")),
      mk("t-collect", "o1", delivered("a", "as-a-cas")),
      mk("t-collect", "o1", delivered("b", "as-b-cas")),
      mk("t-collect", "o1", acked("a", "as-a-cas")),
      mk("t-collect", "o1", acked("b", "as-b-cas")),
      mk("t-collect", "o1", { type: "order.replied", agentId: "a", assignmentId: "as-a-cas", text: "answer", final: true }),
      mk("t-collect", "o1", { type: "order.declined", agentId: "b", reason: "deadline", skipped: true, unavailable: true }),
    ] });

  // 9. A clarification answer Thread: recovery has no recipient-host filter, live tracking does.
  seed = { seq: 0 };
  const recipient = { id: "a", address: "a@h1", host: "h1" };
  add({ name: "clarification-foreign-ack", meta: { threadId: "t-clarify", orderId: "o1" },
    events: (mk) => [
      mk("t-clarify", "o1", { type: "order.created", order: order("t-clarify", "o1", 1, { clarificationRecipient: recipient }) }),
      mk("t-clarify", "o1", routed(["a"])),
      mk("t-clarify", "o1", assigned("a", "as-a-cfa")),
      mk("t-clarify", "o1", delivered("a", "as-a-cfa")),
      // An ack that claims to come from another Host: live tracking rejects it for a clarification.
      mk("t-clarify", "o1", acked("a", "as-a-cfa"), { host: "h2" }),
    ] });

  // 10. Created but never routed: recovery fails it with an explicit reason and closes failed.
  seed = { seq: 0 };
  add({ name: "created-no-routed", meta: { threadId: "t-no-routed", orderId: "o1" },
    events: (mk) => [mk("t-no-routed", "o1", { type: "order.created", order: order("t-no-routed", "o1") })] });

  // 11. A notice Order answered before its deadline: it closes done.
  seed = { seq: 0 };
  add({ name: "notice-answered", meta: { threadId: "t-notice", orderId: "o1" },
    events: (mk) => [
      mk("t-notice", "o1", { type: "order.created", order: order("t-notice", "o1", 1, { kind: "notice" }) }),
      mk("t-notice", "o1", routed(["a"])),
      mk("t-notice", "o1", assigned("a", "as-a-not")),
      mk("t-notice", "o1", delivered("a", "as-a-not")),
      mk("t-notice", "o1", acked("a", "as-a-not")),
    ] });

  return S;
}

/**
 * Normalize one recovered tracking entry, independent of where the state lives.
 *
 * `armDeadline` derives an Order's deadline from one of two bases: a unicast window counts idly
 * from `lastProgressAt`, everything else counts from `createdAt`. Record the deadline relative to
 * the base the rule actually used; relative to the other base it would carry the setup-time jitter.
 */
function snapshotTracking(t: Record<string, unknown>, createdAt: number, now: number): unknown {
  const state = (t.state as Record<string, unknown> | undefined) ?? t;
  const targets = state.targets as Map<string, string>;
  const timers = t.timers as Map<string, unknown> | undefined;
  const lastProgressAt = state.lastProgressAt as number | undefined;
  const deadlineAt = state.deadlineAt as number | undefined;
  const decision = state.decision as { mode?: string } | undefined;
  const orderKind = (state.order as { kind?: string } | undefined)?.kind;
  // `armDeadline` measures a notice from `createdAt` even on a unicast route.
  const unicast = decision?.mode === "unicast" && orderKind !== "notice";
  const deadlineBase = unicast ? (lastProgressAt ?? createdAt) : createdAt;
  return {
    targets: [...targets.entries()].sort(([a], [b]) => a.localeCompare(b)),
    candidates: [...(state.candidates as string[])],
    replied: state.replied,
    status: state.status,
    lastProgress: lastProgressAt === undefined ? null : Math.abs(lastProgressAt - now) < 5_000 ? "now" : lastProgressAt - createdAt,
    /** Which clock armDeadline measured from; the paired value below is exact only for that base. */
    deadlineFrom: unicast ? "progress" : "created",
    deadlineMs: deadlineAt === undefined ? null : deadlineAt - deadlineBase,
    hardDeadlineFromCreated: state.hardDeadlineAt === undefined ? null : (state.hardDeadlineAt as number) - createdAt,
    timers: timers ? [...timers.keys()].sort() : [],
    deadlineTimer: Boolean((state.deadline ?? t.deadline) ?? false),
    graceTimer: Boolean((state.grace ?? t.grace) ?? false),
  };
}

export interface RecoveryAnswer {
  /** Per recovered Order: the normalized tracking state. */
  tracking: Record<string, unknown>;
  /** Events recovery appended (types and human-relevant fields only). */
  appended: Array<Record<string, unknown>>;
  /** The persisted meta status after recovery. */
  metaStatus: string | undefined;
}

export function capture(): Record<string, RecoveryAnswer> {
  const dir = mkdtempSync(join(tmpdir(), "cafe-recovery-answers-"));
  const home = join(dir, "home");
  const store = new Store(home);
  // Every scenario shares the fixed clock and the same `o1`/`o2` names; `tracking` is keyed by
  // orderId, so an un-namespaced run would have later recoveries overwrite earlier entries.
  // Prefix Order IDs with the scenario's Thread ID, which is already unique.
  const scoped = scenarios().map((s) => ({
    ...s,
    meta: { ...s.meta, orderId: `${s.meta.threadId}:${s.meta.orderId}` },
    events: s.events.map((env) => {
      const orderId = `${env.threadId}:${env.orderId}`;
      const event = env.event;
      if (event.type === "order.created") return { ...env, orderId, event: { ...event, order: { ...event.order, orderId } } };
      if (event.type === "order.replaced") return { ...env, orderId, event: { ...event, previousOrderId: `${env.threadId}:${event.previousOrderId}`, order: { ...event.order, orderId } } };
      return { ...env, orderId };
    }),
  }));
  for (const s of scoped) {
    const file = store.threadFile(s.meta.threadId, at);
    for (const env of s.events) store.appendEvent(file, env);
    store.putThread(metaFor(s, file));
  }
  store.close();

  const daemon = new Daemon({
    config: CafeConfig.parse({ host, mode: "root", security: { mode: "plaintext" } }),
    home,
    log: () => {},
  });
  const appended: Record<string, Array<Record<string, unknown>>> = {};
  const onThread = (env: ThreadEnvelope) => {
    const s = scoped.find((x) => x.meta.threadId === env.threadId);
    if (!s) return;
    (appended[s.name] ??= []).push({ type: env.event.type, ...( "status" in env.event ? { status: (env.event as { status: unknown }).status } : {}), ...( "reason" in env.event ? { reason: (env.event as { reason: unknown }).reason } : {}) });
  };
  daemon.on("thread", onThread);
  daemon.recover();
  daemon.off("thread", onThread);
  const nowAfter = Date.now();

  const out: Record<string, RecoveryAnswer> = {};
  for (const s of scoped) {
    const tracking: Record<string, unknown> = {};
    for (const [orderId, t] of (daemon as unknown as { tracking: Map<string, Record<string, unknown>> }).tracking) {
      if (s.events.some((e) => e.orderId === orderId)) tracking[orderId] = snapshotTracking(t, at, nowAfter);
    }
    out[s.name] = {
      tracking,
      appended: appended[s.name] ?? [],
      metaStatus: daemon.store.threads.get(s.meta.threadId)?.status,
    };
  }
  daemon.stop();
  rmSync(dir, { recursive: true, force: true });
  return out;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const answers = capture();
  const text = `${JSON.stringify(answers, null, 2)}\n`;
  if (process.argv.includes("--print")) process.stdout.write(text);
  else {
    writeFileSync(join(import.meta.dirname, "..", "tests", "fixtures", "order-recovery-answers.json"), text);
    process.stdout.write(`wrote ${Object.keys(answers).length} scenario answers\n`);
  }
}
