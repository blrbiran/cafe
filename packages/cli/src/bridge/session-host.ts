import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CafeFileError, loadBaristaIdentity } from "@cafe/protocol/cafe-file";
import { describeRosterChange, digestThreadLine, headlessDialogCancellationText } from "@cafe/protocol";
import { CafeClient, keepAlive, type OrderHandle } from "@cafe/protocol/client";
import { OrderQueue } from "../queue.ts";
import { SelfReplacement } from "../self-replace.ts";
import { buildFollowup, buildPrompt, DECLINE_MARKER } from "../serve.ts";
import { quoteShellArg } from "@cafe/protocol/shell";
import { stoppedReason, transientError } from "./failure.ts";

/**
 * The cafe side of a running interactive session that answers Orders (v3-1 phase 2). Used by the Claude Code
 * mod (`packages/claude-plugin`), which runs `cafe session-host` as a child of the session.
 *
 * Host → mod: one JSON object per line on stdout (`HostMessage`).
 * Mod → host: HTTP POSTs over the Unix socket named in `ready` (`/started`, `/done`, `/pause`).
 *
 * One Order is handed to the session at a time; the next one waits for `/done`. An Order the session does not
 * start within `injectTimeoutMs` (it is busy, stopped or closed) is declined as unavailable.
 */
export type HostMessage =
  | { type: "none"; reason: string; problem?: true }
  | { type: "ready"; address: string; socket: string }
  | { type: "status"; address?: string; paused: boolean }
  | { type: "order"; orderId: string; marker: string; text: string }
  | { type: "cancel"; orderId: string }
  | { type: "digest"; text: string };

export interface DoneBody {
  orderId: string;
  /** The session's final text for the turn. */
  text?: string;
  /** The turn was interrupted (Esc in the terminal, or our own cancel). */
  aborted?: boolean;
  /**
   * v4-30, Round 161: `false` when no action ran in the Order's turn (a refused submit, a turn with no tool
   * call); `true` when one may have. An older mod omits it; then a `/started` POST or an abort counts.
   */
  started?: boolean;
  /** The turn could not run or ended on an error: `error` / `refusal`, or a refused submit's message. */
  error?: string;
  /** Round 161: Claude Code's class of the API error that ended the turn (`model_not_found`, `overloaded`, …). */
  kind?: string;
}

export interface SessionHostOptions {
  /** Which agent hosts the session (shown on the Agents page): claude, codex, … */
  agent: string;
  dir: string;
  daemon: string;
  token?: string;
  /** pid of the interactive session (registered as the Agent's pid). */
  pid?: number;
  /** The session runs in the background with no terminal (default: detected from the process tree). */
  background?: boolean;
  /** How long a handed-over Order may wait to start (default CAFE_INJECT_TIMEOUT_MS or 120 s). */
  injectTimeoutMs?: number;
  /** Where the control socket goes (default: the OS temp dir). */
  socketDir?: string;
  send: (msg: HostMessage) => void;
  log?: (msg: string) => void;
}

const REPLY_NOTE = "Answer in this conversation; your final message of this turn is sent back as the reply.";

/**
 * Round 161: why a session's turn failed, for the asker. The plugin sends the kind (`error` / `refusal`)
 * with what the session last showed (for an API error, Claude Code's own message, e.g. "Run /model…");
 * any other `error` is already a message (a refused submit). Round 162: the wording is `stoppedReason`'s.
 */
function failureReason(error: string, shown: string, kind?: string): string {
  if (error !== "error" && error !== "refusal") return `the session could not answer: ${error}`;
  return stoppedReason({ kind, transient: !!kind && transientError("claude", kind), api: true, shown, terminal: true, what: error === "refusal" ? "a refusal" : "an error" });
}

/** The line that starts every injected Order, so the session's turn can be matched to it. */
export const orderMarker = (orderId: string) => `[cafe order ${orderId}]`;

type ProcInfo = { ppid: number; command: string } | undefined;

function psInfo(pid: number): ProcInfo {
  const r = spawnSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
  const m = /^\s*(\d+)\s+(.*)$/.exec(r.stdout?.trim() ?? "");
  return m ? { ppid: Number(m[1]), command: m[2]! } : undefined;
}

/** `claude --bg-pty-host …`: the executable is claude and the flag is its own argument. */
const BG_HOST = /^(?:\S*\/)?claude(?:\.exe)?(?:\s+\S+)*?\s+--bg-pty-host(?:\s|$)/;

/**
 * Whether the session `pid` runs in the background: Claude Code's `--bg` runs the session under a
 * `claude --bg-pty-host …` process, with no terminal the user can switch to. Looks a few ancestors up;
 * any failure means "not known to be background".
 */
export function isBackgroundSession(pid: number, read: (pid: number) => ProcInfo = psInfo): boolean {
  try {
    for (let p = pid, i = 0; p > 1 && i < 4; i++) {
      const info = read(p);
      if (!info) return false;
      if (BG_HOST.test(info.command)) return true;
      p = info.ppid;
    }
  } catch {
    // ps missing or refused: unknown.
  }
  return false;
}

export async function runSessionHost(opts: SessionHostOptions): Promise<{ client?: CafeClient; socket?: string; stop: () => Promise<void> }> {
  const log = opts.log ?? ((m: string) => console.error(`[cafe session] ${m}`));
  const dir = resolve(opts.dir);
  let loaded: ReturnType<typeof loadBaristaIdentity>;
  try {
    loaded = loadBaristaIdentity(dir);
  } catch (error) {
    if (!(error instanceof CafeFileError)) throw error;
    // A file the person has to repair is shown in the session; no .cafe or a customer is a normal state.
    opts.send({ type: "none", reason: error.message, ...(error.problem === "invalid" ? { problem: true } : {}) });
    return { stop: async () => {} };
  }
  const { identity: baseIdentity } = loaded;
  const injectTimeoutMs = opts.injectTimeoutMs ?? (Number(process.env.CAFE_INJECT_TIMEOUT_MS) || 120_000);

  // A paused session is off the network; it is replaced once it is resumed, so it stays paused until then.
  const replacement = new SelfReplacement({ idle: () => !current && !beginning && !paused, stop: () => stop(), log });
  const client = new CafeClient({ daemon: opts.daemon, token: opts.token, reconnect: true, log, outdated: replacement });
  replacement.watch(client);
  // An Order is acknowledged on arrival, so it needs heartbeats while it waits for the session's current turn.
  const queue = new OrderQueue(undefined, () => replacement.pending);
  /** Threads this session has answered in: their follow-ups need no repeated history. */
  const answered = new Set<string>();
  let current: { h: OrderHandle; started: boolean; cancelled: boolean; timer?: NodeJS.Timeout; stopBeat: () => void } | undefined;
  /** The daemon is being asked whether the next Order may start. */
  let beginning = false;
  let paused = false;
  let stopped = false;
  // v4-13: deliver the team playbook once, and a roster change with the next Order. Neither
  // starts a turn of its own (the session's context stays owned by the person).
  let teamNote: string | undefined;
  const rosterNotes: string[] = [];
  client.onTeamContext((tc) => {
    teamNote ??= tc.playbook;
  });
  client.onRoster((r) => {
    rosterNotes.push(describeRosterChange(r));
    if (rosterNotes.length > 5) rosterNotes.splice(0, rosterNotes.length - 5);
  });

  const finish = () => {
    if (!current) return;
    clearTimeout(current.timer);
    current.stopBeat();
    current = undefined;
    if (paused || stopped) {
      if (paused && !stopped) client.close(); // paused while answering: leave now that it is done
      return;
    }
    void client.setStatus("idle").catch(() => {});
    void pump();
  };

  const pump = async () => {
    if (current || beginning || paused || stopped || replacement.pending || !queue.length) return;
    beginning = true;
    const h = await queue.next(); // `current` takes over with a heartbeat of its own
    beginning = false;
    if (!h) return pump(); // drained; something may have arrived since
    // #257: the Order is handed to the session (opts.send below); that is the dispatch point.
    h.markDispatched?.();
    const self = { address: client.record?.address ?? baseIdentity.name, description: baseIdentity.description };
    const notes = [teamNote, ...rosterNotes.splice(0)].filter(Boolean) as string[];
    teamNote = undefined;
    const body = `${notes.length ? `${notes.join("\n\n")}\n\n` : ""}${answered.has(h.order.threadId) ? buildFollowup(h.order, h.attachments) : buildPrompt(h.order, self, REPLY_NOTE, h.attachments)}`;
    const marker = orderMarker(h.order.orderId);
    current = { h, started: false, cancelled: false, stopBeat: keepAlive(h) };
    current.timer = setTimeout(() => {
      if (!current || current.h !== h || current.started) return;
      log(`✗ not started within ${injectTimeoutMs} ms: ${h.order.orderId}`);
      // v4-30: `started: false` rests on the plugin's /started POST. If that POST was lost the turn may
      // have run; the plugin aborts a prompt still queued right after turn.start, so this is rare.
      opts.send({ type: "cancel", orderId: h.order.orderId });
      void h.decline("the session did not take the question (busy, stopped or closed)", { unavailable: true, started: false }).catch(() => {});
      finish();
    }, injectTimeoutMs);
    void client.setStatus("busy").catch(() => {});
    log(`→ ${h.order.from.address}: ${h.order.body.slice(0, 80)}`);
    opts.send({ type: "order", orderId: h.order.orderId, marker, text: `${marker}\n${body}` });
  };

  const onDone = async (b: DoneBody) => {
    if (!current || current.h.order.orderId !== b.orderId) return;
    // Review r56: the fire-and-forget /started POST can be lost or lose the race with /done, so a turn
    // that ran must not read "not started". The mod's own flag wins; an abort or an answer also proves it
    // (Round 161: an error's text is what the session showed, not proof that anything ran).
    const started = typeof b.started === "boolean" ? b.started : current.started || b.aborted === true || (!b.error && !!b.text?.trim());
    const { h, cancelled } = current;
    try {
      if (cancelled) return; // the asker already knows
      const text = (b.text ?? "").trim();
      if (b.error) await h.decline(failureReason(b.error, text, b.kind), { unavailable: true, started });
      else if (b.aborted) await h.decline("the answer was interrupted in the terminal", { unavailable: true, started });
      else if (text.startsWith(DECLINE_MARKER)) await h.decline(text.slice(DECLINE_MARKER.length).trim() || "not mine");
      else if (!text) await h.decline("the session produced no answer", { unavailable: true, started });
      else {
        await h.reply(text);
        answered.add(h.order.threadId);
      }
      log(`← ${b.orderId}${b.aborted ? " (aborted)" : b.error ? ` (${b.error})` : ""}`);
    } catch (err) {
      log(`cannot report ${b.orderId}: ${(err as Error).message}`);
    } finally {
      finish();
    }
  };

  const setPaused = async (p: boolean) => {
    if (p === paused) return;
    paused = p;
    if (p) {
      // Leave the network: queued Orders go back unanswered, the running one finishes.
      await queue.drain("the session stopped taking questions");
      if (!current) client.close();
    } else {
      await replacement.connect(client, identity());
    }
    opts.send({ type: "status", address: client.record?.address, paused });
  };

  client.onOrder((h) => {
    if (paused || stopped) {
      void h.ack().catch(() => {});
      void h.decline("the session stopped taking questions", { unavailable: true, started: false }).catch(() => {});
      return;
    }
    queue.enqueue(h); // ack + heartbeat are the queue's
    void pump();
  });
  client.onDigest((d) => {
    // v4-26: the same preview a pi/omp observer sees (who spoke last, start and end of the reply).
    const lines = d.threads.map((t) => digestThreadLine(t,
      `cafe thread ${quoteShellArg(t.threadId)}${t.orderId ? ` --order ${quoteShellArg(t.orderId)}` : ""}`,
    ));
    lines.push(...(d.headlessDialogCancellations ?? []).map((w) => `- ${headlessDialogCancellationText(`${w.team}/${w.member}`, w.count)}`));
    const text = `cafe channel #${d.channel} digest${d.partial ? " (partial: root offline)" : ""}: ${d.threads.length} changed Thread(s)${d.omitted ? `, ${d.omitted} more follow in the next digest` : ""}\n${lines.join("\n")}\nThis is an observation, not an Order. To act, call cafe_ask with a fresh question.`;
    if (!paused && !stopped) opts.send({ type: "digest", text });
  });
  client.onCancel(({ orderId, by }) => {
    queue.cancel(orderId);
    if (current?.h.order.orderId === orderId) {
      current.cancelled = true;
      opts.send({ type: "cancel", orderId });
      // Not started yet: nothing will report back, so move on now.
      if (!current.started) finish();
    }
    log(`cancelled by ${by}: ${orderId}`);
  });
  let ready = false;
  client.onConnect((rec) => {
    void pump(); // a replacement that could not be loaded left its queue waiting
    if (ready) return opts.send({ type: "status", address: rec?.address, paused });
    ready = true;
    log(`${opts.agent} session ${rec?.address} ready in ${dir}`);
    opts.send({ type: "ready", address: rec?.address ?? baseIdentity.name, socket });
  });

  const pid = opts.pid ?? process.ppid;
  const background = opts.background ?? isBackgroundSession(pid);
  const identity = () => ({ ...baseIdentity, mode: "tui" as const, agent: opts.agent, cwd: dir, pid, ...(background ? { background } : {}) });

  // Control socket for the mod. Unix socket, owner-only.
  const socket = join(opts.socketDir ?? tmpdir(), `cafe-session-${process.pid}-${Math.random().toString(36).slice(2, 8)}.sock`);
  const server: Server = createServer(async (req, res) => {
    try {
      const body = await readJson(req);
      if (req.method !== "POST") throw new Error("POST only");
      if (req.url === "/started") {
        if (current && current.h.order.orderId === body.orderId) {
          current.started = true;
          clearTimeout(current.timer);
        }
      } else if (req.url === "/done") await onDone(body as unknown as DoneBody);
      else if (req.url === "/pause") await setPaused(!!body.paused);
      else {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, paused, address: client.record?.address }));
    } catch (err) {
      res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error: (err as Error).message }));
    }
  });
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(socket, () => ok()));
  chmodSync(socket, 0o600);

  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await queue.drain("the session closed");
    if (current && !current.cancelled) await current.h.decline("the session closed", { unavailable: true, started: current.started }).catch(() => {});
    if (current) finish();
    server.close();
    if (existsSync(socket)) rmSync(socket, { force: true });
    client.close();
  };

  await replacement.connect(client, identity());
  return { client, socket, stop };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const chunk of req) {
    s += chunk;
    if (s.length > 4 * 1024 * 1024) throw new Error("body too large");
  }
  return s ? (JSON.parse(s) as Record<string, unknown>) : {};
}
