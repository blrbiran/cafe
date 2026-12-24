import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import cafe from "@cafe/pi-extension";
import { Methods } from "@cafe/protocol";
import { Peer, RpcError } from "@cafe/protocol/peer";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { keepAlive, type OrderHandle } from "@cafe/protocol/client";
import { useDefaultModel } from "../packages/pi-extension/src/restart.ts";
import { barista, identity, tempDir, untilClosed, waitFor } from "./helpers.ts";
import { asCustom, assistant, fakePi, orders, usePiExtensionFixture } from "./harness/pi-extension.ts";

/**
 * Round 192 (spec 2026-12-25 restart continues, stop ends): the session half. The next process of a
 * background member goes on with what the last one received, handed out and was told.
 */
let dir: string;
let state: string;
const { cleanup, setup, run, runTurn } = usePiExtensionFixture((cwd) => { dir = cwd; });
type Pi = ReturnType<typeof fakePi>;
beforeEach(() => {
  state = join(tempDir(cleanup, "cafe-ext-state-"), "agent.json");
  process.env.CAFE_AGENT_RESUME_FILE = state;
  process.env.CAFE_HEADLESS = "1";
  // The extension must not take the test's process down when it is told to end.
  const keep = () => {};
  process.on("SIGTERM", keep);
  cleanup.push(() => { process.off("SIGTERM", keep); delete process.env.CAFE_AGENT_RESUME_FILE; delete process.env.CAFE_HEADLESS; });
});

const start = async () => {
  const pi = fakePi();
  cafe(pi.api as any);
  await pi.fire("session_start", { type: "session_start", reason: "startup" }, dir);
  cleanup.push(() => pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir));
  return pi;
};
/** What the extension hears of a SIGTERM; it listens before the runtime does. */
const sigterm = () => (process.listeners("SIGTERM")[0] as () => void)();
const quit = (pi: Pi) => pi.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, dir);
/** The process is gone without a word: the next one finds the files as they were at this moment. */
async function killed(pi: Pi): Promise<Pi> {
  await new Promise((r) => setTimeout(r, 30)); // the pending write of this turn
  const files = [`${state}.work`, `${state}.queue`].filter(existsSync);
  for (const f of files) copyFileSync(f, `${f}.then`);
  await quit(pi);
  for (const f of files) copyFileSync(`${f}.then`, f);
  return start();
}
const texts = (pi: Pi, type: string) => pi.sent.filter((s) => s.message.customType === type).map((s) => String(s.message.content));
const wakes = (pi: Pi) => pi.sent.filter((s) => s.message.customType === "cafe-reply" && s.options?.triggerTurn);

/** A goal the member delegated; its own run ended. `finish` is the worker's answer. */
async function delegated(params: Record<string, unknown> = { delegate: true }) {
  const s = await setup(undefined, { deadlineIdleMs: 60_000 });
  const held: OrderHandle[] = [];
  const worker = await barista(s.root.addr, identity("worker"), async (h) => { await h.ack(); keepAlive(h, 50); held.push(h); });
  cleanup.push(() => worker.client.close());
  const goal = await s.c.ask({ body: "build the parser", to: "widgets" });
  await waitFor(() => orders(s.pi).length === 1);
  await s.pi.tools.get("cafe_ask").execute("d1", { body: "step one", to: "worker", ...params });
  await runTurn(s.pi, "delegated");
  await untilClosed(s.c, goal.threadId);
  await waitFor(() => held.length === 1);
  return { ...s, goal, finish: () => held[0]!.reply("the grammar is done"), fail: () => held[0]!.decline("its session ended before it answered", { unavailable: true, started: true }) };
}
const status = (s: { root: any }, threadId: string) => s.root.daemon.thread(threadId).meta;

describe("Orders it received", () => {
  it("a session that closes keeps the ones it did not start for the next process", async () => {
    const s = await setup();
    const busy = await s.c.ask({ body: "one", to: "widgets" });
    const queued = await s.c.ask({ body: "two", to: "widgets" });
    await waitFor(() => orders(s.pi).length === 1 && status(s, queued.threadId).status === "working");
    await s.pi.fire("agent_start", { type: "agent_start" }, dir);
    await s.pi.fire("message_end", { type: "message_end", message: asCustom(orders(s.pi)[0]!) }, dir);
    await quit(s.pi);
    await waitFor(() => status(s, busy.threadId).status === "failed");
    expect(status(s, busy.threadId).declines).toMatchObject([{ started: true }]);
    const next = await start();
    await waitFor(() => orders(next).length === 1);
    expect(texts(next, "cafe-order")[0]).toContain("two");
    // The continued conversation still shows the first one.
    expect(texts(next, "cafe-order")[0]).toMatch(/Cafe restarted while you were on the Order from .*Do not go on with it/);
    await runTurn(next, "did two");
    await waitFor(() => status(s, queued.threadId).status === "done");
  });

  it("starts nothing more once the process was told to end", async () => {
    const s = await setup();
    await s.c.ask({ body: "one", to: "widgets" });
    const queued = await s.c.ask({ body: "two", to: "widgets" });
    await waitFor(() => orders(s.pi).length === 1 && status(s, queued.threadId).status === "working");
    await s.pi.fire("agent_start", { type: "agent_start" }, dir);
    await s.pi.fire("message_end", { type: "message_end", message: asCustom(orders(s.pi)[0]!) }, dir);
    sigterm();
    // pi aborts the run first and says that it settled.
    await s.pi.fire("agent_settled", { type: "agent_settled", aborted: true }, dir);
    expect(orders(s.pi)).toHaveLength(1);
    await quit(s.pi);
    expect(status(s, queued.threadId).status).toBe("working");
  });

  it("fails the one a killed process was on, at once and once", async () => {
    const s = await setup();
    const busy = await s.c.ask({ body: "one", to: "widgets" });
    await waitFor(() => orders(s.pi).length === 1);
    await s.pi.fire("agent_start", { type: "agent_start" }, dir);
    await s.pi.fire("message_end", { type: "message_end", message: asCustom(orders(s.pi)[0]!) }, dir);
    expect(managedAgentResumeStore(state)!.queue!.list()).toHaveLength(1);
    await killed(s.pi);
    await waitFor(() => status(s, busy.threadId).status === "failed");
    await waitFor(() => managedAgentResumeStore(state)!.queue!.list().length === 0);
  });
});

describe("work it handed out", () => {
  it("wakes the next process with the parent IDs when the step ended while nobody was there", async () => {
    const s = await delegated();
    await quit(s.pi);
    await s.finish();
    const next = await start();
    await waitFor(() => wakes(next).length === 1);
    const text = String(wakes(next)[0]!.message.content);
    expect(text).toContain("the grammar is done");
    expect(text).toContain(s.goal.orderId);
    await run(next, [asCustom(wakes(next)[0]!), assistant("ok")]);
    const report = await next.tools.get("cafe_reply").execute("r", { finalResult: true, text: "all done" });
    expect(report.content[0].text).toMatch(/Report added/);
    // Told once: another restart is quiet.
    await quit(next);
    const third = await start();
    await new Promise((r) => setTimeout(r, 400));
    expect(wakes(third)).toHaveLength(0);
  });

  it("says that a failed step is the front door's to hand out again", async () => {
    const s = await delegated();
    await s.fail();
    await waitFor(() => wakes(s.pi).length === 1);
    expect(String(wakes(s.pi)[0]!.message.content)).toMatch(/did not finish, and nobody else sends it again: .* hand out the rest/);
  });

  it("does not take an answer for shown that was still being held back when the process ended", async () => {
    const s = await setup();
    const sent: string[] = [];
    for (const name of ["alpha", "bravo"]) {
      const { client } = await barista(s.root.addr, identity(name), async (h) => { await h.ack(); keepAlive(h, 50); if (name === "alpha") await h.decline("not my area"); sent.push(name); });
      cleanup.push(() => client.close());
    }
    await s.pi.tools.get("cafe_ask").execute("b", { body: "who owns this?", broadcast: true });
    await waitFor(() => sent.length === 2);
    await new Promise((r) => setTimeout(r, 60)); // it is here, inside its 250 ms window
    sigterm();
    await quit(s.pi);
    expect(texts(s.pi, "cafe-reply")).toHaveLength(0);
    const next = await start();
    await waitFor(() => texts(next, "cafe-reply").some((t) => t.includes("not my area")));
  });

  it("goes on with an answer a blocked call was waiting for, and does not cancel the question", async () => {
    const s = await setup();
    let handle: OrderHandle | undefined;
    const worker = await barista(s.root.addr, identity("worker"), async (h) => { await h.ack(); keepAlive(h, 50); handle = h; });
    cleanup.push(() => worker.client.close());
    const abort = new AbortController();
    const call = s.pi.tools.get("cafe_ask").execute("w", { body: "which port?", to: "worker", wait: true }, abort.signal).catch((e: Error) => e);
    await waitFor(() => !!handle);
    sigterm();
    abort.abort();
    expect((await call).message).toMatch(/closing/);
    await quit(s.pi);
    expect(status(s, handle!.order.threadId).status).toBe("working");
    const next = await start();
    await handle!.reply("7433");
    await waitFor(() => wakes(next).length === 1);
    expect(String(wakes(next)[0]!.message.content)).toContain("7433");
  });

  it("wakes once more for a wake whose run was cut off, and never a third time", async () => {
    const s = await delegated();
    await s.finish();
    await waitFor(() => wakes(s.pi).length === 1);
    await s.pi.fire("agent_start", { type: "agent_start" }, dir);
    const second = await killed(s.pi);
    await waitFor(() => wakes(second).length === 1);
    const text = String(wakes(second)[0]!.message.content);
    expect(text).toMatch(/^Cafe restarted and cut off your last run/);
    expect(text).toContain(s.goal.orderId);
    await second.fire("agent_start", { type: "agent_start" }, dir);
    const third = await killed(second);
    await new Promise((r) => setTimeout(r, 400));
    expect(wakes(third)).toHaveLength(0);
  });

  it("drops another Agent's work, and starts fresh from a file it cannot read", async () => {
    const s = await delegated();
    await quit(s.pi);
    const saved = JSON.parse(readFileSync(`${state}.work`, "utf8"));
    writeFileSync(`${state}.work`, JSON.stringify({ ...saved, resume: { ...saved.resume, agentId: "someone-else" } }), { mode: 0o600 });
    const next = await start();
    await s.finish();
    await new Promise((r) => setTimeout(r, 500));
    expect(wakes(next)).toHaveLength(0);
    await quit(next);
    writeFileSync(`${state}.work`, "{ half", { mode: 0o600 });
    const fresh = await start();
    expect(fresh.notices.join("\n")).toMatch(/could not read what this session was waiting for/);
    await s.c.ask({ body: "still here?", to: "widgets" });
    await waitFor(() => orders(fresh).length === 1);
  });
});

describe("two terminals of one member", () => {
  it("the second takes over what the first knew when it closed, not when the second opened", async () => {
    delete process.env.CAFE_HEADLESS;
    const s = await delegated();
    const second = fakePi();
    cafe(second.api as any);
    second.setMode("tui");
    cleanup.push(() => quit(second));
    // Refused while the first has the identity, as a team's second terminal is; it keeps trying.
    const request = Peer.prototype.request;
    const refuse = vi.spyOn(Peer.prototype, "request").mockImplementation(async function (this: Peer, method: string, params: any, timeoutMs?: number) {
      if (method === Methods.agentRegister) throw new RpcError("member_already_online", "close it first");
      return request.call(this, method, params, timeoutMs);
    } as any);
    const opening = second.fire("session_start", { type: "session_start", reason: "startup" }, dir);
    await new Promise((r) => setTimeout(r, 300));
    expect(second.statuses).not.toContainEqual(expect.stringContaining("widgets#"));
    await s.finish();
    await waitFor(() => wakes(s.pi).length === 1);
    await run(s.pi, [asCustom(wakes(s.pi)[0]!), assistant("ok")]);
    await quit(s.pi);
    refuse.mockRestore();
    await opening;
    await waitFor(() => second.statuses.some((t) => t?.includes("widgets#")), 15_000);
    await new Promise((r) => setTimeout(r, 400));
    expect(wakes(second)).toHaveLength(0);
  }, 30_000);
});

describe("the model of a continued conversation", () => {
  const model = (id: string) => ({ provider: "p", id });
  const session = (now: string, wanted: string | undefined) => {
    const setModel = vi.fn(async () => true);
    const setThinkingLevel = vi.fn();
    const pi = { pi: { settings: { getModelRole: () => wanted } }, setModel, setThinkingLevel, getThinkingLevel: () => "off" };
    return { setModel, setThinkingLevel, go: () => useDefaultModel(pi as any, { cwd: "/", model: model(now), modelRegistry: { find: (_p: string, id: string) => model(id) } } as any) };
  };
  it("is the person's current default", async () => {
    const changed = session("old", "p/new:high");
    await changed.go();
    expect(changed.setModel).toHaveBeenCalledWith(model("new"));
    expect(changed.setThinkingLevel).toHaveBeenCalledWith("high");
    for (const same of [session("new", "p/new"), session("old", undefined)]) {
      await same.go();
      expect(same.setModel).not.toHaveBeenCalled();
    }
  });
});
