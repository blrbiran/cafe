import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepAlive } from "@cafe/protocol/client";
import { DIALOG_STEER_TEXT, Methods, TeamSpec } from "@cafe/protocol";
import { Peer, RpcError } from "@cafe/protocol/peer";
import type { ThreadEnvelope } from "@cafe/protocol";
import cafe, { describeThreadEvent, formatHistory, isOrderMessage, orderPrompt } from "@cafe/pi-extension";
import { FAST, barista, customer, identity, startDaemon, untilClosed, waitFor, tempDir } from "./helpers.ts";

type Handler = (event: any, ctx: any) => unknown;

/** Minimal stand-in for pi's ExtensionAPI: records handlers, tools and sent messages. */
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const sent: Array<{ message: any; options: any }> = [];
  const api = {
    on(event: string, h: Handler) {
      handlers.set(event, [...(handlers.get(event) ?? []), h]);
      return () => {};
    },
    registerTool(t: any) {
      tools.set(t.name, t);
    },
    registerCommand(name: string, options: any) {
      commands.set(name, options);
    },
    registerMessageRenderer() {},
    sendMessage(message: any, options: any) {
      sent.push({ message, options });
    },
  };
  let idle = true;
  let mode = "rpc";
  const statuses: Array<string | undefined> = [];
  const notices: string[] = [];
  let aborts = 0;
  const ctx = (cwd: string) => ({
    cwd,
    hasUI: true,
    mode,
    isIdle: () => idle,
    abort: () => void aborts++,
    ui: { setStatus: (_k: string, t: string | undefined) => statuses.push(t), confirm: async () => true, notify: (m: string) => void notices.push(m) },
  });
  return {
    api,
    tools,
    commands,
    sent,
    statuses,
    notices,
    aborts: () => aborts,
    setIdle: (v: boolean) => (idle = v),
    setMode: (v: string) => (mode = v),
    async fire(event: string, payload: any, cwd: string) {
      let last: unknown;
      for (const h of handlers.get(event) ?? []) last = await h(payload, ctx(cwd));
      return last;
    },
    has: (event: string) => (handlers.get(event)?.length ?? 0) > 0,
    async runCommand(name: string, args: string, cwd: string) {
      const cmd = commands.get(name);
      if (!cmd) throw new Error(`no command ${name}`);
      return cmd.handler(args, ctx(cwd));
    },
  };
}

const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

/** The CustomMessage pi builds in AgentSession.sendCustomMessage for an extension sendMessage(). */
function asCustom(sent: { message: any }) {
  return { role: "custom", customType: sent.message.customType, content: sent.message.content, display: sent.message.display, details: sent.message.details, timestamp: Date.now() };
}

const cleanup: Array<() => unknown> = [];
let dir: string;
beforeEach(() => {
  process.env.CAFE_HEARTBEAT_MS = "100";
  dir = mkdtempSync(join(tmpdir(), "cafe-ext-"));
  writeFileSync(join(dir, ".cafe"), "name: widgets\ndescription: owns the widget service\ntags: [widgets]\n");
});
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
  rmSync(dir, { recursive: true, force: true });
  delete process.env.CAFE_DAEMON;
  delete process.env.CAFE_INJECT_TIMEOUT_MS;
  delete process.env.CAFE_HEARTBEAT_MS;
  delete process.env.CAFE_HOST_AGENT;
  delete process.env.CAFE_TEAM_DIR;
  delete process.env.CAFE_TEAM_MEMBER;
});

it("shows a shell startup hint when the team roster directory is missing", async () => {
  delete process.env.CAFE_TEAM_DIR;
  const pi = fakePi();
  cafe(pi.api as any);
  await pi.runCommand("cafe-team", "", dir);
  expect(pi.notices.at(-1)).toContain('CAFE_TEAM_DIR="/path/to/roster"');
  expect(pi.notices.at(-1)).toContain("CAFE_TEAM_MEMBER");
  expect(pi.notices.at(-1)).not.toContain("--team-dir");
});

async function setup(digestIntervalMs?: number, timing: Record<string, number> = {}) {
  const custom = Object.keys(timing).length ? { ...FAST, ...timing } : undefined;
  const root = await startDaemon("root", { mode: "root", ...(digestIntervalMs ? { timing: { digestIntervalMs } } : custom ? { timing: custom } : {}) });
  cleanup.push(root.stop);
  process.env.CAFE_DAEMON = root.addr;
  const pi = fakePi();
  cafe(pi.api as any);
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, dir);
  cleanup.push(() => pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir));
  await waitFor(() => root.daemon.registry.all().some((r) => r.address === "widgets#1@root"));
  const c = await customer(root.addr);
  cleanup.push(() => c.close());
  return { root, pi, c };
}

const orders = (pi: ReturnType<typeof fakePi>) => pi.sent.filter((s) => s.message.customType === "cafe-order");

/** Simulate one pi run: agent_start, message_end for each message, agent_end, agent_settled. */
async function run(pi: ReturnType<typeof fakePi>, messages: any[]) {
  await pi.fire("agent_start", { type: "agent_start" }, dir);
  for (const message of messages) await pi.fire("message_end", { type: "message_end", message }, dir);
  await pi.fire("agent_end", { type: "agent_end", messages }, dir);
  await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
}

/** Simulate pi running the run started by the latest injected Order and producing `answer`. */
async function runTurn(pi: ReturnType<typeof fakePi>, answer: string) {
  await run(pi, [asCustom(orders(pi).at(-1)!), assistant(answer)]);
}

describe("pi extension", () => {
  it("registers one serial slot when .cafe requests greater concurrency", async () => {
    writeFileSync(join(dir, ".cafe"), "name: widgets\ndescription: owns the widget service\ntags: [widgets]\nconcurrency: 3\n");
    const { root } = await setup();
    expect(root.daemon.registry.all().find((record) => record.name === "widgets")).toMatchObject({ concurrency: 1 });
  });

  it("serves an Order: inject when idle, reply with the turn's final text", async () => {
    const { pi, c, root } = await setup();
    expect(root.daemon.registry.all().find((r) => r.address === "widgets#1@root")).toMatchObject({ agent: "pi" });
    const res = await c.ask({ body: "how many widgets?" });
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-order"));
    const injected = pi.sent.find((s) => s.message.customType === "cafe-order")!;
    expect(injected.options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(injected.message.content).toContain("how many widgets?");
    const closed = untilClosed(c, res.threadId, res.orderId);
    await runTurn(pi, "42 widgets");
    const events = await closed;
    expect(events.find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "42 widgets", final: true });
  });

  // v4-28 (#297): the r78 probe — evidence beside a tool call, then a short closing line. The reply
  // used to be only "PROBE-DONE"; the evidence never left the member.
  it("replies with the run's earlier evidence and its closing line, not the closing line alone (#297)", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "probe" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    const evidence = "PROBE-EVIDENCE-START\ncommand: node --test tests/r78-pluralize.test.js\nPROBE-EVIDENCE-END";
    await run(pi, [
      asCustom(orders(pi).at(-1)!),
      { role: "assistant", content: [{ type: "text", text: "I'll check git status first." }, { type: "toolCall", id: "t0", name: "bash", arguments: {} }] },
      { role: "assistant", content: [{ type: "text", text: evidence }, { type: "toolCall", id: "t1", name: "bash", arguments: { command: "git status" } }] },
      { role: "toolResult", toolCallId: "t1", content: [{ type: "text", text: "clean" }] },
      assistant("PROBE-DONE"),
    ]);
    const events = await closed;
    const reply = events.find((e) => e.event.type === "order.replied")?.event as { text: string; final: boolean };
    expect(reply).toMatchObject({ final: true, text: `${evidence}\n\nPROBE-DONE` });
  });

  // v4-28 review: a digest (or a note) sent without a wake lands at a turn boundary inside the run; it
  // must not turn the rest of the run's text into "another trigger's" text.
  it("keeps the run's evidence when a digest arrives mid-run without waking it (v4-28)", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "probe" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await run(pi, [
      asCustom(orders(pi).at(-1)!),
      { role: "custom", customType: "cafe-digest", content: "☕ cafe channel #lab digest: 1 changed Thread(s)", details: {} },
      { role: "custom", customType: "cafe-reply", content: "progress", details: { threadId: "01OTHER", orderId: "01O", tier: "note" } },
      { role: "assistant", content: [{ type: "text", text: "Receipt:\ncommit 08efc35, clean tree: 1 fail" }, { type: "toolCall", id: "t3", name: "bash", arguments: {} }] },
      assistant("Done."),
    ]);
    const events = await closed;
    expect(events.find((e) => e.event.type === "order.replied")?.event).toMatchObject({ final: true, text: "Receipt:\ncommit 08efc35, clean tree: 1 fail\n\nDone." });
  });

  it("keeps text written after another Order's wake out of this Order's reply (v4-28)", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "summarize" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await run(pi, [
      asCustom(orders(pi).at(-1)!),
      { role: "custom", customType: "cafe-reply", content: "☕ Delegated child 01OTHER finished (done).", details: { threadId: "01OTHER", orderId: "01OTHERORDER", wake: true } },
      { role: "assistant", content: [{ type: "text", text: "Reporting the other task to its parent:\nall green." }, { type: "toolCall", id: "t2", name: "cafe_reply", arguments: {} }] },
      assistant("Summary: two files changed."),
    ]);
    const events = await closed;
    expect(events.find((e) => e.event.type === "order.replied")?.event).toMatchObject({ final: true, text: "Summary: two files changed." });
  });

  it("submits one final result for the exact active human Order", async () => {
    const { pi, root } = await setup();
    const res = await root.daemon.createOrder({ kind: "order", body: "report on billing", to: "widgets" }, undefined, "e".repeat(64));
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    const submit = (value: string) => pi.tools.get("cafe_reply").execute("result", { text: value, finalResult: true });
    const result = await submit("Billing checked.");
    expect(result.content[0].text).toContain("Report added");
    await expect(submit("A second result")).rejects.toThrow(/already submitted/i);
    await pi.fire("message_end", { type: "message_end", message: assistant("Tool submitted the report.") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    const thread = root.daemon.thread(res.threadId)!;
    expect(thread.events.filter(({ event }) => event.type === "order.replied").map(({ event }) => event)).toMatchObject([
      { final: true, text: "Billing checked." },
    ]);
    expect(await root.daemon.orderResult(res.threadId, res.orderId)).toMatchObject({ reports: [{ text: "Billing checked." }] });
  });

  it("does not submit a second final reply after the first receipt is lost", async () => {
    const { pi, root } = await setup();
    const res = await root.daemon.createOrder({ kind: "order", body: "check billing", to: "widgets" }, undefined, "e".repeat(64));
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    const request = Peer.prototype.request;
    const dropReceipt = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, params, timeoutMs) {
      const response = await request.call(this, method, params, timeoutMs);
      if (method === Methods.orderReply) throw new RpcError("closed", "connection closed");
      return response;
    });
    const submit = () => pi.tools.get("cafe_reply").execute("result", { text: "Billing checked.", finalResult: true });
    try {
      const result = await submit();
      expect(result.content[0].text).toContain("could not confirm the final reply");
    } finally {
      dropReceipt.mockRestore();
    }
    await expect(submit()).rejects.toThrow(/already submitted/i);
    await pi.fire("message_end", { type: "message_end", message: assistant("The reply may have arrived.") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    expect(root.daemon.thread(res.threadId)?.events.filter(({ event }) => event.type === "order.replied")).toHaveLength(1);
  });

  it("queues Orders while busy and drains on agent_settled", async () => {
    const { pi, c } = await setup();
    pi.setIdle(false);
    const res = await c.ask({ body: "widgets later", to: "widgets@root" });
    await new Promise((r) => setTimeout(r, 100));
    expect(pi.sent.filter((s) => s.message.customType === "cafe-order")).toHaveLength(0);
    // #257: a queued Order behind a busy session is visible, not silent.
    expect(pi.statuses.some((s) => s?.includes("waiting (agent busy)"))).toBe(true);
    pi.setIdle(true);
    // The human's own run settles: the queued Order is injected now.
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-order"));
    const closed = untilClosed(c, res.threadId, res.orderId);
    await runTurn(pi, "done later");
    expect((await closed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "done later" });
  });

  // #257: a session that stays busy and never processes the injected Order must not hold it forever.
  // Before this fix the watchdog only fired once isIdle() turned true, so a session stuck reporting
  // busy (with its own heartbeat keeping the daemon lease alive) left the Order `working` forever.
  it("declines an Order the session never processes before the hard ceiling (#257)", async () => {
    process.env.CAFE_INJECT_TIMEOUT_MS = "100";
    const { pi, c } = await setup();
    const res = await c.ask({ body: "widgets #257", to: "widgets@root" });
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-order"));
    pi.setIdle(false);
    const closed = untilClosed(c, res.threadId, res.orderId);
    const events = await closed;
    const declined = events.find((e) => e.event.type === "order.declined");
    expect(declined?.event).toMatchObject({ unavailable: true });
    expect((declined?.event as { reason?: string }).reason).toMatch(/busy without processing|not picked up/);
    expect(declined?.event).toMatchObject({ unavailable: true, started: false }); // v4-30
    expect(events.some((e) => e.event.type === "order.replied")).toBe(false);
  }, 10_000);

  it("cafe_decline replaces the final reply with a decline", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-order"));
    const closed = untilClosed(c, res.threadId, res.orderId);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    await pi.tools.get("cafe_decline").execute("t1", { reason: "not mine" });
    await pi.fire("message_end", { type: "message_end", message: assistant("I declined") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    const types = (await closed).map((e) => e.event.type);
    expect(types).toContain("order.declined");
    expect(types).not.toContain("order.replied");
  });

  it("shows a Pi observer digest without waking a model turn", async () => {
    process.env.CAFE_HOST_AGENT = "pi";
    writeFileSync(join(dir, ".cafe"), "name: demo\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n    - { name: widgets, observer: true }\n");
    process.env.CAFE_TEAM_DIR = dir;
    process.env.CAFE_TEAM_MEMBER = "widgets";
    const { pi, c, root } = await setup(35);
    const worker = await barista(root.addr, identity("worker", { channels: ["demo"] }));
    cleanup.push(() => worker.client.close());
    await c.ask({ body: "status check", to: "worker", channel: "demo" });
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-digest"));
    expect(pi.sent.find((s) => s.message.customType === "cafe-digest")?.options).toEqual({ triggerTurn: false });
  });

  it("coalesces failed Orders while the observer is busy", async () => {
    writeFileSync(join(dir, ".cafe"), "name: demo\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n    - { name: widgets, observer: true }\n");
    process.env.CAFE_TEAM_DIR = dir;
    process.env.CAFE_TEAM_MEMBER = "widgets";
    const { pi, c, root } = await setup(35);
    pi.setIdle(false);
    const failures = await Promise.all(["first failure", "second failure"].map((body) => c.ask({ body, to: "offline-worker", channel: "demo" })));
    await waitFor(() => pi.sent.filter((s) => s.message.customType === "cafe-digest").flatMap((s) => s.message.details.digest.threads).length >= 2);
    expect(pi.sent.filter((s) => s.options.triggerTurn)).toHaveLength(0);
    pi.setIdle(true);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    const wakes = pi.sent.filter((s) => s.options.triggerTurn);
    expect(wakes).toHaveLength(1);
    for (const failure of failures) expect(wakes[0]?.message.content).toContain(failure.orderId);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    expect(pi.sent.filter((s) => s.options.triggerTurn)).toHaveLength(1);
    expect(root.daemon.thread(failures[0]!.threadId)?.meta.status).toBe("failed");
  });

  it("digest carries the latest reply, not just a count (#123)", async () => {
    writeFileSync(join(dir, ".cafe"), "name: demo\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n    - { name: widgets, observer: true }\n");
    process.env.CAFE_TEAM_DIR = dir;
    process.env.CAFE_TEAM_MEMBER = "widgets";
    const { pi, c, root } = await setup(30);
    root.daemon.publishRoster(dir, TeamSpec.parse({ name: "demo", channel: "demo", members: [
      { name: "orch", duty: "orchestrator" }, { name: "widgets", observer: true },
    ] }));
    const middle = "DISK-ARTIFACT-ALREADY-GONE";
    const originalReply = `the answer ${"x".repeat(900)} ${middle} ${"x".repeat(1085)}bash: NODE_TOO_OLD ${"y".repeat(180)}`;
    const worker = await barista(root.addr, identity("worker"), async (h) => {
      await h.reply(h.order.body === "please answer" ? originalReply : "FOLLOWUP-CLAIMS-THE-OPPOSITE");
    });
    cleanup.push(() => worker.client.close());
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "worker"));
    const first = await c.ask({ body: "please answer", to: "worker", channel: "demo" });
    await untilClosed(c, first.threadId, first.orderId);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-digest" && s.message.details.digest.threads.some((t: any) => t.lastReplier)), 5000);
    const entry = pi.sent.flatMap((s) => (s.message.customType === "cafe-digest" ? s.message.details.digest.threads : [])).find((t: any) => t.lastReplier);
    expect(entry).toBeTruthy();
    expect(entry.lastReplier).toBe(worker.rec.agentId);
    expect(typeof entry.lastReplyAt).toBe("number");
    // v4-26: a preview keeps both ends (read from the journal, not the 600-char meta copy), flagged
    // with the full length so the observer knows there is more.
    expect(entry.lastReplyText.startsWith("the answer x")).toBe(true);
    expect(entry.lastReplyText).toContain("NODE_TOO_OLD");
    expect(entry.lastReplyText.length).toBeLessThanOrEqual(403);
    expect(entry.lastReplyTruncated).toBe(true);
    expect(entry.lastReplyLength).toBe(originalReply.length);
    expect(entry.lastReplyText).not.toContain(middle);
    const final = root.daemon.thread(first.threadId)!.events.find(({ event }) => event.type === "order.replied")!;
    const shown = pi.sent.find((s) => s.message.customType === "cafe-digest" && s.message.content.includes("NODE_TOO_OLD"))!;
    const second = await c.ask({ body: "contradict that", threadId: first.threadId, to: "worker" });
    await untilClosed(c, second.threadId, second.orderId);
    expect(shown.message.content).toContain("chars; the middle is not shown");
    expect(shown.message.content).toContain(`cafe_result({ threadId: "${first.threadId}", orderId: "${first.orderId}" })`);
    expect(shown.message.content).toContain(final.eventId);
    const read = pi.tools.get("cafe_result");
    const exact = await read.execute("observer-exact", { threadId: first.threadId, orderId: first.orderId });
    expect(JSON.stringify(exact)).toContain(middle);
    expect(JSON.stringify(exact)).toContain(final.eventId);
    const latest = await read.execute("observer-latest", { threadId: first.threadId });
    expect(JSON.stringify(latest)).toContain("FOLLOWUP-CLAIMS-THE-OPPOSITE");
    expect(JSON.stringify(latest)).not.toContain(middle);
  });

  it("observes failures omitted from the visible digest while busy", async () => {
    writeFileSync(join(dir, ".cafe"), "name: demo\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n    - { name: widgets, observer: true }\n");
    process.env.CAFE_TEAM_DIR = dir;
    process.env.CAFE_TEAM_MEMBER = "widgets";
    const { pi, c, root } = await setup(60_000);
    pi.setIdle(false);
    const failures = await Promise.all(Array.from({ length: 100 }, (_, i) => c.ask({ body: `failure ${i}`, to: "offline-worker", channel: "demo" })));
    root.daemon.digests.emit();
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-digest" && s.message.details.digest.omittedFailures?.length === 80), 5000);
    const digest = pi.sent.find((s) => s.message.customType === "cafe-digest")!.message.details.digest;

    expect(pi.sent.filter((s) => s.options.triggerTurn)).toHaveLength(0);
    pi.setIdle(true);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    const wake = pi.sent.find((s) => s.options.triggerTurn)!;
    expect(wake.message.details.orders).toHaveLength(64);
    for (const entry of digest.threads) expect(wake.message.content).toContain(entry.orderId);
    expect(failures).toHaveLength(100);
  });

  it("passes explicit broadcast through to every eligible Barista", async () => {
    const { pi, root } = await setup();
    for (const name of ["alpha", "beta", "gamma", "delta"]) {
      const agent = await barista(root.addr, identity(name));
      cleanup.push(() => agent.client.close());
    }
    const result = await pi.tools.get("cafe_ask").execute("b1", { body: "roll call", broadcast: true, collect: "all", wait: true });
    for (const name of ["alpha", "beta", "gamma", "delta"]) expect(result.content[0].text).toContain(`${name}#1@root`);
  });

  it("wakes the sender once with the final results of an asynchronous collect-all Order", async () => {
    const { pi, root } = await setup();
    for (const name of ["alpha", "beta"]) {
      const agent = await barista(root.addr, identity(name));
      cleanup.push(() => agent.client.close());
    }
    await pi.tools.get("cafe_ask").execute("b2", { body: "roll call", broadcast: true, collect: "all" });
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.message.details.event === "order.closed"));
    const wakeups = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options.triggerTurn);
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]?.message.content).toContain("alpha says: roll call");
    expect(wakeups[0]?.message.content).toContain("beta says: roll call");
  });

  it("recovers the final collect-all result after reconnecting", async () => {
    const { pi, root } = await setup();
    const replies: Array<() => Promise<void>> = [];
    for (const name of ["alpha", "beta"]) {
      const agent = await barista(root.addr, identity(name), async (h) => { replies.push(() => h.reply(`${name} finished`)); });
      cleanup.push(() => agent.client.close());
    }
    await pi.tools.get("cafe_ask").execute("b3", { body: "roll call", broadcast: true, collect: "all" });
    await waitFor(() => replies.length === 2);
    const sender = root.daemon.registry.all().find((r) => r.name === "widgets")!;
    root.daemon.kick(sender.agentId);
    await waitFor(() => !root.daemon.registry.get(sender.agentId));
    await replies[0]!();
    await replies[1]!();
    await waitFor(() => pi.sent.some((s) => s.message.details?.event === "order.closed" && s.options.triggerTurn));
    const results = pi.sent.filter((s) => s.message.details?.event === "order.closed" && s.options.triggerTurn);
    expect(results).toHaveLength(1);
    expect(results[0]!.message.content).toContain("alpha finished");
    expect(results[0]!.message.content).toContain("beta finished");
  });

  // Round 97 (v13 D6): a new connection has no subscriptions. Only collect-all asks were resumed, so a
  // plain ask (and a `wait: true` ask) asked before a reconnect never heard its answer.
  it("recovers a plain ask's answer after reconnecting, once", async () => {
    const { pi, root } = await setup();
    let reply: (() => Promise<void>) | undefined;
    const agent = await barista(root.addr, identity("alpha"), async (h) => { await h.ack(); reply = () => h.reply("ALPHA-AFTER-RECONNECT"); });
    cleanup.push(() => agent.client.close());
    await pi.tools.get("cafe_ask").execute("b-reconnect", { body: "slow question", to: "alpha" });
    await waitFor(() => reply !== undefined);
    const sender = root.daemon.registry.all().find((r) => r.name === "widgets")!;
    root.daemon.kick(sender.agentId);
    await waitFor(() => !root.daemon.registry.get(sender.agentId));
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "widgets"));
    await reply!();
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("ALPHA-AFTER-RECONNECT")), 5000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(pi.sent.filter((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("ALPHA-AFTER-RECONNECT"))).toHaveLength(1);
  });

  it("finishes a wait:true ask whose answer arrives after a reconnect", async () => {
    const { pi, root } = await setup();
    let reply: (() => Promise<void>) | undefined;
    const agent = await barista(root.addr, identity("alpha"), async (h) => { await h.ack(); reply = () => h.reply("WAITED-ANSWER"); });
    cleanup.push(() => agent.client.close());
    const pending = pi.tools.get("cafe_ask").execute("b-wait-reconnect", { body: "slow question", to: "alpha", wait: true });
    await waitFor(() => reply !== undefined);
    const sender = root.daemon.registry.all().find((r) => r.name === "widgets")!;
    root.daemon.kick(sender.agentId);
    await waitFor(() => !root.daemon.registry.get(sender.agentId));
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "widgets"));
    await reply!();
    const result = await pending;
    expect(result.content[0].text).toContain("WAITED-ANSWER");
    expect(result.content[0].text).not.toContain("still running");
  });

  it("coalesces interim replies into one wake instead of one turn per reply", async () => {
    const { pi, root } = await setup();
    const interim: Array<() => Promise<void>> = [];
    for (const name of ["alpha", "beta"]) {
      const agent = await barista(root.addr, identity(name), async (h) => { interim.push(() => h.reply(`${name} working`, false)); });
      cleanup.push(() => agent.client.close());
    }
    await pi.tools.get("cafe_ask").execute("b4", { body: "quick check", broadcast: true });
    await waitFor(() => interim.length === 2);
    await Promise.all(interim.map((reply) => reply()));
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply"));
    // Let the coalescing window, the close, and any late reply settle.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // #152: an interim-only batch is progress, not a conclusion — every interim is shown without
    // waking a turn, whether one window caught both or each got its own.
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options.triggerTurn);
    expect(wakes).toHaveLength(0);
    const shared = pi.sent.filter((s) => s.message.customType === "cafe-reply" && !s.options.triggerTurn);
    expect(shared.length).toBeGreaterThanOrEqual(1);
    expect(shared.map((s) => s.message.content).join("\n")).toContain("alpha working");
    expect(shared.map((s) => s.message.content).join("\n")).toContain("beta working");
  });

  it("does not wake a model turn when a final reply is the only result (#152)", async () => {
    const { pi, root } = await setup();
    const agent = await barista(root.addr, identity("alpha"), async (h) => { await h.ack(); await h.reply("ALPHA-DONE"); });
    cleanup.push(() => agent.client.close());
    await pi.tools.get("cafe_ask").execute("bfin", { body: "quick check", to: "alpha" });
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply"));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // A final reply is a conclusion: it wakes exactly one turn for the batch, not one per reply.
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options.triggerTurn);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.message.content).toContain("ALPHA-DONE");
  });

  // v4-21 (#271): the model's copy is clipped once at send time; the person's transcript keeps it all.
  it("clips a long answer for the model, keeps the whole text for the person, and cafe_result returns it", async () => {
    const { pi, root } = await setup();
    const long = `START-${"x".repeat(5_000)}-END`;
    const agent = await barista(root.addr, identity("alpha"), async (h) => { await h.ack(); await h.reply(long); });
    cleanup.push(() => agent.client.close());
    const sent = await pi.tools.get("cafe_ask").execute("v421a", { body: "long answer please", to: "alpha" });
    const threadId = /threadId ([A-Z0-9]+)/.exec(sent.content[0].text)![1]!;
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.options.triggerTurn));
    const wake = pi.sent.find((s) => s.message.customType === "cafe-reply" && s.options.triggerTurn)!;
    const content = String(wake.message.content);
    expect(content.length).toBeLessThan(4_600);
    expect(content).toContain("START-");
    expect(content).toContain("-END");
    expect(content).toMatch(/more characters/);
    expect(content).toContain(`cafe_result({ threadId: "${threadId}"`);
    expect(String((wake.message.details as { fullText?: string }).fullText)).toContain(long);
    expect((wake.message.details as { tier?: string }).tier).toBe("answer");
    const full = await pi.tools.get("cafe_result").execute("v421r", { threadId });
    expect(full.content[0].text).toContain(long);
  });

  it("keeps a short answer whole, and turns an interim-only batch into one-line notes", async () => {
    const { pi, root } = await setup();
    const answer = `A${"y".repeat(3_000)}Z`;
    const progress = `P${"p ".repeat(800)}Q`;
    const agent = await barista(root.addr, identity("alpha"), async (h) => {
      await h.ack();
      await h.reply(progress, false);
      await new Promise((r) => setTimeout(r, 500));
      await h.reply(answer);
    });
    cleanup.push(() => agent.client.close());
    await pi.tools.get("cafe_ask").execute("v421b", { body: "work", to: "alpha" });
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.options.triggerTurn));
    const note = pi.sent.find((s) => s.message.customType === "cafe-reply" && !s.options.triggerTurn)!;
    expect((note.message.details as { tier?: string }).tier).toBe("note");
    expect(String(note.message.content)).not.toContain("\n");
    expect(String(note.message.content).length).toBeLessThan(260);
    expect(String((note.message.details as { fullText?: string }).fullText)).toContain("Q");
    const wake = pi.sent.find((s) => s.message.customType === "cafe-reply" && s.options.triggerTurn)!;
    expect(String(wake.message.content)).toContain(answer);
    expect((wake.message.details as { fullText?: string }).fullText).toBeUndefined();
  });

  it("clips a long decline at the smaller budget", async () => {
    const { pi, root } = await setup();
    const agent = await barista(root.addr, identity("alpha"), async (h) => { await h.decline(`R${"r".repeat(2_000)}S`); });
    cleanup.push(() => agent.client.close());
    await pi.tools.get("cafe_ask").execute("v421c", { body: "not yours", to: "alpha" });
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("declined")));
    const msg = pi.sent.find((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("declined"))!;
    expect(String(msg.message.content).length).toBeLessThan(1_700);
    expect(String((msg.message.details as { fullText?: string }).fullText)).toContain("S");
  });

  it("bounds a wait:true tool result", async () => {
    const { pi, root } = await setup();
    const agent = await barista(root.addr, identity("alpha"), async (h) => { await h.ack(); await h.reply(`W${"w".repeat(9_000)}V`); });
    cleanup.push(() => agent.client.close());
    const r = await pi.tools.get("cafe_ask").execute("v421d", { body: "wait for it", to: "alpha", wait: true });
    const text = String(r.content[0].text);
    expect(text.length).toBeLessThan(5_500);
    expect(text).toContain("cafe_result(");
  });

  // #152 (prototype section F): a burst of final replies must share the coalescing window too, so
  // three targets answering at once is one wake, not one wake per final.
  it("coalesces near-simultaneous final replies into one wake", async () => {
    const { pi, root } = await setup();
    const finishers: Array<() => Promise<void>> = [];
    for (const name of ["alpha", "beta", "gamma"]) {
      const agent = await barista(root.addr, identity(name), async (h) => { finishers.push(() => h.reply(`${name} done`)); });
      cleanup.push(() => agent.client.close());
    }
    await pi.tools.get("cafe_ask").execute("bf", { body: "quick check", broadcast: true });
    await waitFor(() => finishers.length === 3);
    await Promise.all(finishers.map((reply) => reply()));
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.options.triggerTurn));
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options.triggerTurn);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]?.message.content).toContain("alpha done");
    expect(wakes[0]?.message.content).toContain("beta done");
    expect(wakes[0]?.message.content).toContain("gamma done");
  });

  it("keeps an earlier final reply when another target acks during the coalescing window (#238)", async () => {
    // #265: bravo deliberately acks late (150 ms) and answers 500 ms later; on a loaded machine that
    // crossed the FAST ack timeout (300 ms) and broadcast deadline (800 ms), so bravo was cut off
    // before it could answer. The scenario is the extension's coalescing window, not those timers.
    // The FAST broadcast deadline (800 ms) also closes the Order under load before bravo's reply.
    const { pi, root } = await setup(undefined, { ackTimeoutMs: 5000, broadcastDeadlineMs: 5000 });
    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const alpha = await barista(root.addr, identity("alpha"), async (h) => {
      await h.ack();
      await delay(50);
      await h.reply("ALPHA-ANSWER");
    });
    cleanup.push(() => alpha.client.close());
    const bravo = await barista(root.addr, identity("bravo"), async (h) => {
      await delay(150);
      await h.ack();
      await delay(500);
      await h.reply("BRAVO-ANSWER");
    });
    cleanup.push(() => bravo.client.close());

    await pi.tools.get("cafe_ask").execute("b238", { body: "check both results", broadcast: true });
    await waitFor(() => pi.sent.some((sent) => sent.message.customType === "cafe-reply" && sent.message.details?.event === "order.closed"));
    const delivered = pi.sent.filter((sent) => sent.message.customType === "cafe-reply").map((sent) => String(sent.message.content)).join("\n");
    expect(delivered).toContain("ALPHA-ANSWER");
    expect(delivered).toContain("BRAVO-ANSWER");
  });

  it("links an explicit delegation to the incoming Order's Thread", async () => {
    const { pi, c, root } = await setup();
    let delivered: Parameters<typeof orderPrompt>[0] | undefined;
    const agent = await barista(root.addr, identity("tester"), async (h) => {
      delivered = h.order;
      await h.reply("checks passed");
    });
    cleanup.push(() => agent.client.close());
    const parent = await c.ask({ body: `check the release ${"x".repeat(1000)}`, to: "widgets" });
    await waitFor(() => orders(pi).length === 1);
    const result = await pi.tools.get("cafe_ask").execute("d1", { body: "run the release checks", to: "tester", delegate: true });
    const id = /threadId ([A-Z0-9]+)/.exec(result.content[0].text)?.[1];
    expect(id).toBeTruthy();
    expect(root.daemon.thread(id!)?.meta.parentThreadId).toBe(parent.threadId);
    await waitFor(() => !!delivered);
    expect(delivered?.parentContext).toHaveLength(640);
    expect(delivered?.parentContext).toMatch(/^check the release .*…$/);
    expect(orderPrompt(delivered!)).toContain(`Parent task (${parent.threadId}):\ncheck the release`);
  });

  it("renders the accepted final that a hidden awaitingOwner reply leaves behind (#250)", async () => {
    // Shape taken from a TLS network: `order.replied` is hidden by orderReplyView while it waits
    // for the owner, and the accepted copy under `order.final-accepted` is the only text left.
    const envelope = (event: Record<string, unknown>, eventId: string): ThreadEnvelope => ({
      eventId, threadId: "t1", orderId: "o1", host: "h", at: 1, event: event as never,
    });
    const raw = envelope({ type: "order.replied", agentId: "dev1", assignmentId: "a1", text: "reverseText implemented in src/index.js", final: true, awaitingOwner: true }, "e1");
    const accepted = envelope({ type: "order.final-accepted", agentId: "dev1", assignmentId: "a1", replyEventId: "e1", text: "reverseText implemented in src/index.js" }, "e2");
    const addr = (id: string) => (id === "dev1" ? "dev#1@root" : id);

    expect(describeThreadEvent(raw, addr)).toBeUndefined();
    const shown = describeThreadEvent(accepted, addr);
    expect(shown).toContain("dev#1@root");
    expect(shown).toContain("reverseText implemented in src/index.js");
  });

  // v4-22 rev.3 (r49 run C): a close with linked work still running tells the asker a report is
  // coming instead of inviting a follow-up.
  it("says a delegated task is still running when the close carries linkedOpen", () => {
    const env = (event: Record<string, unknown>): ThreadEnvelope => ({ eventId: "e", threadId: "t1", orderId: "o1", host: "h", at: 1, event: event as never });
    const running = describeThreadEvent(env({ type: "order.closed", status: "done", linkedOpen: 1 }), (id) => id);
    expect(running).toContain("delegated work it started is still running");
    expect(running).toContain("no need to follow up");
    expect(running).not.toContain("To follow up");
    expect(describeThreadEvent(env({ type: "order.closed", status: "done" }), (id) => id)).toContain("To follow up with whoever answered");
  });

  it("cafe_ask: async replies are injected as cafe-reply; wait=true returns them", async () => {
    const { root, pi } = await setup();
    const other = await barista(root.addr, identity("gadgets", { tags: ["gadgets"] }));
    cleanup.push(() => other.client.close());
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "gadgets"));

    const out = await pi.tools.get("cafe_ask").execute("t2", { body: "gadgets status?" });
    expect(out.content[0].text).toMatch(/Order \S+ sent \(threadId \S+\)/);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("gadgets says")));

    const waited = await pi.tools.get("cafe_ask").execute("t3", { body: "gadgets again", to: "gadgets@root", wait: true });
    expect(waited.content[0].text).toContain("done");
    expect(waited.content[0].text).toContain("gadgets says: gadgets again");

    const listed = await pi.tools.get("cafe_agents").execute("t4", {});
    expect(listed.content[0].text).toContain("widgets#1@root");
  });
  it("a human run between the injection and the Order's run produces no Reply and does not swallow the Order", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    let replied = false;
    c.onThreadEvent((e) => {
      if (e.threadId === res.threadId && e.event.type === "order.replied") replied = true;
    });
    // The human's own run settles first (the injected message has not been processed yet).
    await run(pi, [user("refactor foo"), assistant("refactored foo")]);
    await new Promise((r) => setTimeout(r, 100));
    expect(replied).toBe(false);
    const closed = untilClosed(c, res.threadId, res.orderId);
    // Then the run containing the Order.
    await runTurn(pi, "7 widgets");
    const events = await closed;
    expect(events.filter((e) => e.event.type === "order.replied").map((e) => (e.event as any).text)).toEqual(["7 widgets"]);
  });

  it("declines as unavailable when the Order run produces no assistant text", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await run(pi, [asCustom(orders(pi)[0]!), { role: "assistant", content: [{ type: "toolCall", name: "test" }] }]);
    const events = await closed;
    expect(events.some((e) => e.event.type === "order.replied" && e.event.text === "(no answer produced)")).toBe(false);
    expect(events.find((e) => e.event.type === "order.declined")?.event).toMatchObject({ reason: "no answer produced", unavailable: true, started: true });
  });

  it("does not replace a run interrupted by a human with a placeholder reply", async () => {
    const { pi, c } = await setup();
    // #303: only a person at a terminal can take a run over.
    pi.setMode("tui");
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await run(pi, [asCustom(orders(pi)[0]!), user("also check the logs"), assistant("4")]);
    const events = await closed;
    expect(events.some((e) => e.event.type === "order.replied" && e.event.text === "(no answer produced)")).toBe(false);
    expect(events.find((e) => e.event.type === "order.declined")?.event).toMatchObject({ reason: "human took over the run before an answer was produced", unavailable: true, started: true });
  });

  it("a human message after the Order inside the same run does not become the Reply", async () => {
    const { pi, c } = await setup();
    pi.setMode("tui");
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await run(pi, [asCustom(orders(pi)[0]!), assistant("order answer"), user("now do my thing"), assistant("human answer")]);
    expect((await closed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "order answer" });
  });

  // #303: the supervisor's dialog steer reaches a headless run as a role:"user" message. It is cafe
  // talking, not a person taking over: the model's text after it is still the Order's answer.
  it("a headless run that gets the dialog steer still answers its Order (#303)", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await run(pi, [asCustom(orders(pi)[0]!), assistant("opening a dialog"), user(DIALOG_STEER_TEXT), assistant("Stopped the dialog loop. 4 of 12 calls made.")]);
    const events = await closed;
    expect(events.find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: expect.stringContaining("Stopped the dialog loop. 4 of 12 calls made.") });
    expect(events.some((e) => e.event.type === "order.declined")).toBe(false);
  });

  it("a headless run never freezes on a user message, even one that is not the steer (#303)", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await run(pi, [asCustom(orders(pi)[0]!), user("some supervisor text"), assistant("7 widgets")]);
    expect((await closed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "7 widgets" });
  });

  it("cafe_reply({ finalResult }) still finishes the Order after the dialog steer (#303)", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await pi.fire("message_end", { type: "message_end", message: user(DIALOG_STEER_TEXT) }, dir);
    const out = await pi.tools.get("cafe_reply").execute("f1", { finalResult: true, text: "explicit answer after steer" });
    expect(String(out.content[0].text)).toMatch(/Final reply sent/);
    await pi.fire("agent_end", { type: "agent_end", messages: [] }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    expect((await closed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "explicit answer after steer" });
  });

  it("a TUI does not treat cafe's own steer as a takeover (#303)", async () => {
    const { pi, c } = await setup();
    pi.setMode("tui");
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await run(pi, [asCustom(orders(pi)[0]!), user(DIALOG_STEER_TEXT), assistant("answer after steer")]);
    expect((await closed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "answer after steer" });
  });

  it("a headless run stopped after repeated dialogs declines with the headless wording, never a takeover (#303)", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    const messages = [asCustom(orders(pi)[0]!), user(DIALOG_STEER_TEXT), { role: "assistant", content: [{ type: "toolCall", name: "ask_user_question" }] }];
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    for (const message of messages) await pi.fire("message_end", { type: "message_end", message }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: true }, dir);
    const declined = (await closed).find((e) => e.event.type === "order.declined")?.event as { reason?: string } | undefined;
    expect(declined?.reason).toMatch(/^the run was stopped before an answer was produced \(headless session/);
    expect(declined?.reason).not.toMatch(/human took over/);
  });

  it("an Order queued as a follow-up inside a human run is answered by the text after it", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    // Human prompt first, our followUp message delivered later in the same run.
    await run(pi, [user("hi"), assistant("hello human"), asCustom(orders(pi)[0]!), assistant("order answer")]);
    expect((await closed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "order answer" });
  });

  it("follow-up Orders carry the thread transcript; cafe_ask continues a thread by threadId", async () => {
    const { root, pi, c } = await setup();
    const first = await c.ask({ body: "how many widgets?", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    let closed = untilClosed(c, first.threadId, first.orderId);
    await runTurn(pi, `42 widgets ${"x".repeat(6000)} END-OF-RESULT`);
    await closed;

    const second = await c.ask({ body: "and yesterday?", threadId: first.threadId });
    expect(second.threadId).toBe(first.threadId);
    await waitFor(() => orders(pi).length === 2);
    const prompt = String(orders(pi)[1]!.message.content);
    expect(prompt).toContain("follow-up (turn 2)");
    expect(prompt).toContain("how many widgets?");
    expect(prompt).toContain("42 widgets");
    expect(prompt).toContain("END-OF-RESULT");
    expect(prompt).toContain("[truncated]");
    expect(prompt).toContain("and yesterday?");
    closed = untilClosed(c, first.threadId, second.orderId);
    await runTurn(pi, "40 yesterday");
    expect((await closed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "40 yesterday" });

    // Customer side, from the extension: wait-mode ask, then a follow-up by threadId.
    const other = await barista(root.addr, identity("gadgets", { tags: ["gadgets"] }), async (h) => {
      await h.ack();
      await h.reply(`turn ${h.order.turn}: ${h.order.body}`);
    });
    cleanup.push(() => other.client.close());
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "gadgets"));
    const a1 = await pi.tools.get("cafe_ask").execute("t5", { body: "gadgets?", to: "gadgets@root", wait: true });
    const tid = /threadId (\S+)\)/.exec(a1.content[0].text)![1]!;
    expect(a1.content[0].text).toContain("turn 1: gadgets?");
    const a2 = await pi.tools.get("cafe_ask").execute("t6", { body: "more?", threadId: tid, wait: true });
    expect(a2.content[0].text).toContain("turn 2: more?");
    expect(a2.content[0].text).not.toContain("turn 1:");
  });

  it("cafe_ask on a busy thread fails with a clear error", async () => {
    const { root, pi } = await setup();
    const slow = await barista(root.addr, identity("slow"), async (h) => {
      await h.ack();
    });
    cleanup.push(() => slow.client.close());
    await waitFor(() => root.daemon.registry.all().some((r) => r.name === "slow"));
    const out = await pi.tools.get("cafe_ask").execute("t7", { body: "x", to: "slow@root" });
    const tid = /threadId (\S+)\)/.exec(out.content[0].text)![1]!;
    await expect(pi.tools.get("cafe_ask").execute("t8", { body: "y", threadId: tid })).rejects.toThrow(/still has an open Order/);
  });

  it("formats follow-up prompts and recognises the injected message", () => {
    const order: any = { orderId: "o2", threadId: "t", turn: 2, from: { address: "cli@h" }, body: "next?", history: [{ from: "cli@h", role: "customer", text: "q1" }, { from: "w#1@h", role: "barista", text: "a1" }] };
    expect(formatHistory(order.history)).toBe("[customer cli@h]\nq1\n\n[barista w#1@h]\na1");
    expect(orderPrompt(order)).toContain("--- new message ---\nnext?");
    expect(isOrderMessage({ role: "custom", customType: "cafe-order", details: { order } }, "o2")).toBe(true);
    expect(isOrderMessage({ role: "custom", customType: "cafe-order", details: { order } }, "o1")).toBe(false);
  });

  it("marks an unverified relay as a claim, not authenticated provenance (#149)", () => {
    const base: any = { orderId: "o", threadId: "t", turn: 1, from: { address: "cli@h" }, body: "q" };
    expect(orderPrompt({ ...base, via: { address: "orch@h" }, provenanceVerified: false })).toContain("the relay is unverified");
    expect(orderPrompt({ ...base, via: { address: "orch@h" } })).toContain("the relay is unverified");
    expect(orderPrompt({ ...base, via: { address: "orch@h" }, provenanceVerified: true })).toContain("Relayed by orch@h.");
    expect(orderPrompt(base)).not.toContain("Relayed");
  });
  it("watchdog: an injected Order pi never processes is declined after the timeout and the next one proceeds", async () => {
    process.env.CAFE_INJECT_TIMEOUT_MS = "300";
    const { pi, c } = await setup();
    const a = await c.ask({ body: "first", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const aClosed = untilClosed(c, a.threadId, a.orderId);
    const b = await c.ask({ body: "second", to: "widgets@root" });
    const aEvents = await aClosed;
    expect(aEvents.find((e) => e.event.type === "order.declined")?.event).toMatchObject({ reason: expect.stringMatching(/not picked up/), unavailable: true, started: false });
    await waitFor(() => orders(pi).length === 2);
    expect(orders(pi)[1]!.message.content).toContain("second");
    const bClosed = untilClosed(c, b.threadId, b.orderId);
    await runTurn(pi, "second answer");
    expect((await bClosed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "second answer" });
  });

  it("watchdog does not fire while pi is busy or once the Order is being worked on", async () => {
    process.env.CAFE_INJECT_TIMEOUT_MS = "200";
    const { pi, c } = await setup();
    const res = await c.ask({ body: "slow one", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    let declined = false;
    c.onThreadEvent((e) => {
      if (e.threadId === res.threadId && e.event.type === "order.declined") declined = true;
    });
    // pi busy with a human run: our follow-up message is legitimately waiting.
    pi.setIdle(false);
    await new Promise((r) => setTimeout(r, 500));
    expect(declined).toBe(false);
    // The message is processed; long work after that is not timed out.
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    pi.setIdle(true);
    await new Promise((r) => setTimeout(r, 500));
    expect(declined).toBe(false);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await pi.fire("message_end", { type: "message_end", message: assistant("slow answer") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    expect((await closed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "slow answer" });
  });

  it("cancel while queued: dropped silently, never injected", async () => {
    const { pi, c } = await setup();
    pi.setIdle(false);
    const res = await c.ask({ body: "queued", to: "widgets@root" });
    await new Promise((r) => setTimeout(r, 100));
    const events: string[] = [];
    c.onThreadEvent((e) => {
      if (e.threadId === res.threadId) events.push(e.event.type);
    });
    await c.cancel(res.threadId);
    await new Promise((r) => setTimeout(r, 100));
    pi.setIdle(true);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await new Promise((r) => setTimeout(r, 300));
    expect(orders(pi)).toHaveLength(0);
    expect(events).not.toContain("order.replied");
    expect(events).not.toContain("order.declined");
  });

  it("cancel while running: aborts the run, sends no Reply, notifies, and continues with the queue", async () => {
    const { pi, c } = await setup();
    const a = await c.ask({ body: "long task", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const b = await c.ask({ body: "next task", to: "widgets@root" });
    const aEvents: string[] = [];
    c.onThreadEvent((e) => {
      if (e.threadId === a.threadId) aEvents.push(e.event.type);
    });
    // pi is working on A.
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await pi.fire("message_end", { type: "message_end", message: assistant("partial work") }, dir);
    pi.setIdle(false);
    await c.cancel(a.threadId);
    await waitFor(() => pi.aborts() === 1);
    expect(pi.notices.at(-1)).toMatch(/cancelled by/);
    // The aborted run settles; B is injected next.
    pi.setIdle(true);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: true }, dir);
    await waitFor(() => orders(pi).length === 2);
    const bClosed = untilClosed(c, b.threadId, b.orderId);
    await runTurn(pi, "B done");
    expect((await bClosed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "B done" });
    expect(aEvents).not.toContain("order.replied");
    expect(aEvents).not.toContain("order.declined");
  });
});

// v4-29 (r55 live, teamlab tui): B was cancelled while its run waited on a dialog; on the next Order C
// the model, never told, called cafe_reply({ threadId: B, finalResult: true }) and B's answer became
// C's final reply (and C's report). The model is now told on C's prompt, and that call is refused.
describe("v4-29 a cancelled Order stays cancelled", () => {
  async function cancelledThenNext() {
    const { pi, c } = await setup();
    const b = await c.ask({ body: "call the dialog tool", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    pi.setIdle(false);
    await c.cancel(b.threadId);
    await waitFor(() => pi.aborts() === 1);
    pi.setIdle(true);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: true }, dir);
    const cOrder = await c.ask({ body: "reply with exactly PONG-B", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 2);
    return { pi, c, b, cOrder };
  }

  it("puts a note naming the cancelled Order at the top of the next Order's prompt, once", async () => {
    const { pi, c, b, cOrder } = await cancelledThenNext();
    const prompt = String(orders(pi)[1]!.message.content);
    expect(prompt.startsWith("Before this Order: the Order from ")).toBe(true);
    expect(prompt).toContain(`(thread ${b.threadId}) was cancelled by`);
    expect(prompt).toContain("It needs no answer, report or decline from you.");
    const closed = untilClosed(c, cOrder.threadId, cOrder.orderId);
    await runTurn(pi, "PONG-B");
    await closed;
    const d = await c.ask({ body: "and again", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 3);
    expect(String(orders(pi)[2]!.message.content)).not.toContain("Before this Order");
    const dClosed = untilClosed(c, d.threadId, d.orderId);
    await runTurn(pi, "ok");
    await dClosed;
  });

  it("refuses a final result that names the cancelled Thread; the active Order keeps its own answer", async () => {
    const { pi, c, b, cOrder } = await cancelledThenNext();
    const closed = untilClosed(c, cOrder.threadId, cOrder.orderId);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[1]!) }, dir);
    await expect(pi.tools.get("cafe_reply").execute("x", { text: "I called the dialog tool.", threadId: b.threadId, finalResult: true }))
      .rejects.toThrow(/was cancelled by .*needs no answer/);
    await expect(pi.tools.get("cafe_reply").execute("y", { text: "B result", reportThreadId: b.threadId, reportOrderId: b.orderId }))
      .rejects.toThrow(/was cancelled by/);
    await pi.fire("message_end", { type: "message_end", message: assistant("PONG-B") }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages: [] }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    const events = await closed;
    const replies = events.filter((e) => e.event.type === "order.replied").map((e) => (e.event as { text: string }).text);
    expect(replies).toEqual(["PONG-B"]);
  });

  it("an Order cancelled before pi reached it gets no note (the r53 withdrawn rewrite covers it)", async () => {
    const { pi, c } = await setup();
    pi.setIdle(false);
    const b = await c.ask({ body: "queued", to: "widgets@root" });
    await new Promise((r) => setTimeout(r, 100));
    await c.cancel(b.threadId);
    await new Promise((r) => setTimeout(r, 100));
    pi.setIdle(true);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    const next = await c.ask({ body: "next", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    expect(String(orders(pi)[0]!.message.content)).not.toContain("Before this Order");
    const closed = untilClosed(c, next.threadId, next.orderId);
    await runTurn(pi, "ok");
    await closed;
  });

  it("a run the person took over is told it needs no cafe reply, not to stop its work", async () => {
    const { pi, c } = await setup();
    pi.setMode("tui"); // #303: only a person at a terminal takes a run over
    const b = await c.ask({ body: "long task", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await pi.fire("message_end", { type: "message_end", message: { role: "user", content: [{ type: "text", text: "let me drive" }] } }, dir);
    pi.setIdle(false);
    await c.cancel(b.threadId);
    await waitFor(() => pi.aborts() === 1);
    pi.setIdle(true);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: true }, dir);
    const next = await c.ask({ body: "next", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 2);
    const prompt = String(orders(pi)[1]!.message.content);
    expect(prompt).toContain("It needs no cafe reply; continue its work only if the person at this terminal asks.");
    expect(prompt).not.toContain("It needs no answer, report or decline");
    const closed = untilClosed(c, next.threadId, next.orderId);
    await runTurn(pi, "ok");
    await closed;
  });

  it("refuses a final result naming another Thread even when nothing was cancelled, and accepts the active one", async () => {
    const { pi, c } = await setup();
    const a = await c.ask({ body: "first", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await expect(pi.tools.get("cafe_reply").execute("x", { text: "no", threadId: "01OTHERTHREAD", finalResult: true }))
      .rejects.toThrow(/always answers the Order you are handling now/);
    const closed = untilClosed(c, a.threadId, a.orderId);
    await pi.tools.get("cafe_reply").execute("y", { text: "yes", threadId: a.threadId, finalResult: true });
    expect((await closed).find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "yes", final: true });
  });
});

describe("pi extension startup failure", () => {
  it("reports a broken .cafe and does not claim the network is reachable", async () => {
    const bad = tempDir(cleanup, "cafe-ext-bad-");
    writeFileSync(join(bad, ".cafe"), "name: [unclosed\n");
    process.env.CAFE_DAEMON = "127.0.0.1:9"; // never consulted: identity loading fails first
    const pi = fakePi();
    cafe(pi.api as any);

    await expect(pi.fire("session_start", { type: "session_start", reason: "startup" }, bad)).resolves.toBeUndefined();
    expect(pi.statuses.at(-1)).toMatch(/not connected/i);
    expect(pi.notices.join("\n")).toMatch(/\.cafe/);

    const event = { type: "before_agent_start", systemPromptOptions: { sections: {} as Record<string, string> } };
    await pi.fire("before_agent_start", event, bad);
    expect(event.systemPromptOptions.sections.cafe).toMatch(/unavailable/i);
    expect(event.systemPromptOptions.sections.cafe).not.toContain("You can reach the cafe agent network");

    await expect(pi.tools.get("cafe_agents").execute("t", {})).rejects.toThrow(/not connected[\s\S]*cafe init/);
  });
});

describe("pi extension under oh-my-pi", () => {
  it("makes an ordinary digest available next turn without steering an active observer Order (#289)", async () => {
    process.env.CAFE_HOST_AGENT = "omp";
    writeFileSync(join(dir, ".cafe"), "name: demo\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n    - { name: widgets, observer: true }\n");
    process.env.CAFE_TEAM_DIR = dir;
    process.env.CAFE_TEAM_MEMBER = "widgets";
    const { pi, c, root } = await setup(60_000);
    const worker = await barista(root.addr, identity("worker", { channels: ["demo"] }));
    cleanup.push(() => worker.client.close());
    const watch = await c.ask({ body: "Give a snapshot", to: "widgets@root", channel: "demo" });
    await waitFor(() => orders(pi).length === 1);
    pi.setIdle(false);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    const task = await c.ask({ body: "Check parser", to: "worker", channel: "demo" });
    expect((await untilClosed(c, task.threadId, task.orderId)).map(({ event }) => event)).toContainEqual(expect.objectContaining({ type: "order.replied", final: true }));
    root.daemon.digests.emit();
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-digest" && s.message.content.includes(task.orderId)));
    const digest = pi.sent.find((s) => s.message.customType === "cafe-digest" && s.message.content.includes(task.orderId));
    expect(digest?.options).toEqual({ triggerTurn: false, deliverAs: "nextTurn" });
    expect(pi.sent.filter((s) => s.options.triggerTurn)).toEqual(orders(pi));
    expect(root.daemon.thread(watch.threadId)?.meta.status).toBe("working");
  });
  it("ends a run on the agent_end that will not continue, and extends a string[] system prompt", async () => {
    process.env.CAFE_HOST_AGENT = "omp";
    const { pi, c, root } = await setup();
    expect(root.daemon.registry.all().find((r) => r.address === "widgets#1@root")).toMatchObject({ agent: "omp" });
    expect(pi.has("agent_settled")).toBe(false);
    expect(pi.has("agent_end")).toBe(true);

    const sys = (await pi.fire("before_agent_start", { type: "before_agent_start", prompt: "hi", systemPrompt: ["base"] }, dir)) as { systemPrompt: string[] };
    expect(sys.systemPrompt[0]).toBe("base");
    expect(sys.systemPrompt[1]).toContain("cafe agent network");

    const res = await c.ask({ body: "how many widgets?" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    const messages = [asCustom(orders(pi)[0]!), assistant("12 widgets")];
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    for (const message of messages) await pi.fire("message_end", { type: "message_end", message }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages, willContinue: true }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages }, dir);
    const events = await closed;
    expect(events.filter((e) => e.event.type === "order.replied")).toHaveLength(1);
    expect(events.find((e) => e.event.type === "order.replied")?.event).toMatchObject({ text: "12 widgets", final: true });
  });

  it("declines as unavailable when the run was aborted before any answer", async () => {
    process.env.CAFE_HOST_AGENT = "omp";
    const { pi, c } = await setup();
    const res = await c.ask({ body: "long job" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    const messages = [asCustom(orders(pi)[0]!), { role: "assistant", content: [], stopReason: "aborted" }];
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    for (const message of messages) await pi.fire("message_end", { type: "message_end", message }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages }, dir);
    const events = await closed;
    // r55 (#293): headless, nobody is at the session; only cafe's dialog cap aborts a run there.
    expect(events.find((e) => e.event.type === "order.declined")?.event).toMatchObject({ reason: expect.stringMatching(/^the run was stopped before an answer was produced \(headless session/), unavailable: true });
  });

  it("names the terminal when a TUI run was aborted before any answer (r55)", async () => {
    process.env.CAFE_HOST_AGENT = "omp";
    const { pi, c } = await setup();
    pi.setMode("tui");
    const res = await c.ask({ body: "long job" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    const messages = [asCustom(orders(pi)[0]!), { role: "assistant", content: [], stopReason: "aborted" }];
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    for (const message of messages) await pi.fire("message_end", { type: "message_end", message }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages }, dir);
    const events = await closed;
    expect(events.find((e) => e.event.type === "order.declined")?.event).toMatchObject({ reason: "stopped at the terminal before an answer was produced", unavailable: true, started: true });
  });
});

describe("pi extension /cafe command", () => {
  it("registers /cafe and prints the command list", async () => {
    const pi = fakePi();
    cafe(pi.api as any);
    expect(pi.commands.has("cafe")).toBe(true);
    await pi.runCommand("cafe", "help", "/tmp");
    const text = pi.notices.join("\n");
    expect(text).toContain("/cafe agents");
    expect(text).toContain("/cafe ask");
    expect(text).toContain("/cafe status");
  });
});

describe("team TUI resume proof (#208)", () => {
  it("returns a durable store for a team member and nothing for a plain session", async () => {
    const { teamResumeStore } = await import("@cafe/pi-extension");
    process.env.CAFE_HOME = join(tmpdir(), `cafe-208-${Date.now()}`);
    try {
      expect(teamResumeStore({ name: "solo" })).toBeUndefined();
      const store = teamResumeStore({ team: "shop", member: "dev" });
      expect(store).toBeDefined();
      store!.save({ agentId: "a1", proof: "f".repeat(64), scope: "x" });
      // A second lookup sees the same file (durable across a restart).
      expect(teamResumeStore({ team: "shop", member: "dev" })!.load()).toMatchObject({ agentId: "a1" });
    } finally {
      delete process.env.CAFE_HOME;
    }
  });
});

describe("delegation continuation (#120/#197 rev.4)", () => {
  it("wakes once with the parent IDs when the delegated child closes, and delegates the next step against the closed parent", async () => {
    const { pi, c, root } = await setup();
    // A worker that answers immediately.
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply(`done ${h.order.body.slice(0, 8)}`);
    });
    cleanup.push(() => worker.client.close());

    // A human Order to widgets (this session) that it will delegate.
    const parent = await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const childA = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    expect(root.daemon.thread(childA)?.meta.parentThreadId).toBe(parent.threadId);

    // The parent closes (the closing turn auto-finals). The child then closes.
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, childA);

    // Exactly one wake for the child's close, carrying the exact parent IDs.
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${childA}`)));
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${childA}`));
    expect(wakes).toHaveLength(1);
    expect(String(wakes[0]!.message.content)).toContain(`Parent Thread ${parent.threadId}`);
    expect(String(wakes[0]!.message.content)).toContain(`parent Order ${parent.orderId}`);
    expect(wakes[0]!.options?.triggerTurn).toBe(true);

    // A second step against the now-closed parent, using the explicit IDs (no `current`).
    const second = await pi.tools.get("cafe_ask").execute("d2", { body: "step two", to: "worker", delegate: true, parentThreadId: parent.threadId, parentOrderId: parent.orderId });
    const childB = /threadId ([A-Z0-9]+)/.exec(second.content[0].text)?.[1]!;
    expect(childB).not.toBe(childA);
    expect(root.daemon.thread(childB)?.meta.parentThreadId).toBe(parent.threadId);
    expect(root.daemon.thread(childB)?.meta.parentOrderId).toBe(parent.orderId);

    // The final step reports through the explicit path (still no `current`).
    await untilClosed(c, childB);
    await waitFor(() => pi.sent.filter((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${childB}`)).length === 1);
    const childOrderId = root.daemon.thread(childB)!.meta.orderId;
    const replyTool = pi.tools.get("cafe_reply");
    await expect(replyTool.execute("wrong-child", { finalResult: true, reportThreadId: childB, reportOrderId: childOrderId, text: "not a recipient" }))
      .rejects.toThrow(/only a recipient of the original Order/);
    await expect(replyTool.execute("missing-thread", { finalResult: true, reportOrderId: childOrderId, text: "missing the Thread ID" }))
      .rejects.toThrow(/both original identifiers/);
    expect(root.daemon.thread(parent.threadId)!.meta.finalReport).toBeUndefined();
    const report = await replyTool.execute("r1", { finalResult: true, text: "feature complete: two steps done" });
    expect(String(report.content[0].text)).toContain("Report added");
    // The report projects `done` on the human parent Thread (no longer awaiting_report).
    await waitFor(async () => {
      const detail = await (await fetch(`http://${root.addr}/api/threads/${parent.threadId}`)).json() as { meta: { taskStatus?: string } };
      return detail.meta.taskStatus === "done";
    }, 5000);
  }, 30_000);

  it("still refuses delegate without a current Order and without explicit parent IDs", async () => {
    const { pi } = await setup();
    await expect(pi.tools.get("cafe_ask").execute("x", { body: "hi", to: "worker", delegate: true })).rejects.toThrow(/parent Thread and Order/);
  });

  // #260: one child close used to produce two triggerTurn messages (the delegation wake with no body,
  // plus the regular `asked` path with the body). One close must wake exactly once, carrying the body.
  it("wakes the front door exactly once per delegated child close, with the child's reply text", async () => {
    const { pi, c, root } = await setup();
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply(`CHILD-RESULT: did ${h.order.body.slice(0, 6)}`);
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const childA = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, childA);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(childA)), 5000);
    // Let any duplicate wake land before counting.
    await new Promise((r) => setTimeout(r, 600));
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
    expect(wakes).toHaveLength(1);
    const text = String(wakes[0]!.message.content);
    expect(text).toContain("CHILD-RESULT");
    expect(text).toContain(`Parent Thread ${parent.threadId}`);
    expect(text).toContain(`parent Order ${parent.orderId}`);
  }, 30_000);

  // r57: a child whose close reached this session more than 250 ms after its final reply woke twice:
  // the reply batch, then the close wake. The close wake alone carries the parent IDs, so the reply
  // of a delegated child is shown without waking and the close wakes once.
  it("wakes once when a delegated child's close arrives well after its final reply", async () => {
    const { pi, c, root } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await gate;
      await h.reply("SLOW-CLOSE-RESULT");
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const childA = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    await runTurn(pi, "delegated, waiting");
    // Hold every subscriber's copy of this child's close for 600 ms (a loaded machine or a slow link).
    const subs = (root.daemon as unknown as { subscribers: Map<string, Set<{ notify: (m: string, p: any) => void }>> }).subscribers;
    await waitFor(() => (subs.get(childA)?.size ?? 0) > 0);
    for (const peer of subs.get(childA)!) {
      const notify = peer.notify.bind(peer);
      peer.notify = (method: string, env: any) => {
        if (env?.event?.type === "order.closed") setTimeout(() => notify(method, env), 600);
        else notify(method, env);
      };
    }
    release();
    await untilClosed(c, childA);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Parent Thread ${parent.threadId}`)), 5000);
    await new Promise((r) => setTimeout(r, 400));
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
    expect(wakes).toHaveLength(1);
    expect(String(wakes[0]!.message.content)).toContain(`parent Order ${parent.orderId}`);
    // The answer itself still reached the session (shown without a wake, or carried by the wake).
    expect(pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("SLOW-CLOSE-RESULT"))).toBe(true);
  }, 30_000);

  // r57 (review): after a delegated child closed, a plain follow-up on its Thread must wake as an
  // ordinary ask (its reply), not be treated as the old child finishing again.
  it("a follow-up on a closed delegated child's Thread wakes with its reply", async () => {
    const { pi, c, root } = await setup();
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply(h.order.body.includes("again") ? "FOLLOW-UP-ANSWER" : "FIRST-ANSWER");
    });
    cleanup.push(() => worker.client.close());
    await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const child = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, child);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true), 5000);
    const before = pi.sent.length;
    await pi.tools.get("cafe_ask").execute("f1", { body: "ask again", threadId: child });
    await waitFor(() => pi.sent.slice(before).some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("FOLLOW-UP-ANSWER")), 5000);
    await new Promise((r) => setTimeout(r, 600));
    const later = pi.sent.slice(before).filter((s) => s.message.customType === "cafe-reply");
    expect(later.filter((s) => s.options?.triggerTurn === true)).toHaveLength(1);
    expect(later.some((s) => String(s.message.content).includes("Delegated child"))).toBe(false);
  }, 30_000);

  // #286: the delegation branch used to consume the child's close before the waiter saw it, so
  // `delegate + wait` never returned although the child was done.
  it("returns a delegated wait with the child's answer and the parent IDs, without a second wake", async () => {
    const { pi, c, root } = await setup();
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply("CHILD-ANSWER: branch dev at c727a30");
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "find out the branch", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const started = Date.now();
    const result = await pi.tools.get("cafe_ask").execute("dw", { body: "which branch?", to: "worker", delegate: true, wait: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    const text = String(result.content[0].text);
    expect(text).toContain("CHILD-ANSWER");
    expect(text).toMatch(/ done\./);
    expect(text).toContain(`parentThreadId: "${parent.threadId}"`);
    expect(text).toContain(`parentOrderId: "${parent.orderId}"`);
    await new Promise((r) => setTimeout(r, 600));
    // The answer came back in the tool result; no extra model turn for the same close (#260).
    expect(pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true)).toHaveLength(0);
  }, 30_000);

  it("stops a delegated wait on abort without cancelling the child, and still wakes once when it finishes", async () => {
    const { pi, c, root } = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await gate;
      await h.reply("CHILD-LATE: finished after the wait stopped");
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "build it", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const ac = new AbortController();
    const pending = pi.tools.get("cafe_ask").execute("da", { body: "slow step", to: "worker", delegate: true, wait: true }, ac.signal);
    let child = "";
    await waitFor(async () => {
      const page = await (await fetch(`http://${root.addr}/api/threads?parent=${parent.threadId}`)).json() as Array<{ threadId: string; status: string }>;
      child = page.find((m) => m.status === "working")?.threadId ?? "";
      return child !== "";
    });
    ac.abort();
    await expect(pending).rejects.toThrow(/work continues/);
    await new Promise((r) => setTimeout(r, 300));
    expect(root.daemon.thread(child)?.meta.status).not.toBe("cancelled");
    release();
    await untilClosed(c, child);
    expect(root.daemon.thread(child)?.meta.status).toBe("done");
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${child}`)), 5000);
    await new Promise((r) => setTimeout(r, 300));
    const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
    expect(wakes).toHaveLength(1);
    expect(String(wakes[0]!.message.content)).toContain("CHILD-LATE");
  }, 30_000);

  // r56 (#289): a busy or stuck target's heartbeat keeps its Order alive for hours; a blocking ask
  // must not hold the asker that long. Past the limit it returns, never cancels, and the late
  // answer still wakes this session once.
  it("returns a plain wait at the limit without cancelling, and the late answer wakes once (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "800";
    try {
      const { pi, root } = await setup();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
        await h.ack();
        await h.reply("PROGRESS: started", false);
        await gate;
        await h.reply("LATE-ANSWER: all clear");
      });
      cleanup.push(() => worker.client.close());
      const started = Date.now();
      const result = await pi.tools.get("cafe_ask").execute("wl", { body: "anything odd?", to: "worker", wait: true });
      expect(Date.now() - started).toBeLessThan(5_000);
      const text = String(result.content[0].text);
      expect(text).toMatch(/still running after 1 s; stopped waiting \(the Order is not cancelled\)/);
      expect(text).toContain("Do not resend");
      expect(text).toContain("PROGRESS: started");
      const threadId = /threadId ([A-Z0-9]+)/.exec(text)![1]!;
      await new Promise((r) => setTimeout(r, 300));
      expect(root.daemon.thread(threadId)?.meta.status).toBe("working");
      release();
      await waitFor(() => root.daemon.thread(threadId)?.meta.status === "done", 5000);
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("LATE-ANSWER")), 5000);
      await new Promise((r) => setTimeout(r, 600));
      const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
      expect(wakes).toHaveLength(1);
      expect(String(wakes[0]!.message.content)).toContain("LATE-ANSWER");
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 30_000);

  it("returns a delegated wait at the limit; the child keeps working and its close wakes once (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "800";
    try {
      const { pi, c, root } = await setup();
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
        await h.ack();
        await gate;
        await h.reply("CHILD-AFTER-LIMIT");
      });
      cleanup.push(() => worker.client.close());
      await c.ask({ body: "build it", to: "widgets", deadlineMs: 60_000 });
      await waitFor(() => orders(pi).length === 1);
      const result = await pi.tools.get("cafe_ask").execute("dl", { body: "slow step", to: "worker", delegate: true, wait: true });
      const text = String(result.content[0].text);
      expect(text).toContain("stopped waiting");
      const child = /threadId ([A-Z0-9]+)/.exec(text)![1]!;
      expect(root.daemon.thread(child)?.meta.status).toBe("working");
      release();
      await untilClosed(c, child);
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${child}`)), 5000);
      await new Promise((r) => setTimeout(r, 300));
      const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
      expect(wakes).toHaveLength(1);
      expect(String(wakes[0]!.message.content)).toContain("CHILD-AFTER-LIMIT");
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 30_000);

  // Review r56: a handed-back Order that ends without an answer, or is cancelled, was promised more.
  it("wakes once when a handed-back Order ends without an answer or is cancelled (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "800";
    try {
      const { pi, root } = await setup();
      // Each Order stays alive (heartbeats) well past the wait limit and never gets an answer.
      const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
        await h.ack();
        const stop = keepAlive(h, FAST.heartbeatIntervalMs);
        await new Promise((r) => setTimeout(r, 5_000));
        stop();
      });
      cleanup.push(() => worker.client.close());
      const first = await pi.tools.get("cafe_ask").execute("wf", { body: "first", to: "worker", wait: true });
      const t1 = /threadId ([A-Z0-9]+)/.exec(String(first.content[0].text))![1]!;
      expect(String(first.content[0].text)).toContain("Anything further will arrive");
      const o1 = /Order ([A-Z0-9]+) \(threadId/.exec(String(first.content[0].text))![1]!;
      // The person at this Host (Web/CLI) cancels it, not the asker.
      const operatorKey = readFileSync(join(root.home, "operator.key"), "utf8");
      await root.daemon.cancel(t1, o1, { loopback: true, operatorKey });
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("no answer will come")), 5000);
      const cancelWakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
      expect(cancelWakes).toHaveLength(1);
      expect(String(cancelWakes[0]!.message.content)).toContain(`Order`);
      // A second Order whose worker goes away: the Order closes without any reply.
      const second = await pi.tools.get("cafe_ask").execute("wg", { body: "second", to: "worker", wait: true });
      const t2 = /threadId ([A-Z0-9]+)/.exec(String(second.content[0].text))![1]!;
      expect(String(second.content[0].text)).toContain("stopped waiting");
      await worker.client.close();
      await waitFor(() => { const st = root.daemon.thread(t2)?.meta.status; return st !== undefined && st !== "working" && st !== "routing" && st !== "delivering"; }, 15_000);
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true && String(s.message.content).includes(`Order`) && (s.message.details as { threadId?: string })?.threadId === t2), 5000);
      await new Promise((r) => setTimeout(r, 400));
      expect(pi.sent.filter((s) => s.options?.triggerTurn === true && (s.message.details as { threadId?: string })?.threadId === t2)).toHaveLength(1);
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 40_000);

  // Review r56: a closed wait's limit must never fire later and replace a follow-up's entry.
  it("a wait that already closed leaves a later follow-up in the Thread alone (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "600";
    try {
      const { pi, root } = await setup();
      let n = 0;
      const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
        await h.ack();
        n += 1;
        if (n === 1) return h.decline("not mine");
        await new Promise((r) => setTimeout(r, 1_200));
        await h.reply("FOLLOWUP-ANSWER");
      });
      cleanup.push(() => worker.client.close());
      const first = await pi.tools.get("cafe_ask").execute("w1", { body: "quick", to: "worker", wait: true });
      expect(String(first.content[0].text)).not.toContain("stopped waiting");
      const threadId = /threadId ([A-Z0-9]+)/.exec(String(first.content[0].text))![1]!;
      await pi.tools.get("cafe_ask").execute("w2", { body: "then this", threadId });
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("FOLLOWUP-ANSWER")), 8_000);
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 30_000);

  it("keeps collect mode when a blocking ask is handed back (r56 #289)", async () => {
    const before = process.env.CAFE_ASK_WAIT_MS;
    process.env.CAFE_ASK_WAIT_MS = "800";
    try {
      const { pi, root } = await setup(undefined, { broadcastDeadlineMs: 20_000 });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      for (const name of ["one", "two"]) {
        const w = await barista(root.addr, identity(name, { description: "answers" }), async (h) => { await h.ack(); await gate; await h.reply(`ANSWER-${name}`); });
        cleanup.push(() => w.client.close());
      }
      const res = await pi.tools.get("cafe_ask").execute("wc", { body: "everyone", broadcast: true, collect: "all", wait: true });
      expect(String(res.content[0].text)).toContain("stopped waiting");
      release();
      await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("ANSWER-one") && String(s.message.content).includes("ANSWER-two")), 10_000);
      await new Promise((r) => setTimeout(r, 400));
      const wakes = pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true);
      expect(wakes).toHaveLength(1);
    } finally {
      if (before === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = before;
    }
  }, 30_000);

  it("injects a long delegated child's conclusion once, clipped for the model and whole for the person (v4-21)", async () => {
    const { pi, c, root } = await setup();
    const rootAddr = root.addr;
    const long = `CHILD-${"c".repeat(6_000)}-TAIL`;
    const worker = await barista(rootAddr, identity("worker", { description: "works" }), async (h) => { await h.ack(); await h.reply(long); });
    cleanup.push(() => worker.client.close());
    await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d421", { body: "step one", to: "worker", delegate: true });
    const child = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)![1]!;
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, child);
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true), 5000);
    await new Promise((r) => setTimeout(r, 600));
    const carrying = pi.sent.filter((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes("CHILD-"));
    expect(carrying).toHaveLength(1);
    const content = String(carrying[0]!.message.content);
    expect(content.length).toBeLessThan(5_500);
    expect(content).toContain("cafe_result(");
    expect(String((carrying[0]!.message.details as { fullText?: string }).fullText)).toContain(long);
  }, 30_000);

  // #260 (second defect): `delegation` was a single variable, so delegating a second child dropped
  // the first one's binding. Both children must come back with their own body and the same parent IDs.
  it("keeps a binding per delegated child so two children each wake with their own parent IDs", async () => {
    const { pi, c, root } = await setup();
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      await h.reply(`RESULT-${h.order.body}`);
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "fan out", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const a = await pi.tools.get("cafe_ask").execute("d1", { body: "alpha", to: "worker", delegate: true });
    const alpha = /threadId ([A-Z0-9]+)/.exec(a.content[0].text)?.[1]!;
    const b = await pi.tools.get("cafe_ask").execute("d2", { body: "bravo", to: "worker", delegate: true });
    const bravo = /threadId ([A-Z0-9]+)/.exec(b.content[0].text)?.[1]!;
    await runTurn(pi, "both delegated");
    await untilClosed(c, alpha, undefined, 20_000);
    await untilClosed(c, bravo, undefined, 20_000);
    await waitFor(() => pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true).length >= 2, 8000);
    for (const [child, body] of [[alpha, "RESULT-alpha"], [bravo, "RESULT-bravo"]] as const) {
      const wake = pi.sent.find((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn === true && String(s.message.content).includes(`Delegated child ${child}`));
      expect(wake, `no delegation wake for ${child}`).toBeTruthy();
      expect(String(wake!.message.content)).toContain(body);
      expect(String(wake!.message.content)).toContain(`Parent Thread ${parent.threadId}`);
      expect(String(wake!.message.content)).toContain(`parent Order ${parent.orderId}`);
    }
  }, 40_000);
});

// v4-22 (r48 live run B): an Agent asked a front door, which delegated, closed, and reported later.
// The asking session had stopped listening when its Order closed, so the report never reached it.
describe("a report reaches the Agent that asked (v4-22)", () => {
  async function reporter(root: Awaited<ReturnType<typeof setup>>["root"], opts: { holdFollowups?: boolean } = {}) {
    const { CafeClient } = await import("@cafe/protocol/client");
    const { teamResumeStore } = await import("@cafe/pi-extension");
    const { TeamSpec } = await import("@cafe/protocol");
    root.daemon.publishRoster(root.home, TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "orch", duty: "orchestrator", channels: ["lab"] }] }));
    const me = identity("orch", { team: "lab", teamChannel: "lab", member: "orch", duty: "orchestrator", channels: ["lab"], mode: "headless" });
    const held: Array<{ reply: (t: string, f?: boolean) => Promise<void> }> = [];
    const client = new CafeClient({ daemon: root.addr, resumeStore: teamResumeStore(me) });
    cleanup.push(() => client.close());
    client.onOrder((h) => void h.ack().then(() => {
      h.markDispatched?.();
      if (opts.holdFollowups && held.length === 0 && h.order.turn && h.order.turn > 1) { held.push(h); return; }
      return h.reply("delegated; I will report when it is done", true);
    }).catch(() => {}));
    await client.connect(me);
    return { client, held };
  }
  /** cafe_ask names the Thread in its text; the asked Order is that Thread's current Order. */
  const idsOf = async (root: Awaited<ReturnType<typeof setup>>["root"], out: any) => {
    const threadId = /threadId "?([0-9A-Z]{26})/.exec(JSON.stringify(out.content))?.[1];
    if (!threadId) throw new Error(`no threadId in ${JSON.stringify(out.content)}`);
    await waitFor(() => root.daemon.thread(threadId) !== undefined);
    return { threadId, orderId: root.daemon.thread(threadId)!.meta.orderId };
  };
  const reportWakes = (pi: ReturnType<typeof fakePi>) => pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.message.details?.event === "order.reported");

  it("wakes once for the first report after the asked Order closed; a later one is shown without a wake", async () => {
    const { pi, root } = await setup();
    const orch = await reporter(root);
    const asked = await idsOf(root, await pi.tools.get("cafe_ask").execute("a1", { body: "check the failed run", to: "orch", channel: "lab" }));
    await waitFor(() => root.daemon.thread(asked.threadId)?.meta.status === "done");
    await orch.client.report({ threadId: asked.threadId, orderId: asked.orderId, text: "rev says OK to merge" });
    await waitFor(() => reportWakes(pi).length === 1);
    expect(reportWakes(pi)[0]!.options.triggerTurn).toBe(true);
    expect(String(reportWakes(pi)[0]!.message.content)).toContain("rev says OK to merge");
    expect(String(reportWakes(pi)[0]!.message.content)).toMatch(/Report from orch#1@root on your earlier request/);
    await orch.client.report({ threadId: asked.threadId, orderId: asked.orderId, text: "correction: one nit left" });
    await waitFor(() => reportWakes(pi).length === 2);
    expect(reportWakes(pi)[1]!.options.triggerTurn).toBe(false);
  });

  it("keeps a report for an earlier Order when a follow-up is open in the same Thread", async () => {
    const { pi, root } = await setup();
    const orch = await reporter(root, { holdFollowups: true });
    const asked = await idsOf(root, await pi.tools.get("cafe_ask").execute("a2", { body: "check the failed run", to: "orch", channel: "lab" }));
    await waitFor(() => root.daemon.thread(asked.threadId)?.meta.status === "done");
    await pi.tools.get("cafe_ask").execute("a3", { body: "and the other one?", threadId: asked.threadId });
    await waitFor(() => orch.held.length === 1);
    await orch.client.report({ threadId: asked.threadId, orderId: asked.orderId, text: "first result" });
    await waitFor(() => reportWakes(pi).length === 1);
    expect(String(reportWakes(pi)[0]!.message.content)).toContain("first result");
    await orch.held[0]!.reply("second answer", true);
  });

  it("remembers an Order asked in wait mode", async () => {
    const { pi, root } = await setup();
    const orch = await reporter(root);
    const out = await pi.tools.get("cafe_ask").execute("a4", { body: "check the failed run", to: "orch", channel: "lab", wait: true });
    const { threadId, orderId } = await idsOf(root, out);
    await orch.client.report({ threadId, orderId, text: "waited result" });
    await waitFor(() => reportWakes(pi).length === 1);
  });

  it("catches up on a report sent while the asker was disconnected", async () => {
    const { pi, root } = await setup();
    const orch = await reporter(root);
    const asked = await idsOf(root, await pi.tools.get("cafe_ask").execute("a5", { body: "check the failed run", to: "orch", channel: "lab" }));
    await waitFor(() => root.daemon.thread(asked.threadId)?.meta.status === "done");
    const sender = root.daemon.registry.all().find((r) => r.name === "widgets")!;
    root.daemon.kick(sender.agentId);
    await waitFor(() => !root.daemon.registry.get(sender.agentId));
    await orch.client.report({ threadId: asked.threadId, orderId: asked.orderId, text: "sent while you were away" });
    await waitFor(() => reportWakes(pi).length === 1, 15_000);
    expect(String(reportWakes(pi)[0]!.message.content)).toContain("sent while you were away");
  }, 30_000);
});

// v4-22 §2.2: finishing an Order that another Agent asked.
describe("finalResult on an Agent's Order (v4-22)", () => {
  it("sends one final reply and no report", async () => {
    const { pi, root } = await setup();
    const asker = await barista(root.addr, identity("mon"));
    cleanup.push(() => asker.client.close());
    const res = await asker.client.ask({ body: "summarize the failures", to: "widgets" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    const out = await pi.tools.get("cafe_reply").execute("f1", { finalResult: true, text: "two failures, both typos" });
    expect(String(out.content[0].text)).toMatch(/Final reply sent/);
    await pi.fire("message_end", { type: "message_end", message: assistant("Sent.") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await untilClosed(asker.client, res.threadId, res.orderId);
    const events = root.daemon.thread(res.threadId)!.events.map((e) => e.event);
    expect(events.filter((e) => e.type === "order.replied")).toMatchObject([{ final: true, text: "two failures, both typos" }]);
    expect(events.some((e) => e.type === "order.reported")).toBe(false);
  });

  it("refuses when a delegated task of another Order woke this session after the active Order arrived", async () => {
    const { pi, c, root } = await setup();
    let finishChild!: () => Promise<void>;
    const worker = await barista(root.addr, identity("worker", { description: "works" }), async (h) => {
      await h.ack();
      finishChild = () => h.reply("CHILD-RESULT");
    });
    cleanup.push(() => worker.client.close());
    const parent = await c.ask({ body: "build the feature", to: "widgets", deadlineMs: 60_000 });
    await waitFor(() => orders(pi).length === 1);
    const first = await pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", delegate: true });
    const child = /threadId ([A-Z0-9]+)/.exec(first.content[0].text)?.[1]!;
    await runTurn(pi, "delegated, waiting");
    await untilClosed(c, parent.threadId, parent.orderId);
    await waitFor(() => typeof finishChild === "function");

    const asker = await barista(root.addr, identity("mon"));
    cleanup.push(() => asker.client.close());
    await asker.client.ask({ body: "status?", to: "widgets" });
    await waitFor(() => orders(pi).length === 2);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    await finishChild();
    await waitFor(() => pi.sent.some((s) => s.message.customType === "cafe-reply" && String(s.message.content).includes(`Delegated child ${child}`)));
    await expect(pi.tools.get("cafe_reply").execute("f2", { finalResult: true, text: "CHILD-RESULT summary" }))
      .rejects.toThrow(new RegExp(`reportThreadId: "${parent.threadId}".*reportOrderId: "${parent.orderId}"`));
    // Following the advice clears the ambiguity: report the delegated task, then finish the active Order.
    await pi.tools.get("cafe_reply").execute("r2", { reportThreadId: parent.threadId, reportOrderId: parent.orderId, text: "feature done" });
    const out = await pi.tools.get("cafe_reply").execute("f3", { finalResult: true, text: "status: feature done" });
    expect(String(out.content[0].text)).toMatch(/Final reply sent/);
  }, 30_000);
});

/** v4-25 (#293 b/c): pi's own dialog events make a TUI member say it is waiting for its person. */
describe("a TUI member waiting at a dialog (v4-25)", () => {
  it("reports the dialog, holds and then declines a new Order, and clears on answer", async () => {
    process.env.CAFE_INJECT_TIMEOUT_MS = "300";
    const { root, pi, c } = await setup();
    pi.setMode("tui");
    const me = () => root.daemon.registry.all().find((r) => r.address === "widgets#1@root");
    // A slash command opened the dialog while pi had no run: the session is still not free.
    await pi.fire("ui_prompt_start", { type: "ui_prompt_start", reason: "ui_prompt", kind: "select", title: "Pick A or B" }, dir);
    await waitFor(() => me()?.waitingFor?.title === "Pick A or B");
    expect(me()?.status).toBe("busy");
    const a = await c.ask({ body: "do it", to: "widgets" });
    const closed = await untilClosed(c, a.threadId);
    expect(orders(pi)).toHaveLength(0);
    const t = root.daemon.thread(a.threadId)!;
    const declined = t.events.find((e) => e.event.type === "order.declined");
    expect(declined?.event).toMatchObject({ reason: expect.stringContaining("waiting for an answer in its terminal: \"Pick A or B\"") });
    expect(closed).toBeDefined();
    await pi.fire("ui_prompt_end", { type: "ui_prompt_end", reason: "ui_prompt", kind: "select", title: "Pick A or B" }, dir);
    await waitFor(() => me()?.waitingFor === undefined);
    await waitFor(() => me()?.status === "idle");
  });

  it("wakes the observer once per dialog, however many digests list it", async () => {
    writeFileSync(join(dir, ".cafe"), "name: demo\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n    - { name: widgets, observer: true }\n");
    process.env.CAFE_TEAM_DIR = dir;
    process.env.CAFE_TEAM_MEMBER = "widgets";
    const { pi, root } = await setup(35);
    const { CafeClient } = await import("@cafe/protocol/client");
    const dev = new CafeClient({ daemon: root.addr });
    cleanup.push(() => dev.close());
    await dev.connect(identity("dev", { channels: ["demo"] }));
    await dev.setWaitingFor({ kind: "select", title: "Pick A or B", since: 99 });
    await waitFor(() => pi.sent.some((s) => s.options.triggerTurn && s.message.customType === "cafe-observation"), 5000);
    const wake = pi.sent.find((s) => s.message.customType === "cafe-observation")!;
    expect(wake.message.content).toContain('waiting for an answer in its terminal: "Pick A or B"');
    // The same dialog listed again (e.g. alongside a Thread change) does not wake a second time.
    await dev.setWaitingFor(undefined);
    await dev.setWaitingFor({ kind: "select", title: "Pick A or B", since: 99 });
    await new Promise((r) => setTimeout(r, 300));
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    expect(pi.sent.filter((s) => s.message.customType === "cafe-observation")).toHaveLength(1);
  });

  it("a cancel while the Order's own dialog is open tells the person at the terminal (r53)", async () => {
    const { root, pi, c } = await setup();
    pi.setMode("tui");
    const a = await c.ask({ body: "pick one", to: "widgets" });
    await waitFor(() => orders(pi).length === 1);
    pi.setIdle(false);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await pi.fire("ui_prompt_start", { type: "ui_prompt_start", reason: "ui_prompt", kind: "select", title: "Pick A or B" }, dir);
    await waitFor(() => root.daemon.registry.all().find((r) => r.address === "widgets#1@root")?.waitingFor?.orderId === a.orderId);
    await c.cancel(a.threadId);
    await waitFor(() => pi.notices.some((n) => n.includes("was cancelled")));
    const note = pi.notices.find((n) => n.includes("was cancelled"))!;
    expect(note).toContain('The dialog it opened ("Pick A or B") is still waiting: answer it or press Esc');
  });

  it("releases queued and newly delivered Orders while a cancelled custom dialog stays open", async () => {
    const { root, pi, c } = await setup();
    pi.setMode("tui");
    const first = await c.ask({ body: "open a manual dialog", to: "widgets" });
    await waitFor(() => orders(pi).length === 1);
    pi.setIdle(false);
    await pi.fire("agent_start", {}, dir);
    await pi.fire("message_end", { message: asCustom(orders(pi)[0]!) }, dir);
    await pi.fire("ui_prompt_start", { kind: "custom", title: "Pick a value" }, dir);
    await waitFor(() => root.daemon.agentsView().some((a) => a.waitingFor?.orderId === first.orderId));

    const queued = await c.ask({ body: "queued before cancel", to: "widgets" });
    await waitFor(() => root.daemon.thread(queued.threadId)?.events.some(({ event }) => event.type === "order.acked") === true);
    await c.cancel(first.threadId, first.orderId);
    const later = await c.ask({ body: "arrived after cancel", to: "widgets" });
    for (const order of [queued, later]) {
      await waitFor(() => root.daemon.thread(order.threadId)?.meta.status === "failed", 1_000);
      const events = root.daemon.thread(order.threadId)!.events;
      expect(events.find(({ event }) => event.type === "order.declined")?.event).toMatchObject({ unavailable: true, started: false });
      if (order === later) expect(events.some(({ event }) => event.type === "order.acked")).toBe(false);
    }
    expect(orders(pi)).toHaveLength(1);

    await pi.fire("ui_prompt_end", {}, dir);
    pi.setIdle(true);
    await pi.fire("agent_settled", { aborted: true }, dir);
    const next = await c.ask({ body: "after dismissal", to: "widgets" });
    await waitFor(() => orders(pi).length === 2);
    await runTurn(pi, "AFTER-DISMISSAL");
    expect(await untilClosed(c, next.threadId, next.orderId)).toContainEqual(expect.objectContaining({ event: expect.objectContaining({ type: "order.replied", text: "AFTER-DISMISSAL" }) }));
  });

  it("resends a rejected dialog decline when its durable Order is redelivered", async () => {
    vi.stubEnv("CAFE_AGENT_RESUME_FILE", join(dir, "resume.json"));
    cleanup.push(() => vi.unstubAllEnvs());
    const { root, pi, c } = await setup(undefined, { ackTimeoutMs: 15_000 });
    pi.setMode("tui");
    const first = await c.ask({ body: "open a prompt", to: "widgets" });
    await waitFor(() => orders(pi).length === 1);
    pi.setIdle(false);
    await pi.fire("agent_start", {}, dir);
    await pi.fire("message_end", { message: asCustom(orders(pi)[0]!) }, dir);
    await pi.fire("ui_prompt_start", { kind: "custom" }, dir);
    await waitFor(() => root.daemon.agentsView().some((a) => a.waitingFor?.orderId === first.orderId));
    await c.cancel(first.threadId, first.orderId);
    const agent = root.daemon.agentsView().find((a) => a.name === "widgets")!;
    let failed = 0;
    // Refuse the three submissions on this connection. Re-registration restores the real handler.
    const peer: Peer = (root.daemon as any).agents.get(agent.agentId);
    peer.on(Methods.orderDecline, () => { failed++; throw new RpcError("closed", "simulated interrupted send"); });
    const blocked = await c.ask({ body: "interrupted decline", to: "widgets" });
    await waitFor(() => failed === 3, 5_000);
    root.daemon.kick(agent.agentId);
    await waitFor(() => root.daemon.thread(blocked.threadId)?.meta.status === "failed", 3_500);
    expect(root.daemon.thread(blocked.threadId)!.events.filter(({ event }) => event.type === "order.declined"))
      .toEqual([expect.objectContaining({ event: expect.objectContaining({ unavailable: true, started: false }) })]);
    expect(orders(pi)).toHaveLength(1);
  });

  it("an Order withdrawn before the runtime reached it is rewritten before the model sees it (r53)", async () => {
    process.env.CAFE_INJECT_TIMEOUT_MS = "300";
    const { pi, c } = await setup();
    // Injected (pi queued it as a follow-up) but the session never starts it: the watchdog declines.
    const a = await c.ask({ body: "rename the widget", to: "widgets" });
    await waitFor(() => orders(pi).length === 1);
    await untilClosed(c, a.threadId);
    // pi delivers its queued message later anyway: the context the model gets says it was withdrawn.
    const message = asCustom(orders(pi)[0]!);
    const result = await pi.fire("context", { type: "context", messages: [user("hi"), message] }, dir) as { messages?: any[] } | undefined;
    expect(result?.messages?.[0]).toEqual(user("hi"));
    expect(String(result?.messages?.[1].content)).toMatch(/was withdrawn before you started it \(not picked up by the agent within/);
    expect(String(result?.messages?.[1].content)).not.toContain("rename the widget");
    // An Order the runtime did reach is left alone.
    const b = await c.ask({ body: "second", to: "widgets" });
    await waitFor(() => orders(pi).length === 2);
    await runTurn(pi, "done");
    await untilClosed(c, b.threadId);
    const again = await pi.fire("context", { type: "context", messages: [asCustom(orders(pi)[1]!)] }, dir) as { messages?: any[] } | undefined;
    expect(again?.messages).toBeUndefined();
  });

  it("uses the running tool as the title of a pi custom dialog and forgets it when the tool ends", async () => {
    const { root, pi } = await setup();
    pi.setMode("tui");
    const waiting = () => root.daemon.registry.all().find((r) => r.name === "widgets")?.waitingFor;
    const tool = { toolName: "ask_user_question", toolCallId: "a" };
    await pi.fire("tool_execution_start", tool, dir);
    await pi.fire("ui_prompt_start", { kind: "custom" }, dir);
    await waitFor(() => waiting()?.title === tool.toolName);
    await pi.fire("ui_prompt_end", {}, dir);
    await pi.fire("tool_execution_end", tool, dir);
    await pi.fire("ui_prompt_start", { kind: "custom" }, dir);
    await waitFor(() => waiting()?.kind === "custom" && !waiting()?.title);
  });

  it("reports only omp's built-in ask in a TUI and clears it on tool end", async () => {
    process.env.CAFE_HOST_AGENT = "omp";
    const { root, pi } = await setup();
    pi.setMode("tui");
    const waiting = () => root.daemon.registry.all().find((r) => r.name === "widgets")?.waitingFor;
    const other = { toolName: "ask_user_question", toolCallId: "other" };
    const ask = { toolName: "ask", toolCallId: "a", args: { html: "<form><fieldset><legend>Which branch?</legend><input name='branch'></fieldset></form>" } };
    await pi.fire("tool_execution_start", other, dir);
    await pi.fire("tool_execution_start", ask, dir);
    await waitFor(() => waiting()?.kind === "ask");
    expect(waiting()?.title).toBe("Which branch?");
    await pi.fire("tool_execution_end", other, dir);
    expect(waiting()?.kind).toBe("ask");
    await pi.fire("tool_execution_end", ask, dir);
    expect(waiting()).toBeUndefined();
  });

  it("asks OMP to abort the exact cancelled prompt and then answers another Order", async () => {
    process.env.CAFE_HOST_AGENT = "omp";
    const { root, pi, c } = await setup();
    pi.setMode("tui");
    const waiting = () => root.daemon.registry.all().find((r) => r.name === "widgets")?.waitingFor;
    const first = await c.ask({ body: "pick one", to: "widgets" });
    await waitFor(() => orders(pi).length === 1);
    pi.setIdle(false);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    const ask = { toolName: "ask", toolCallId: "cancelled-ask", args: { question: "Pick A or B" } };
    await pi.fire("tool_execution_start", ask, dir);
    await waitFor(() => waiting()?.orderId === first.orderId);
    let receiptArrived = false;
    const receipt = c.cancel(first.threadId, first.orderId).then((result) => {
      receiptArrived = true;
      return result;
    });
    await waitFor(() => pi.aborts() === 1);
    expect(pi.notices.at(-1)).toMatch(/was cancelled/);
    expect(pi.notices.at(-1)).not.toMatch(/press Esc/);
    expect(waiting()?.orderId).toBe(first.orderId);
    // Drive the OMP end events; the fake host does not close a real prompt.
    await pi.fire("tool_execution_end", ask, dir);
    expect(waiting()).toBeUndefined();
    expect(receiptArrived).toBe(false);
    pi.setIdle(true);
    await pi.fire("agent_end", { type: "agent_end", messages: [], willContinue: false }, dir);
    expect(await receipt).toMatchObject({ waiting: [{ omitTerminalActionHint: true }], recovered: ["widgets#1@root"] });
    const second = await c.ask({ body: "next task", to: "widgets" });
    await waitFor(() => orders(pi).length === 2);
    const reply = assistant("NEXT-ANSWER");
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[1]!) }, dir);
    await pi.fire("message_end", { type: "message_end", message: reply }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages: [reply], willContinue: false }, dir);
    expect((await untilClosed(c, second.threadId, second.orderId)).find((e) => e.event.type === "order.replied")?.event)
      .toMatchObject({ text: "NEXT-ANSWER", final: true });
  });

  it("a dialog in a headless (rpc) session costs no status traffic", async () => {
    const { root, pi } = await setup();
    await pi.fire("ui_prompt_start", { type: "ui_prompt_start", reason: "ui_prompt", kind: "confirm", title: "x" }, dir);
    await new Promise((r) => setTimeout(r, 200));
    expect(root.daemon.registry.all().find((r) => r.address === "widgets#1@root")?.waitingFor).toBeUndefined();
  });
});

// #304: a member ended its run with "I'll reply later"; the Order closed `done` and the later result
// had no way back. The result can be reported, and a run woken by something else is told how.
describe("a result that arrives after the Order closed (#304)", () => {
  async function answered(pi: ReturnType<typeof fakePi>, c: Awaited<ReturnType<typeof setup>>["c"], n = 1) {
    const res = await c.ask({ body: `job ${n}`, to: "widgets@root" });
    await waitFor(() => orders(pi).length === n);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await runTurn(pi, "the task runs in the background; no result yet");
    await closed;
    return res;
  }
  const start = async (pi: ReturnType<typeof fakePi>, extra: Record<string, unknown> = {}) =>
    (await pi.fire("before_agent_start", { type: "before_agent_start", prompt: "", systemPromptOptions: { sections: {} }, ...extra }, dir)) as { message?: any } | undefined;
  const background = { messageType: "custom", message: { role: "custom", customType: "background-task", content: "done" } };

  it("cafe_reply({ finalResult, reportThreadId, reportOrderId }) with no active Order reports the late result", async () => {
    const { root, pi, c } = await setup();
    const res = await answered(pi, c);
    const out = await pi.tools.get("cafe_reply").execute("l1", { finalResult: true, reportThreadId: res.threadId, reportOrderId: res.orderId, text: "LONG-DONE" });
    expect(String(out.content[0].text)).toMatch(/Report added/);
    expect(root.daemon.thread(res.threadId)!.meta.finalReport).toMatchObject({ orderId: res.orderId, text: "LONG-DONE" });
  });

  it("reports two earlier results in reverse order while another Order is active", async () => {
    const { root, pi, c } = await setup();
    const a = await answered(pi, c);
    const b = await answered(pi, c, 2);
    const next = await c.ask({ body: "job C", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 3);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    const report = (source: typeof a, text: string) => pi.tools.get("cafe_reply").execute("late-result", {
      reportThreadId: source.threadId, reportOrderId: source.orderId, text,
    });
    for (const ids of [{ reportThreadId: "", reportOrderId: "" }, { reportOrderId: "" }, { reportThreadId: "" }]) {
      await expect(pi.tools.get("cafe_reply").execute("empty-selector", { ...ids, text: "not an interim" }))
        .rejects.toThrow(/both original identifiers/);
    }
    await report(b, "RESULT-B");
    await report(a, "RESULT-A");
    await report(a, "RESULT-A");
    await pi.fire("message_end", { type: "message_end", message: assistant("RESULT-C") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    await untilClosed(c, next.threadId, next.orderId);
    for (const [source, text] of [[a, "RESULT-A"], [b, "RESULT-B"]] as const) {
      const reports = root.daemon.thread(source.threadId)!.events.filter((e) => e.event.type === "order.reported");
      expect(reports).toEqual([expect.objectContaining({ orderId: source.orderId, event: expect.objectContaining({ text }) })]);
    }
    const cEvents = root.daemon.thread(next.threadId)!.events;
    expect(cEvents.filter((e) => e.event.type === "order.reported")).toEqual([]);
    expect(cEvents.filter((e) => e.event.type === "order.replied").map((e) => e.event)).toEqual([
      expect.objectContaining({ final: true, text: "RESULT-C" }),
    ]);
  });

  it("the same call is still refused for a cancelled Order (v4-29)", async () => {
    const { pi, c } = await setup();
    const b = await c.ask({ body: "long task", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await c.cancel(b.threadId);
    await waitFor(() => pi.notices.some((n) => n.includes("was cancelled")));
    await expect(pi.tools.get("cafe_reply").execute("l2", { finalResult: true, reportThreadId: b.threadId, reportOrderId: b.orderId, text: "x" }))
      .rejects.toThrow(/cancelled/);
  });

  it("tells a run woken by something else which Order it last finished, once, without waking anything", async () => {
    const { pi, c } = await setup();
    const res = await answered(pi, c);
    // cafe's own wakes carry their own instructions and do not use up the note.
    expect((await start(pi, { messageType: "custom", message: { role: "custom", customType: "cafe-reply" } }))?.message).toBeUndefined();
    const sent = pi.sent.length;
    const note = (await start(pi, background))?.message;
    expect(note).toMatchObject({ customType: "cafe-late-result", display: true });
    expect(String(note.content)).toContain(`cafe_reply({ reportThreadId: "${res.threadId}", reportOrderId: "${res.orderId}", text })`);
    expect(pi.sent).toHaveLength(sent);
    expect((await start(pi, background))?.message).toBeUndefined();
  });

  it("says nothing to a person's own prompt in a TUI, after 6 hours, or while a newer Order is active", async () => {
    const { pi, c } = await setup();
    await answered(pi, c);
    pi.setMode("tui");
    expect((await start(pi, { messageType: "user", prompt: "hello" }))?.message).toBeUndefined();
    pi.setMode("rpc");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 60_000 + 1000);
    try {
      expect((await start(pi, background))?.message).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
    await c.ask({ body: "next", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 2);
    expect((await start(pi, { messageType: "custom", message: asCustom(orders(pi)[1]!) }))?.message).toBeUndefined();
    expect((await start(pi, background))?.message).toBeUndefined();
  });

  it("points only at the most recent Order: a newer one that did not finish drops the older note", async () => {
    const { pi, c } = await setup();
    await answered(pi, c);
    const next = await c.ask({ body: "next", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 2);
    const closed = untilClosed(c, next.threadId, next.orderId);
    await run(pi, [asCustom(orders(pi)[1]!)]);
    await closed;
    expect((await start(pi, background))?.message).toBeUndefined();
  });

  it("adds the note to omp's first model context when a background wake skips before_agent_start", async () => {
    process.env.CAFE_HOST_AGENT = "omp";
    const { pi, c } = await setup();
    const res = await c.ask({ body: "job", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, res.threadId, res.orderId);
    await runTurn(pi, "no result yet");
    await closed;
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    const messages = [background.message];
    const context = { type: "context", messages };
    const result = await pi.fire("context", context, dir) as { messages: typeof messages } | undefined;
    expect(result?.messages.at(-1)?.content).toContain(res.orderId);
    expect(await pi.fire("context", context, dir)).toBeUndefined();
  });

  it("an explicit cafe_reply({ finalResult }) finishes the Order for the note too", async () => {
    const { pi, c } = await setup();
    const res = await c.ask({ body: "job", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await pi.tools.get("cafe_reply").execute("l3", { finalResult: true, text: "started it" });
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    expect(String((await start(pi, background))?.message?.content)).toContain(res.orderId);
  });
});
