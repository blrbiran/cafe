import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { RELOADS_ENV } from "@cafe/protocol/self-reload";
import type { Engine, EngineOptions, TurnRequest, TurnResult } from "./engine.ts";
import { codexActed, codexErrorKind } from "./failure.ts";

type Json = Record<string, any>;
/** How long an aborted turn may take to end before the app-server counts as stuck. */
const STOP_GRACE_MS = 5_000;
const PREFLIGHT_MS = 60_000;
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

/**
 * Answers to server → client requests. A headless Barista has nobody to ask, so every approval is refused
 * (the read-only / workspace-write sandbox with `approvalPolicy: never` should not ask in the first place).
 * Shapes follow `codex app-server generate-json-schema` (codex-cli 0.170).
 */
export function refuseServerRequest(method: string): { result: Json } | { error: { code: number; message: string } } {
  switch (method) {
    case "item/commandExecution/requestApproval":
    case "item/fileChange/requestApproval":
      return { result: { decision: "decline" } };
    case "applyPatchApproval":
    case "execCommandApproval":
      return { result: { decision: "denied" } };
    case "item/permissions/requestApproval":
      return { result: { permissions: {}, scope: "turn" } };
    case "item/tool/requestUserInput":
      return { result: { answers: {} } };
    case "mcpServer/elicitation/request":
      return { result: { action: "decline" } };
    default:
      return { error: { code: -32601, message: `cafe headless barista does not handle ${method}` } };
  }
}

/** Minimal client for `codex app-server` (stdio, one JSON object per line, no `jsonrpc` field). */
export class AppServer {
  private child: ChildProcess;
  private nextId = 0;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(method: string, params: Json) => void>();
  private exitListeners = new Set<(why: string) => void>();
  exited?: string;
  stderrTail = "";

  constructor(bin: string, cwd: string, log: (m: string) => void) {
    // Not detached: the bridge runs inside the supervisor's guard group, which takes app-server down with it.
    this.child = spawn(bin, ["app-server"], { cwd, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CAFE_HEADLESS: "1", [RELOADS_ENV]: undefined } });
    this.child.on("error", (err) => this.gone(`cannot start ${bin}: ${err.message}`));
    this.child.on("exit", (code, signal) => this.gone(`${bin} app-server exited (code ${code}, signal ${signal})`));
    this.child.stdin?.on("error", () => {});
    this.child.stderr?.on("data", (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString()).slice(-2000);
    });
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      let msg: Json;
      try {
        msg = JSON.parse(line);
      } catch {
        return log(`codex: unparsable line: ${line.slice(0, 200)}`);
      }
      if (msg.method && msg.id !== undefined) {
        const answer = refuseServerRequest(msg.method);
        if (msg.method.includes("pproval")) log(`codex asked for approval (${msg.method}); refused: headless barista`);
        this.write({ id: msg.id, ...answer });
      } else if (msg.method) {
        for (const fn of this.listeners) fn(msg.method, msg.params ?? {});
      } else if (msg.id !== undefined) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (!p) return;
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? JSON.stringify(msg.error)), { code: msg.error.code }));
        else p.resolve(msg.result);
      }
    });
  }

  private gone(why: string): void {
    if (this.exited) return;
    this.exited = why;
    for (const p of this.pending.values()) p.reject(new Error(why));
    this.pending.clear();
    for (const fn of this.exitListeners) fn(why);
  }

  private write(msg: Json): void {
    if (this.exited) return;
    this.child.stdin?.write(`${JSON.stringify(msg)}\n`);
  }

  request<T = Json>(method: string, params: Json): Promise<T> {
    if (this.exited) return Promise.reject(new Error(this.exited));
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: Json): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  on(fn: (method: string, params: Json) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onExit(fn: (why: string) => void): () => void {
    this.exitListeners.add(fn);
    return () => this.exitListeners.delete(fn);
  }

  /** SIGTERM lets it end its commands and MCP servers. With `why`, what waits for it fails now, not when it exits. */
  kill(why?: string): void {
    if (this.exited) return;
    this.child.kill("SIGTERM");
    setTimeout(() => { if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL"); }, 3_000).unref();
    if (why) this.gone(why);
  }
}

/**
 * A Barista backed by one long-lived `codex app-server` (v3-1 Q73). A cafe Thread maps to a Codex thread:
 * the first Order starts it, Follow-ups (and restarts, via the Daemon's mapping) resume it.
 */
export class CodexEngine implements Engine {
  readonly kind = "codex" as const;
  private server?: AppServer;
  private ready?: Promise<AppServer>;
  /** Codex threads already loaded in the current app-server (no `thread/resume` needed). */
  private loaded = new Set<string>();
  private readonly bin: string;
  private readonly log: (m: string) => void;
  private readonly opts: EngineOptions;

  constructor(opts: EngineOptions) {
    this.opts = opts;
    this.bin = opts.bin ?? process.env.CAFE_CODEX_BIN ?? "codex";
    this.log = opts.log ?? (() => {});
  }

  private start(): Promise<AppServer> {
    if (this.server && !this.server.exited && this.ready) return this.ready;
    const server = new AppServer(this.bin, this.opts.dir, this.log);
    this.server = server;
    this.loaded.clear();
    this.ready = (async () => {
      await server.request("initialize", { clientInfo: { name: "cafe", title: "cafe barista", version: "1" }, capabilities: { experimentalApi: true } });
      server.notify("initialized");
      return server;
    })();
    this.ready.catch(() => {});
    return this.ready;
  }

  /**
   * Round 160 (new-user walkthrough): a Codex that is not signed in used to register fine and then
   * decline the first question ~20 s later with a raw "401 Unauthorized". Ask the app-server whether
   * it has an account before registering, so `cafe barista start` fails at once with the fix. An
   * app-server without `account/read` (older Codex) is not judged.
   */
  async preflight(): Promise<void> {
    const starting = this.start();
    const server = this.server;
    const limit = setTimeout(() => server?.kill(`codex app-server did not answer within ${PREFLIGHT_MS / 1000} s`), PREFLIGHT_MS);
    try {
      await this.checkAccount(await starting);
    } finally {
      clearTimeout(limit);
    }
  }

  private async checkAccount(server: AppServer): Promise<void> {
    let account: { account?: unknown; requiresOpenaiAuth?: boolean };
    try {
      account = await server.request<{ account?: unknown; requiresOpenaiAuth?: boolean }>("account/read", {});
    } catch (err) {
      if ((err as { code?: number }).code === -32601) return;
      throw err;
    }
    if (account.requiresOpenaiAuth && !account.account) {
      throw new Error(`Codex is not signed in for this user (HOME=${process.env.HOME ?? "?"}), so it cannot answer.\nnext: run \`codex login\`, then start the Barista again`);
    }
  }

  /**
   * Codex runs MCP tools outside its sandbox, and `approvalPolicy: never` lets them run unasked: a
   * read-only thread starts none of the person's servers. An empty `mcp_servers` does not remove the
   * configured ones, so each is disabled by name.
   */
  private async threadParams(server: AppServer): Promise<Json> {
    let config: Json | undefined;
    if (this.opts.access === "read-only") {
      const read = await server.request<{ config?: { mcp_servers?: Json } }>("config/read", { cwd: this.opts.dir, includeLayers: false });
      config = {
        features: { apps: false, plugins: false },
        mcp_servers: Object.fromEntries(Object.keys(read.config?.mcp_servers ?? {}).map((name) => [name, { enabled: false }])),
      };
    }
    return {
      ...(config ? { config } : {}),
      cwd: this.opts.dir,
      approvalPolicy: "never",
      sandbox: this.opts.access,
      ...(this.opts.model ? { model: this.opts.model } : {}),
    };
  }

  async run(req: TurnRequest): Promise<TurnResult> {
    if (req.signal.aborted) return { status: "interrupted", text: "", started: false };
    const starting = this.start();
    const used = this.server;
    // A stuck app-server answers no interrupt. Ending it settles every request; the next turn starts another.
    let stuck: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => { stuck = setTimeout(() => used?.kill("codex app-server did not stop the turn; restarting it"), STOP_GRACE_MS); };
    req.signal.addEventListener("abort", onAbort, { once: true });
    try {
      return await this.turn(starting, req);
    } finally {
      clearTimeout(stuck);
      req.signal.removeEventListener("abort", onAbort);
    }
  }

  private async turn(starting: Promise<AppServer>, req: TurnRequest): Promise<TurnResult> {
    let server: AppServer;
    try {
      server = await starting;
    } catch (err) {
      const tail = this.server?.stderrTail.trim();
      return { status: "failed", text: "", error: `${(err as Error).message}${tail ? `: ${tail.slice(-300)}` : ""}`, started: false };
    }

    const first = await this.attempt(server, req, req.resume);
    if (first.sessionId) this.cleanUp(server, first.sessionId, req, first);
    // A resumed thread the server no longer knows (turn/start refused, no model call made): start over.
    if (first.rejected && first.resumed) {
      this.log(`codex: thread ${first.sessionId} refused the turn (${first.error}); starting a new one`);
      if (first.sessionId) this.loaded.delete(first.sessionId);
      const { rejected: _r, resumed: _s, ...again } = await this.attempt(server, req, undefined);
      if (again.sessionId) this.cleanUp(server, again.sessionId, req, again);
      return again;
    }
    const { rejected: _r, resumed: _s, ...result } = first;
    return result;
  }

  /**
   * An interrupt ends the turn, not a command it started; a loaded thread also keeps its own MCP servers.
   * Archiving ends both and keeps the transcript. A thread that will be resumed only loses its commands,
   * and only when it was interrupted.
   */
  private cleanUp(server: AppServer, threadId: string, req: TurnRequest, r: TurnResult): void {
    if (!req.oneShot && r.status !== "interrupted") return;
    if (req.oneShot) this.loaded.delete(threadId);
    const method = req.oneShot ? "thread/archive" : "thread/backgroundTerminals/clean";
    server.request(method, { threadId }).catch((e) => { if (!server.exited) this.log(`codex: ${method} failed: ${(e as Error).message}`); });
  }

  private async attempt(server: AppServer, req: TurnRequest, resume: string | undefined): Promise<TurnResult & { rejected?: boolean; resumed?: boolean }> {
    let threadId: string | undefined;
    let resumed = false;
    if (resume && this.loaded.has(resume)) {
      threadId = resume;
      resumed = true;
    } else if (resume) {
      try {
        const r = await server.request<{ thread: { id: string } }>("thread/resume", { threadId: resume, excludeTurns: true, ...(await this.threadParams(server)) });
        threadId = r.thread.id;
        resumed = true;
      } catch (err) {
        this.log(`codex: cannot resume thread ${resume} (${(err as Error).message}); starting a new one`);
      }
    }
    try {
      if (!threadId) threadId = (await server.request<{ thread: { id: string } }>("thread/start", await this.threadParams(server))).thread.id;
    } catch (err) {
      return { status: "failed", text: "", error: `thread/start failed: ${(err as Error).message}`, started: false };
    }
    this.loaded.add(threadId);
    req.onSession?.(threadId);
    const tid = threadId;
    if (req.signal.aborted) return { status: "interrupted", text: "", started: false, sessionId: tid, resumed };

    return new Promise((resolve) => {
      let turnId: string | undefined;
      let finalAnswer: string | undefined;
      let lastMessage = "";
      let done = false;
      // Review r56: any notification for this thread means the turn began, even before turn/start answers.
      let sawTurn = false;
      // Round 162: the item types this turn started; only passive ones mean nothing was done.
      const items = new Set<string>();
      let interruptWanted = req.signal.aborted;
      const finish = (r: TurnResult & { rejected?: boolean }) => {
        if (done) return;
        done = true;
        off();
        offExit();
        req.signal.removeEventListener("abort", onAbort);
        resolve({ ...r, sessionId: tid, resumed });
      };
      const interrupt = () => {
        if (!turnId) return;
        server.request("turn/interrupt", { threadId: tid, turnId }).catch((e) => this.log(`codex: interrupt failed: ${(e as Error).message}`));
      };
      const onAbort = () => {
        interruptWanted = true;
        interrupt();
      };
      req.signal.addEventListener("abort", onAbort);
      const off = server.on((method, p) => {
        if (p.threadId !== tid) return;
        if (method.startsWith("turn/") || method.startsWith("item/")) sawTurn = true;
        if ((method === "item/started" || method === "item/completed") && (!turnId || p.turnId === turnId)) items.add(String(p.item?.type));
        if (method === "item/completed" && p.item?.type === "agentMessage" && (!turnId || p.turnId === turnId)) {
          const text = String(p.item.text ?? "");
          if (p.item.phase === "final_answer") finalAnswer = text;
          if (text.trim()) lastMessage = text;
        } else if (method === "turn/completed" && (!turnId || p.turn?.id === turnId)) {
          const status = p.turn?.status;
          const text = (finalAnswer ?? lastMessage).trim();
          const started = codexActed(items);
          if (status === "completed") finish({ status: "completed", text, started: true });
          else if (status === "interrupted") finish({ status: "interrupted", text, started });
          else finish({ status: "failed", text, error: p.turn?.error?.message ?? `turn ${status ?? "ended"}`, errorKind: codexErrorKind(p.turn?.error?.codexErrorInfo), started });
        }
      });
      // v4-30: a turn the server accepted (turnId) may have run; before that, nothing did.
      const offExit = server.onExit((why) => finish({ status: "failed", text: "", error: why, started: !!turnId || sawTurn }));
      server
        .request<{ turn: { id: string } }>("turn/start", { threadId: tid, input: [{ type: "text", text: resumed ? req.followup : req.prompt, text_elements: [] }] })
        .then((r) => {
          turnId = r.turn.id;
          if (interruptWanted) interrupt();
        })
        .catch((err) => finish({ status: "failed", text: "", error: `turn/start failed: ${(err as Error).message}`, rejected: !server.exited, started: false }));
    });
  }

  async close(): Promise<void> {
    this.server?.kill();
  }
}
