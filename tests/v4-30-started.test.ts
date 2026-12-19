import { afterEach, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import type { ThreadMeta } from "@cafe/protocol";
import { declineStartedNote } from "@cafe/protocol";
import { dictFor } from "../packages/web/src/i18n.ts";
import { declineKind, declineStep, outcome, unavailableText } from "../packages/web/src/outcome.ts";
import { barista, customer, identity, startDaemon, untilClosed } from "./helpers.ts";

// v4-30: an operational decline says whether the work began, so the asker knows whether to resend
// or to look at what changed first.
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const f of cleanup.splice(0).reverse()) await f(); });

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");

describe("v4-30 started on an operational decline", () => {
  it("records started on the event and in meta.declines; a topic decline never carries it", async () => {
    const d = await startDaemon("v430", { mode: "root" });
    cleanup.push(d.stop);
    const opts: Record<string, { unavailable?: boolean; started?: boolean }> = {
      "not-started": { unavailable: true, started: false },
      stopped: { unavailable: true, started: true },
      unknown: { unavailable: true },
      topic: { started: true },
    };
    const w = await barista(d.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.decline(`r-${h.order.body}`, opts[h.order.body]);
    });
    cleanup.push(() => w.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const results: Record<string, { event: Record<string, unknown>; meta: Record<string, unknown> }> = {};
    for (const body of Object.keys(opts)) {
      const t = await c.ask({ body, to: "worker" });
      const events = await untilClosed(c, t.threadId, t.orderId);
      const ev = events.find((e) => e.event.type === "order.declined")!.event as unknown as Record<string, unknown>;
      const meta = d.daemon.thread(t.threadId)!.meta.declines[0] as unknown as Record<string, unknown>;
      results[body] = { event: ev, meta };
    }
    expect(results["not-started"]!.event).toMatchObject({ unavailable: true, started: false });
    expect(results["not-started"]!.meta).toMatchObject({ unavailable: true, started: false });
    expect(results["stopped"]!.meta).toMatchObject({ unavailable: true, started: true });
    expect(results["unknown"]!.meta).not.toHaveProperty("started");
    expect(results["topic"]!.event).not.toHaveProperty("started");
    expect(results["topic"]!.meta).not.toHaveProperty("started");
  }, 30_000);

  // r57: the client strips `started` from a topic decline; the daemon must drop it too when a raw
  // peer (an older or foreign client) sends it, or "not started" would read on a "not mine" decline.
  it("the daemon drops started from a topic decline sent by a raw peer", async () => {
    const d = await startDaemon("v430-raw", { mode: "root" });
    cleanup.push(d.stop);
    const w = await barista(d.addr, identity("rawpeer", { description: "works" }), async (h) => {
      await h.ack();
      const req = (w.client as unknown as { req(method: string, params: unknown): Promise<unknown> }).req.bind(w.client);
      await req("order/decline", { orderId: h.order.orderId, threadId: h.order.threadId, reason: "not mine", started: false });
    });
    cleanup.push(() => w.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const t = await c.ask({ body: "q", to: "rawpeer" });
    const events = await untilClosed(c, t.threadId, t.orderId);
    const ev = events.find((e) => e.event.type === "order.declined")!.event as unknown as Record<string, unknown>;
    expect(ev).toMatchObject({ reason: "not mine" });
    expect(ev).not.toHaveProperty("started");
    expect(ev).not.toHaveProperty("unavailable");
    expect(d.daemon.thread(t.threadId)!.meta.declines[0]).not.toHaveProperty("started");
  }, 30_000);

  it("cafe thread adds the next step to a decline that says whether it started", async () => {
    const d = await startDaemon("v430-cli", { mode: "root" });
    cleanup.push(d.stop);
    const w = await barista(d.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.decline("the run was stopped before an answer was produced", { unavailable: true, started: true });
    });
    cleanup.push(() => w.client.close());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());
    const t = await c.ask({ body: "do it", to: "worker" });
    await untilClosed(c, t.threadId, t.orderId);
    // Async: the daemon runs in this process, so a blocking spawn would deadlock it.
    const out = await new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
      const p = spawn(process.execPath, [BIN, "thread", t.threadId], { env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k" } });
      let stdout = "";
      let stderr = "";
      p.stdout.on("data", (x) => (stdout += x));
      p.stderr.on("data", (x) => (stderr += x));
      p.on("close", (status) => done({ status, stdout, stderr }));
    });
    expect(out.status, out.stderr).toBe(0);
    expect(out.stdout).toContain("declined: the run was stopped before an answer was produced (it may have made changes before it stopped: review the thread before sending it again)");
  }, 30_000);

  it("the note reads the same for people and models", () => {
    // Round 161: false is the one strong claim (nothing was done); true only says it may have acted,
    // which stays right for every setter and for records stored when true meant "the turn began".
    expect(declineStartedNote({ unavailable: true, started: false })).toBe(" (nothing was done: send it again or to someone else)");
    expect(declineStartedNote({ unavailable: true, started: true })).toBe(" (it may have made changes before it stopped: review the thread before sending it again)");
    expect(declineStartedNote({ unavailable: true })).toBe("");
    expect(declineStartedNote({ started: true })).toBe("");
  });

  for (const lang of ["zh", "en"] as const) {
    const t = dictFor(lang);
    const names = (ids: string[]) => ids.join(", ");
    it(`${lang}: Web outcome, label and step follow started`, () => {
      expect(unavailableText(t, [{ agentId: "dev", unavailable: true, started: false }], names)).toBe(t.nobodyNotStarted("dev"));
      expect(unavailableText(t, [{ agentId: "dev", unavailable: true, started: false }, { agentId: "rev", unavailable: true, started: true }], names)).toBe(t.nobodyStopped("rev"));
      expect(unavailableText(t, [{ agentId: "dev", unavailable: true }], names)).toBe(t.nobodyUnavailable("dev"));
      expect(declineKind(t, { agentId: "dev", unavailable: true, started: false })).toBe(t.kDeclineNotStarted);
      expect(declineKind(t, { agentId: "dev", unavailable: true, started: true })).toBe(t.kDeclineStopped);
      expect(declineKind(t, { agentId: "dev", unavailable: true })).toBe(t.kDeclineUnavailable);
      expect(declineKind(t, { agentId: "dev" })).toBe(t.kDecline);
      expect(declineStep(t, { agentId: "dev", unavailable: true, started: true }, "dev")).toBe(t.stepDeclinedStopped("dev"));
      expect(declineStep(t, { agentId: "dev", skipped: true }, "dev")).toBe(t.stepSkipped("dev"));
      expect(t.kDeclineNotStarted).toBe(lang === "zh" ? "没动手" : "Nothing done");
      expect(t.kDeclineStopped).toBe(lang === "zh" ? "可能已动手" : "May have acted");
      const meta = {
        threadId: "t1", orderId: "o1", kind: "order", from: { id: "cli:o", address: "cli@solo", host: "solo" }, origin: "human",
        targets: ["dev"], status: "failed", summary: "q", summaryTurn: 1, createdAt: 1, file: "/s/t1.jsonl", turns: 1, replies: [],
        declines: [{ agentId: "dev", reason: "not picked up", at: 5, unavailable: true, started: false }],
      } as unknown as ThreadMeta;
      expect(outcome(t, meta, {}, undefined, 10).text).toBe(t.nobodyNotStarted(meta.declines[0]!.agentId.slice(-6)));
    });
  }
});
