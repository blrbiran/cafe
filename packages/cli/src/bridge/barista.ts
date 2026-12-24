import { resolve } from "node:path";
import { loadBaristaIdentity, managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import { CafeClient, keepAlive, type OrderHandle } from "@cafe/protocol/client";
import { buildFollowup, buildPrompt, DECLINE_MARKER } from "../serve.ts";
import { extractAttachments } from "../artifacts.ts";
import { OrderQueue } from "../queue.ts";
import { SelfReplacement } from "../self-replace.ts";
import { ClaudeEngine } from "./claude.ts";
import { CodexEngine } from "./codex.ts";
import { CodexTuiEngine } from "./codex-tui.ts";
import type { Access, AgentKind, Engine, TurnResult } from "./engine.ts";
import { stoppedReason, transientError } from "./failure.ts";

/** v4-30: an operational decline carries whether the turn began, only when the engine knows. */
const startedOf = (r: TurnResult): { started?: boolean } => (typeof r.started === "boolean" ? { started: r.started } : {});

export type { Access, AgentKind } from "./engine.ts";
export const BRIDGED_AGENTS: readonly AgentKind[] = ["codex", "claude"];

export interface BridgeOptions {
  agent: AgentKind;
  dir: string;
  daemon: string;
  token?: string;
  /** Default read-only; `workspace-write` lets the agent edit files in `dir` (never more). */
  access?: Access;
  model?: string;
  /** Agent executable (tests use fakes). */
  bin?: string;
  /** Codex only: answer in a running Codex session (the TUI) instead of a headless thread (v3-1 phase 2). */
  tui?: boolean;
  /** With `tui`: the Codex thread to use (default: the newest one started in `dir`). */
  thread?: string;
  /** With `tui`: tuning for tests. */
  tuiTiming?: { injectTimeoutMs?: number; pollMs?: number };
  log?: (msg: string) => void;
}

const REPLY_NOTE =
  "Answer directly and concisely; your final message is sent back as the reply. To send a file, add a line `CAFE_ATTACH: /absolute/path` — it is uploaded and removed from the text.";

/**
 * A native Codex / Claude Code Barista (v3-1). Registers the `.cafe` identity of `dir`, then runs each Order as
 * one turn of a Codex thread / Claude session. One turn at a time per process (the supervisor starts one process
 * per concurrency slot); later Orders queue. The Daemon stores which external session continues which Thread, so
 * Follow-ups and restarts keep the conversation.
 */
export async function runBridge(opts: BridgeOptions): Promise<{ client: CafeClient; stop: () => Promise<void> }> {
  const log = opts.log ?? ((m: string) => console.error(`[cafe ${opts.agent}] ${m}`));
  const dir = resolve(opts.dir);
  const { identity } = loadBaristaIdentity(dir);
  const access: Access = opts.access ?? "read-only";
  const engineOpts = { dir, access, model: opts.model, bin: opts.bin, log };
  if (opts.tui && opts.agent !== "codex") throw new Error("--tui is for --agent codex; Claude Code sessions join through the cafe plugin (`cafe claude install`)");
  const engine: Engine = opts.tui
    ? new CodexTuiEngine({ ...engineOpts, thread: opts.thread, ...opts.tuiTiming })
    : opts.agent === "codex"
      ? new CodexEngine(engineOpts)
      : new ClaudeEngine(engineOpts);

  const replacement = new SelfReplacement({ idle: () => !current, stop: () => stop(), log });
  const client = new CafeClient({ daemon: opts.daemon, token: opts.token, reconnect: true, log, resumeStore: managedAgentResumeStore(), outdated: replacement });
  replacement.watch(client);
  // An Order is acknowledged on arrival, so it needs heartbeats while it waits behind a long turn.
  const queue = new OrderQueue();
  let current: { orderId: string; abort: AbortController } | undefined;
  let stopped = false;

  const handle = async (h: OrderHandle) => {
    // #257: the Order is handed to the engine now; a Bridge has no message_end, so hand-off is the
    // dispatch point. Without this the durable queue row stays acked-only and is redelivered on
    // every restart, double-answering a done Order.
    h.markDispatched?.();
    const abort = new AbortController();
    current = { orderId: h.order.orderId, abort };
    void client.setStatus("busy").catch(() => {});
    const stopBeat = keepAlive(h);
    const self = { address: client.record?.address ?? identity.name, description: identity.description };
    log(`→ ${h.order.from.address}: ${h.order.body.slice(0, 80)}`);
    try {
      const resume = await client.getSession(h.order.threadId, opts.agent).catch(() => undefined);
      const r = await engine.run({
        prompt: buildPrompt(h.order, self, REPLY_NOTE, h.attachments),
        followup: buildFollowup(h.order, h.attachments),
        resume,
        signal: abort.signal,
        onSession: (sid) => {
          if (sid !== resume) void client.setSession(h.order.threadId, opts.agent, sid).catch((e) => log(`cannot store session: ${(e as Error).message}`));
        },
      });
      if (abort.signal.aborted || r.status === "interrupted") {
        log(`✗ cancelled ${h.order.orderId}`);
        if (stopped) await h.decline("barista is shutting down", { unavailable: true, ...startedOf(r) }).catch(() => {});
        return;
      }
      if (r.status === "failed") {
        // Round 162: a failure the runtime classified is said the same way for every runtime.
        const why = r.errorKind
          ? stoppedReason({ kind: r.errorKind, transient: transientError(opts.agent, r.errorKind), shown: r.error, terminal: !!opts.tui })
          : `${opts.agent} failed: ${r.error ?? "unknown error"}`;
        await h.decline(why, { unavailable: true, ...startedOf(r) });
      } else if (r.text.startsWith(DECLINE_MARKER)) {
        await h.decline(r.text.slice(DECLINE_MARKER.length).trim() || "not mine");
      } else if (!r.text) {
        await h.decline(`${opts.agent} produced no answer`, { unavailable: true, ...startedOf(r) });
      } else {
        const parsed = await extractAttachments(`http://${opts.daemon}`, r.text, opts.token ?? process.env.CAFE_TOKEN);
        await h.reply(parsed.text, true, parsed.attachments);
      }
      log(`← ${h.order.orderId} (${r.status})`);
    } catch (err) {
      await h.decline(`${opts.agent} bridge error: ${(err as Error).message}`, { unavailable: true }).catch(() => {});
    } finally {
      stopBeat();
      current = undefined;
    }
  };

  let running = false;
  const pump = async () => {
    if (running) return;
    running = true;
    try {
      while (queue.length && !stopped && !replacement.pending) {
        const next = queue.take()!; // stops the wait heartbeat; `handle` takes over with its own
        await handle(next.h);
      }
    } finally {
      running = false;
      if (!stopped) void client.setStatus("idle").catch(() => {});
    }
  };

  client.onOrder((h) => {
    queue.enqueue(h); // ack + heartbeat are the queue's
    void pump();
  });
  client.onCancel(({ orderId, by }) => {
    queue.cancel(orderId);
    if (current?.orderId === orderId) current.abort.abort();
    log(`cancelled by ${by}: ${orderId}`);
  });

  // A TUI session works under the person's own permissions and approvals: no access level of ours to report.
  let tuiThread: string | undefined;
  if (opts.tui) {
    // Don't register an agent that would decline every Order: a TUI Barista needs
    // a Codex session in its directory (#40).
    const probe = await (engine as CodexTuiEngine).probe();
    if (!probe.ok) {
      throw new Error(
        `cannot start a Codex TUI barista: ${probe.error}\nnext: start codex in ${dir} (or pass --thread <id>) and run this command again`,
      );
    }
    tuiThread = probe.threadId;
  } else if (engine instanceof CodexEngine) {
    // Do not register an agent that would fail every Order: Codex must be signed in.
    try {
      await engine.preflight();
    } catch (err) {
      await engine.close().catch(() => {}); // the app-server it started must not outlive the refusal
      throw err;
    }
  }
  const stop = async () => {
    stopped = true;
    // Drain the waiters and await each decline: this stop then waits for the interrupted turn to
    // report back, so the queued declines must be in flight too before the connection closes.
    for (let next = queue.take(); next; next = queue.take()) {
      await next.h.decline("barista is shutting down", { unavailable: true, started: false }).catch(() => {});
    }
    current?.abort.abort();
    // Let the interrupted turn report back before the connection goes.
    for (let i = 0; i < 50 && current; i++) await new Promise((r) => setTimeout(r, 100));
    await engine.close();
    client.close();
  };

  const rec = await replacement.connect(client,
    opts.tui
      ? { ...identity, concurrency: 1, mode: "tui", agent: opts.agent, cwd: dir, pid: process.pid }
      : { ...identity, concurrency: 1, mode: "headless", agent: opts.agent, access: access === "read-only" ? "read-only" : "write", cwd: dir, pid: process.pid },
  );
  // Name the session, not only "the running Codex session": with several open, the person must be
  // able to check which one was attached (#100).
  const where = opts.tui ? `answers in Codex session ${tuiThread} (${dir}; pass --thread <id> to use another)` : access;
  if (!replacement.pending) log(`${opts.agent} barista ${rec?.address} ready (${where})`);
  return {
    client,
    stop,
  };
}
