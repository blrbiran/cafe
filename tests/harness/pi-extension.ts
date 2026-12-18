import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import cafe from "@cafe/pi-extension";
import { FAST, customer, startDaemon, tempDir, waitFor } from "../helpers.ts";

type Handler = (event: any, ctx: any) => unknown;

/** Minimal stand-in for pi's ExtensionAPI: records handlers, tools and sent messages. */
export function fakePi() {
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

export const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] });
export const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

/** The CustomMessage pi builds in AgentSession.sendCustomMessage for an extension sendMessage(). */
export function asCustom(sent: { message: any }) {
  return { role: "custom", customType: sent.message.customType, content: sent.message.content, display: sent.message.display, details: sent.message.details, timestamp: Date.now() };
}

export const orders = (pi: ReturnType<typeof fakePi>) => pi.sent.filter((s) => s.message.customType === "cafe-order");

export function usePiExtensionFixture(setDir: (cwd: string) => void) {
  const cleanup: Array<() => unknown> = [];
  let dir: string;
  beforeEach(() => {
    process.env.CAFE_HEARTBEAT_MS = "100";
    dir = tempDir(cleanup, "cafe-ext-");
    setDir(dir);
    writeFileSync(join(dir, ".cafe"), "name: widgets\ndescription: owns the widget service\ntags: [widgets]\n");
  });
  afterEach(async () => {
    try {
      while (cleanup.length) await cleanup.pop()!();
    } finally {
      delete process.env.CAFE_DAEMON;
      delete process.env.CAFE_INJECT_TIMEOUT_MS;
      delete process.env.CAFE_HEARTBEAT_MS;
      delete process.env.CAFE_HOST_AGENT;
      delete process.env.CAFE_TEAM_DIR;
      delete process.env.CAFE_TEAM_MEMBER;
    }
  });

  /** `legacyDaemon`: the daemon does not advertise start grants (#410), as an older release. */
  async function setup(digestIntervalMs?: number, timing: Record<string, number> = {}, opts: { legacyDaemon?: boolean } = {}) {
    const custom = Object.keys(timing).length ? { ...FAST, ...timing } : undefined;
    const root = await startDaemon("root", { mode: "root", ...(digestIntervalMs ? { timing: { digestIntervalMs } } : custom ? { timing: custom } : {}) });
    cleanup.push(root.stop);
    if (opts.legacyDaemon) {
      const features = root.daemon.features().filter((f) => f !== "order-start");
      (root.daemon as unknown as { features(): readonly string[] }).features = () => features;
    }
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

  return { cleanup, setup, run, runTurn };
}
