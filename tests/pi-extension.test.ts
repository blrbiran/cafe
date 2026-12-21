import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { DIALOG_STEER_TEXT, Methods, TeamSpec } from "@cafe/protocol";
import { Peer, RpcError } from "@cafe/protocol/peer";
import cafe, { describeThreadEvent, formatHistory, isOrderMessage, orderPrompt } from "@cafe/pi-extension";
import { envelope, type EventInput } from "./fixtures/envelopes.ts";
import { barista, identity, startDaemon, untilClosed, waitFor } from "./helpers.ts";
import { asCustom, assistant, fakePi, orders, usePiExtensionFixture, user } from "./harness/pi-extension.ts";

let dir: string;
const { cleanup, setup, run, runTurn } = usePiExtensionFixture((cwd) => { dir = cwd; });

it("returns the exact failed Order reference when cafe_ask recorded an unsuccessful route", async () => {
  const { pi, root } = await setup();
  const result = pi.tools.get("cafe_ask").execute("ask", { body: "miss", to: "unregistered-target" });
  await expect(result).rejects.toMatchObject({
    code: "unknown_team", threadId: expect.any(String), orderId: expect.any(String),
  });
  const [failed] = root.daemon.store.threads.list(1);
  await expect(result).rejects.toMatchObject({ threadId: failed?.threadId, orderId: failed?.orderId });
});

it.each(["tui", "rpc"])("refuses to register under a roster's document name without a member in %s mode (#341)", async (mode) => {
  mkdirSync(join(dir, "dev$work"));
  writeFileSync(join(dir, ".cafe"), "name: teamlab\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n    - { name: dev, duty: developer, dir: 'dev$work' }\n");
  const root = await startDaemon("root", { mode: "root" });
  cleanup.push(root.stop);
  process.env.CAFE_DAEMON = root.addr;
  process.env.CAFE_HOST_AGENT = "omp";
  const pi = fakePi();
  pi.setMode(mode);
  cafe(pi.api as any);
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, dir);
  expect(pi.notices.at(-1)).toContain("declares team teamlab");
  expect(pi.notices.at(-1)).toContain("/cafe-team <name>");
  expect(pi.notices.at(-1)).toContain("CAFE_TEAM_MEMBER");
  expect(pi.statuses.at(-1)).toContain("not registered");
  // Nothing borrowed the roster's name: no teamlab#N Barista, and no member was invented.
  expect(root.daemon.registry.all().filter((r) => r.host === "root")).toHaveLength(0);
  await expect(pi.tools.get("cafe_ask").execute("ask", { body: "hi" }))
    .rejects.toThrow(/declares team teamlab.*\/cafe-team <name>/);
  await pi.runCommand("cafe-team", "orch", dir);
  expect(pi.notices.at(-1)).toContain(`CAFE_TEAM_MEMBER='orch' CAFE_TEAM_DIR='${dir}' omp --resume`);
  await pi.runCommand("cafe-team", "dev", dir);
  expect(pi.notices.at(-1)).toContain(`cd '${join(dir, "dev$work")}' && CAFE_TEAM_MEMBER='dev'`);
  expect(pi.notices.at(-1)).not.toContain("--resume");
  expect(process.env.CAFE_TEAM_MEMBER).toBeUndefined();
  expect(process.env.CAFE_TEAM_DIR).toBeUndefined();
});

it("does not register a terminal after shutdown interrupted its startup (#341)", async () => {
  writeFileSync(join(dir, ".cafe"), "name: closing-terminal\nrole: barista\n");
  const root = await startDaemon("root", { mode: "root" });
  cleanup.push(root.stop);
  process.env.CAFE_DAEMON = root.addr;
  const pi = fakePi();
  pi.setMode("tui");
  cafe(pi.api as any);
  let arrived!: () => void;
  const waiting = new Promise<void>((resolve) => { arrived = resolve; });
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const request = Peer.prototype.request;
  const hold = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, payload, timeoutMs) {
    if (method === Methods.agentRegister) {
      arrived();
      await released;
    }
    return request.call(this, method, payload, timeoutMs);
  });
  const start = pi.fire("session_start", { type: "session_start", reason: "startup" }, dir);
  try {
    await waiting;
    await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir);
    release();
    await start;
    expect(root.daemon.registry.all().some((r) => r.name === "closing-terminal")).toBe(false);
  } finally {
    release();
    hold.mockRestore();
    await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir);
  }
});

it("lets an explicit Customer in a roster directory keep asking (#341)", async () => {
  writeFileSync(join(dir, ".cafe"), "name: widgets\nrole: customer\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n");
  const root = await startDaemon("root", { mode: "root" });
  cleanup.push(root.stop);
  process.env.CAFE_DAEMON = root.addr;
  const pi = fakePi();
  pi.setMode("tui");
  cafe(pi.api as any);
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, dir);
  cleanup.push(() => pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir));
  expect(root.daemon.registry.all()).toContainEqual(expect.objectContaining({ name: "widgets", role: "customer" }));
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
    expect(events.some(({ event }) => event.type === "order.replied")).toBe(false);
    expect(events.find(({ event }) => event.type === "order.declined")?.event).toMatchObject({ unavailable: true });
  });

  it("submits one final result for the exact active human Order", async () => {
    const { pi, root } = await setup();
    const res = await root.daemon.createOrder({ kind: "order", body: "report on billing", to: "widgets" }, undefined, "e".repeat(64));
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    const submit = (value: string) => pi.tools.get("cafe_reply").execute("result", { text: value, finalResult: true });
    const result = await submit("Billing checked.");
    expect(result.content[0].text).toBe("Final reply sent.");
    await expect(submit("A second result")).rejects.toThrow(/already submitted/i);
    await pi.fire("message_end", { type: "message_end", message: assistant("Tool submitted the report.") }, dir);
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    const thread = root.daemon.thread(res.threadId)!;
    expect(thread.events.filter(({ event }) => event.type === "order.replied").map(({ event }) => event)).toMatchObject([
      { final: true, text: "Billing checked." },
    ]);
    // #348: the final reply is the result; no report repeats it.
    expect(await root.daemon.orderResult(res.threadId, res.orderId)).toMatchObject({ reports: [], replies: [{ text: "Billing checked." }] });
  });

  it("keeps an explicitly deferred human result pending until the member reports (#304)", async () => {
    const { pi, root } = await setup();
    const { threadId, orderId } = await root.daemon.createOrder({ kind: "order", body: "check billing", to: "widgets" }, undefined, "e".repeat(64));
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi).at(-1)!) }, dir);
    const reply = pi.tools.get("cafe_reply");
    const params = { text: "Waiting for the bill to post.", finalResult: true, resultPending: true };
    const request = Peer.prototype.request;
    const lostReceipt = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, payload, timeoutMs) {
      const response = await request.call(this, method, payload, timeoutMs);
      if (method === Methods.orderDefer) throw new RpcError("closed", "connection closed after commit");
      return response;
    });
    try {
      const uncertain = await reply.execute("defer", params);
      expect(uncertain.content[0].text).toContain("could not confirm");
    } finally {
      lostReceipt.mockRestore();
    }
    const pending = await reply.execute("defer-retry", params);
    expect(pending.content[0].text).toContain("Result marked pending");
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    expect(await root.daemon.orderResult(threadId, orderId)).toMatchObject({ status: "done", taskStatus: "awaiting_report", reports: [] });
    await reply.execute("report", { text: "The bill posted.", reportThreadId: threadId, reportOrderId: orderId });
    expect(await root.daemon.orderResult(threadId, orderId)).toMatchObject({ reports: [{ text: "The bill posted." }] });
    expect(await root.daemon.orderResult(threadId, orderId)).not.toHaveProperty("resultPending");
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

  it.each(["pi", "omp"] as const)("settles partial work and queued Orders when shutdown arrives first (%s)", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi, c, root } = await setup();
    const active = await c.ask({ body: "check the parser", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const activeClosed = untilClosed(c, active.threadId, active.orderId);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    const answer = assistant("Parser tests passed.");
    await pi.fire("message_end", { type: "message_end", message: answer }, dir);
    const queued = await c.ask({ body: "check the integration suite", to: "widgets@root" });
    await waitFor(() => root.daemon.thread(queued.threadId)?.events.some(({ event }) => event.type === "order.acked") === true);
    const queuedClosed = untilClosed(c, queued.threadId, queued.orderId);
    await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir);
    if (host === "pi") await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    else await pi.fire("agent_end", { type: "agent_end", messages: [answer] }, dir);
    const events = (await activeClosed).map(({ event }) => event);
    expect(events.filter(({ type }) => type === "order.replied")).toMatchObject([{ final: false, text: "Parser tests passed." }]);
    expect(events.find(({ type }) => type === "order.declined")).toMatchObject({ reason: expect.stringMatching(/shutting down/), started: true });
    expect((await queuedClosed).find(({ event }) => event.type === "order.declined")?.event).toMatchObject({ unavailable: true, started: false });
    expect(orders(pi)).toHaveLength(1);
  });

  it("preserves an in-flight defer with a lost receipt during shutdown", async () => {
    const { pi, root } = await setup();
    const { threadId, orderId } = await root.daemon.createOrder({ kind: "order", body: "check billing", to: "widgets" }, undefined, "e".repeat(64));
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    let loseReceipt!: () => void;
    const receipt = new Promise<void>((resolve) => { loseReceipt = resolve; });
    let markCommitted!: () => void;
    const committed = new Promise<void>((resolve) => { markCommitted = resolve; });
    const declineAttempts: unknown[] = [];
    const request = Peer.prototype.request;
    const hold = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, params, timeoutMs) {
      if (method === Methods.orderDecline) declineAttempts.push(params);
      const response = await request.call(this, method, params, timeoutMs);
      if (method === Methods.orderDefer) {
        markCommitted();
        await receipt;
        throw new RpcError("closed", "connection closed after commit");
      }
      return response;
    });
    try {
      const submit = pi.tools.get("cafe_reply").execute("defer", { text: "Waiting for the bill.", finalResult: true, resultPending: true });
      await committed;
      const closing = pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir);
      loseReceipt();
      expect((await submit).content[0].text).toContain("could not confirm");
      await closing;
      expect(await root.daemon.orderResult(threadId, orderId)).toMatchObject({ status: "done", taskStatus: "awaiting_report" });
      expect(declineAttempts).toEqual([]);
    } finally {
      loseReceipt();
      hold.mockRestore();
    }
  });

  it("does not replace an uncertain defer after a definitively rejected retry", async () => {
    const { pi, root } = await setup();
    const { threadId, orderId } = await root.daemon.createOrder({ kind: "order", body: "check billing", to: "widgets" }, undefined, "e".repeat(64));
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    const request = Peer.prototype.request;
    let attempts = 0;
    const loseThenReject = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, params, timeoutMs) {
      if (method !== Methods.orderDefer) return request.call(this, method, params, timeoutMs);
      if (++attempts > 1) throw new RpcError("not_registered", "retry did not reach the Order");
      await request.call(this, method, params, timeoutMs);
      throw new RpcError("closed", "connection closed after commit");
    });
    const reply = pi.tools.get("cafe_reply");
    const params = { text: "Waiting for the bill.", finalResult: true, resultPending: true };
    try {
      expect((await reply.execute("defer", params)).content[0].text).toContain("could not confirm");
      await expect(reply.execute("retry", params)).rejects.toThrow("retry did not reach the Order");
      await pi.fire("message_end", { type: "message_end", message: assistant("I'll report later.") }, dir);
      await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
      expect(root.daemon.thread(threadId)?.events.filter(({ event }) => event.type === "order.replied").map(({ event }) => event)).toMatchObject([
        { final: true, resultPending: true, text: "Waiting for the bill." },
      ]);
      expect(await root.daemon.orderResult(threadId, orderId)).toMatchObject({ taskStatus: "awaiting_report" });
    } finally {
      loseThenReject.mockRestore();
    }
  });

  it("falls back to the shutdown decline when an explicit decline was rejected", async () => {
    const { pi, c } = await setup();
    const order = await c.ask({ body: "check the parser", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    const closed = untilClosed(c, order.threadId, order.orderId);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    const request = Peer.prototype.request;
    const reject = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, params, timeoutMs) {
      if (method === Methods.orderDecline && (params as { reason?: string }).reason === "not mine") throw new RpcError("bad_request", "decline rejected");
      return request.call(this, method, params, timeoutMs);
    });
    try {
      await expect(pi.tools.get("cafe_decline").execute("decline", { reason: "not mine" })).rejects.toThrow("decline rejected");
      await pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir);
      const events = (await closed).map(({ event }) => event);
      expect(events.find(({ type }) => type === "order.declined")).toMatchObject({ unavailable: true, reason: expect.stringMatching(/shutting down/) });
    } finally {
      reject.mockRestore();
    }
  });

  it("does not abort a new human run when the previous Order is cancelled during its final RPC", async () => {
    const { pi, c } = await setup();
    pi.setMode("tui");
    const order = await c.ask({ body: "check the parser", to: "widgets@root" });
    await waitFor(() => orders(pi).length === 1);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: asCustom(orders(pi)[0]!) }, dir);
    await pi.fire("message_end", { type: "message_end", message: assistant("The parser passed.") }, dir);
    let markInFlight!: () => void;
    const inFlight = new Promise<void>((resolve) => { markInFlight = resolve; });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const request = Peer.prototype.request;
    const hold = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method, params, timeoutMs) {
      if (method === Methods.orderReply) { markInFlight(); await held; }
      return request.call(this, method, params, timeoutMs);
    });
    const settling = pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    try {
      await inFlight;
      pi.setIdle(false);
      await pi.fire("agent_start", { type: "agent_start" }, dir);
      const cancelled = c.cancel(order.threadId, order.orderId);
      await waitFor(() => pi.notices.some((note) => /cancelled by/.test(note)));
      expect(pi.aborts()).toBe(0);
      pi.setIdle(true);
      await cancelled;
    } finally {
      release();
      await settling;
      hold.mockRestore();
    }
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
    // #410: a managed observer asks for each failed Order before it wakes.
    await waitFor(() => pi.sent.some((s) => s.options.triggerTurn));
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
    await waitFor(() => pi.sent.some((s) => s.options.triggerTurn));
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

  it("attributes an operator override in the asker's exact review read", async () => {
    const { pi, root } = await setup();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const reviewer = await barista(root.addr, identity("reviewer"), async (h) => { await h.ack(); await hold; });
    cleanup.push(() => { release(); reviewer.client.close(); });
    const sent = await pi.tools.get("cafe_ask").execute("review", { body: "review the release", to: "reviewer" });
    const [, orderId, threadId] = /Order (\S+) sent \(threadId ([^)]+)\)/.exec(sent.content[0].text)!;
    await waitFor(() => root.daemon.thread(threadId!)?.meta.status === "working");
    const reply = await fetch(`http://${root.addr}/api/threads/${threadId}/orders/${orderId}/reply`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cafe-operator-key": readFileSync(join(root.home, "operator.key"), "utf8") },
      body: JSON.stringify({ agent: reviewer.rec.address, text: "reviewed by the operator" }),
    });
    expect(reply.status).toBe(200);
    const result = await pi.tools.get("cafe_result").execute("read-review", { threadId, orderId });
    expect(result.content[0].text).toContain(`## ${reviewer.rec.address} (operator override) [reply `);
    expect(result.content[0].text).toContain("reviewed by the operator");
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

  it.each(["timeout", "decline", "empty"] as const)("keeps exact evidence for a required review that returns %s (#350)", async (outcome) => {
    const { pi, root } = await setup();
    const saved = process.env.CAFE_ASK_WAIT_MS;
    if (outcome === "timeout") process.env.CAFE_ASK_WAIT_MS = "800";
    cleanup.push(() => {
      if (saved === undefined) delete process.env.CAFE_ASK_WAIT_MS;
      else process.env.CAFE_ASK_WAIT_MS = saved;
    });
    const reviewer = await barista(root.addr, identity("reviewer"), async (handle) => {
      await handle.ack();
      if (outcome === "decline") await handle.decline("the test evidence is incomplete");
      if (outcome === "empty") await handle.reply("", true);
    });
    cleanup.push(() => reviewer.client.close());
    const wait = await pi.tools.get("cafe_ask").execute("required-review", { body: "Review this work before delivery", to: "reviewer", wait: true });
    const message = String(wait.content[0].text);
    const [, orderId, threadId] = /Order ([A-Z0-9]+) \(threadId ([A-Z0-9]+)\)/.exec(message)!;
    const exact = await root.daemon.orderResult(threadId!, orderId!);
    const read = await pi.tools.get("cafe_result").execute("exact-review", { threadId, orderId });
    const evidence = String(read.content[0].text);
    expect(evidence).toContain(`Order ${orderId} (threadId ${threadId})`);
    expect(evidence).not.toContain("(result report)");
    if (outcome === "timeout") {
      expect(message).toContain("stopped waiting");
      expect(exact).toMatchObject({ status: "working", replies: [], reports: [] });
    } else if (outcome === "decline") {
      expect(message).toContain("the test evidence is incomplete");
      expect(evidence).toContain("the test evidence is incomplete");
      expect(exact).toMatchObject({ status: "failed", replies: [], reports: [] });
    } else {
      expect(exact).toMatchObject({ status: "done", replies: [{ text: "" }], reports: [] });
    }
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
    // #265: bravo deliberately acks late (150 ms) and answers 500 ms later; the generous FAST ack
    // lease and broadcast deadline leave room for that on a loaded machine.
    const { pi, root } = await setup();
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
    const raw = envelope({ type: "order.replied", agentId: "dev1", assignmentId: "a1", text: "reverseText implemented in src/index.js", final: true, awaitingOwner: true }, { eventId: "e1", host: "h", at: 1 });
    const accepted = envelope({ type: "order.final-accepted", agentId: "dev1", assignmentId: "a1", replyEventId: "e1", text: "reverseText implemented in src/index.js" }, { eventId: "e2", host: "h", at: 1 });
    const addr = (id: string) => (id === "dev1" ? "dev#1@root" : id);

    expect(describeThreadEvent(raw, addr)).toBeUndefined();
    const shown = describeThreadEvent(accepted, addr);
    expect(shown).toContain("dev#1@root");
    expect(shown).toContain("reverseText implemented in src/index.js");
  });

  // v4-22 rev.3 (r49 run C): a close with linked work still running tells the asker a report is
  // coming instead of inviting a follow-up.
  it("says a delegated task is still running when the close carries linkedOpen", () => {
    const env = (event: EventInput) => envelope(event, { eventId: "e", host: "h", at: 1 });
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
    const decline = events.find((e) => e.event.type === "order.declined")?.event;
    expect(decline).toMatchObject({ reason: "no answer produced", unavailable: true });
    expect(decline).not.toHaveProperty("started");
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
    expect(events.find((e) => e.event.type === "order.declined")?.event).toMatchObject({ reason: "human took over the run before an answer was produced", unavailable: true });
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

  it("a headless abort after a dialog steer reports interruption without inferring the cause (#484)", async () => {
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
    expect(declined?.reason).toMatch(/^the run was interrupted/);
    expect(declined?.reason).not.toMatch(/human took over|dialog/);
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
