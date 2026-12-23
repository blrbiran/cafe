import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Methods } from "@cafe/protocol";
import { Peer, RpcError } from "@cafe/protocol/peer";
import cafe from "@cafe/pi-extension";
import { barista, identity, untilClosed, waitFor, tempDir } from "./helpers.ts";
import { asCustom, assistant, fakePi, orders, usePiExtensionFixture, user } from "./harness/pi-extension.ts";

let dir: string;
const { cleanup, setup, runTurn } = usePiExtensionFixture((cwd) => { dir = cwd; });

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
  it.each(["pi", "omp"])("shows the unbound team refusal and launch hint in %s /cafe status (#341)", async (runtime) => {
    process.env.CAFE_HOST_AGENT = runtime;
    process.env.CAFE_DAEMON = "127.0.0.1:9";
    writeFileSync(join(dir, ".cafe"), "name: teamlab\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n");
    const pi = fakePi();
    pi.setMode("tui");
    cafe(pi.api as any);
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request"));
    try {
      await pi.fire("session_start", { type: "session_start", reason: "startup" }, dir);
      await pi.runCommand("cafe", "status", dir);
      expect(pi.notices.at(-1)).toMatch(/not connected.*team teamlab.*no member identity/);
      expect(pi.notices.at(-1)).toMatch(/Next: run \/cafe-team <name>.*CAFE_TEAM_MEMBER.*CAFE_TEAM_DIR/);
      await expect(pi.tools.get("cafe_agents").execute("t", {})).rejects.toThrow(/no member identity.*Next: run \/cafe-team <name>/);
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
  });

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

    await expect(pi.tools.get("cafe_agents").execute("t", {})).rejects.toThrow(/not connected[\s\S]*fix the file in place/);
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
    const prompt = asCustom(orders(pi)[0]!);
    const first = { role: "assistant", content: [], timestamp: Date.now(), stopReason: "length" };
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    await pi.fire("message_end", { type: "message_end", message: prompt }, dir);
    await pi.fire("message_end", { type: "message_end", message: first }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages: [prompt, first], willContinue: true }, dir);
    expect(root.daemon.thread(res.threadId)?.events.some(({ event }) => event.type === "order.replied")).toBe(false);
    await pi.fire("agent_start", { type: "agent_start" }, dir);
    const final = { ...assistant("12 widgets"), timestamp: Date.now() };
    await pi.fire("message_end", { type: "message_end", message: final }, dir);
    await pi.fire("agent_end", { type: "agent_end", messages: structuredClone([prompt, first, final]) }, dir);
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
    expect(events.find((e) => e.event.type === "order.declined")?.event).toMatchObject({ reason: expect.stringMatching(/^the run was interrupted/), unavailable: true });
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
    const decline = events.find((e) => e.event.type === "order.declined")?.event;
    expect(decline).toMatchObject({ reason: "stopped at the terminal before an answer was produced", unavailable: true });
    expect(decline).not.toHaveProperty("started");
  });
});

describe("customer enrollment (#368)", () => {
  it.each(["pi", "omp"])("shows an ask-only customer in %s when no .cafe is found", async (host) => {
    process.env.CAFE_HOST_AGENT = host;
    const { pi: receiver, root } = await setup();
    const cwd = tempDir(cleanup, "cafe-ext-no-identity-");
    const pi = fakePi();
    pi.setMode("tui");
    cafe(pi.api as any);
    cleanup.push(() => pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, cwd));
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, cwd);
    const record = root.daemon.registry.all().find((entry) => entry.cwd === cwd);
    expect(record).toMatchObject({ role: "customer", agent: host });

    await pi.runCommand("cafe", "ask Can you check the widgets?", cwd);
    await waitFor(() => orders(receiver).length === 1);
    expect(orders(receiver)[0]?.message.details.order.body).toBe("Can you check the widgets?");

    expect.soft(pi.statuses.at(-1)).toBe("☕ cafe: customer (no .cafe)");
    await pi.runCommand("cafe", "status", cwd);
    const status = pi.notices.at(-1);
    expect.soft(status).toContain("role: customer");
    expect.soft(status).toMatch(/no \.cafe.*ask-only.*cannot receive Orders/);
    expect.soft(status).toContain("The Web Agents page includes this session in its customer count.");
    expect.soft(status).not.toContain(record!.address);

    const sections: Record<string, string> = {};
    const prompt = await pi.fire("before_agent_start", host === "omp"
      ? { type: "before_agent_start", systemPrompt: ["base"] }
      : { type: "before_agent_start", systemPromptOptions: { sections } }, cwd) as { systemPrompt: string[] } | undefined;
    const context = host === "omp" ? prompt?.systemPrompt[1] : sections.cafe;
    expect.soft(context).toMatch(/customer.*ask-only.*cannot receive Orders/);
    expect.soft(context).toContain(".cafe");
    expect.soft(context).not.toContain(record!.address);
  });

  it("keeps the configured customer's address when .cafe is inherited", async () => {
    const { root } = await setup();
    const parent = tempDir(cleanup, "cafe-ext-customer-");
    writeFileSync(join(parent, ".cafe"), "name: shopper\nrole: customer\n");
    const cwd = join(parent, "nested");
    mkdirSync(cwd);
    const pi = fakePi();
    cafe(pi.api as any);
    cleanup.push(() => pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, cwd));
    await pi.fire("session_start", { type: "session_start", reason: "startup" }, cwd);
    const record = root.daemon.registry.all().find((entry) => entry.cwd === cwd);
    expect(record).toMatchObject({ address: "shopper#1@root", role: "customer" });
    expect(pi.statuses.at(-1)).toBe("☕ shopper#1@root");
    await pi.runCommand("cafe", "status", cwd);
    expect(pi.notices.at(-1)).toContain("connected as shopper#1@root");
    expect(pi.notices.at(-1)).not.toContain("no .cafe");

    const sections: Record<string, string> = {};
    await pi.fire("before_agent_start", { type: "before_agent_start", systemPromptOptions: { sections } }, cwd);
    expect(sections.cafe).toContain("as shopper#1@root (role: customer)");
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

  it("tells the observer's person once per dialog, however many digests list it (#423: no Order, no model wake)", async () => {
    writeFileSync(join(dir, ".cafe"), "name: demo\nteam:\n  members:\n    - { name: orch, duty: orchestrator }\n    - { name: widgets, observer: true }\n");
    process.env.CAFE_TEAM_DIR = dir;
    process.env.CAFE_TEAM_MEMBER = "widgets";
    const { pi, root } = await setup(35);
    await pi.fire("session_start", { type: "session_start" }, dir);
    const { CafeClient } = await import("@cafe/protocol/client");
    const dev = new CafeClient({ daemon: root.addr });
    cleanup.push(() => dev.close());
    await dev.connect(identity("dev", { channels: ["demo"] }));
    await dev.setWaitingFor({ kind: "select", title: "Pick A or B", since: 99 });
    const told = () => pi.notices.filter((n) => n.includes('waiting for an answer in its terminal: "Pick A or B"'));
    await waitFor(() => told().length === 1, 5000);
    // The same dialog listed again (e.g. alongside a Thread change) is not told a second time.
    await dev.setWaitingFor(undefined);
    await dev.setWaitingFor({ kind: "select", title: "Pick A or B", since: 99 });
    await new Promise((r) => setTimeout(r, 300));
    await pi.fire("agent_settled", { type: "agent_settled", aborted: false }, dir);
    expect(told()).toHaveLength(1);
    expect(pi.sent.filter((s) => s.message.customType === "cafe-observation")).toHaveLength(0);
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
