import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadBaristaIdentity } from "@cafe/protocol/cafe-file";
import { CafeClient, keepAlive, type OrderHandle } from "@cafe/protocol/client";
import { compactHistoryText, describeRosterChange, type Order } from "@cafe/protocol";
import { extractAttachments } from "./artifacts.ts";
import { CodexEngine } from "./bridge/codex.ts";
import type { Engine } from "./bridge/engine.ts";
import { turnFailure } from "./bridge/failure.ts";
import { OrderQueue } from "./queue.ts";
import { SelfReplacement } from "./self-replace.ts";

export const PRESETS = ["claude", "codex"] as const;

/**
 * What `--preset` runs, with the same read-only default as `cafe barista start --agent …`; `write` widens it.
 * Codex goes through the Bridge's engine (Round 188): `codex exec` cannot leave out the MCP servers of the
 * person's configuration, which run outside its sandbox.
 */
export function preset(name: string, dir: string, write = false): string | Engine | undefined {
  if (name === "codex") return new CodexEngine({ dir: resolve(dir), access: write ? "workspace-write" : "read-only", log: (m) => console.error(`[cafe serve] ${m}`) });
  if (name !== "claude") return undefined;
  const tools = `Read,Grep,Glob${write ? ",Edit,Write" : ""}`;
  return `claude -p --permission-mode dontAsk${write ? "" : " --strict-mcp-config"} --tools ${tools} --allowedTools ${tools}`;
}

/** The command as shown on the Agents page (the identity field holds at most 80 characters). */
export function commandLabel(exec: string): string {
  const one = exec.replace(/\s+/g, " ").trim();
  return one.length > 80 ? `${one.slice(0, 79)}…` : one;
}

export const DECLINE_MARKER = "CAFE_DECLINE:";
const MAX_OUTPUT = 1024 * 1024;

export interface ServeOptions {
  /**
   * What answers an Order: a shell command (prompt on stdin, or in the file named by `{prompt_file}`), or
   * an engine, which gets a new session per Order.
   */
  exec: string | Engine;
  dir: string;
  daemon: string;
  token?: string;
  /** Kill the command after this long (ms). 0 = no limit (heartbeats keep the Order alive). */
  timeoutMs?: number;
  log?: (msg: string) => void;
}

/** For an agent whose final message is the answer. */
export const REPLY_NOTE =
  "Answer directly and concisely; your final message is sent back as the reply. To send a file, add a line `CAFE_ATTACH: /absolute/path` — it is uploaded and removed from the text.";

const STDOUT_REPLY =
  "Answer directly and concisely; your entire stdout is sent back as the reply. To send a file, print a line `CAFE_ATTACH: /absolute/path` — it is uploaded and removed from the text. The cafe serve process holds the registered Barista identity; this shell command does not. Do not use `cafe ask` to act as this Barista. This command's only reply path is stdout.";

/** The text handed to the command for one Order. `replyNote` says how the answer gets back (stdout by default). */
export function buildPrompt(
  order: Order,
  self: { address: string; description: string },
  replyNote = STDOUT_REPLY,
  attachments?: Array<{ name: string; mime: string; size: number; path?: string }>,
): string {
  const lines = [
    `You are ${self.address} on the cafe agent network. Another agent or person sent you this question.`,
    `Your declared responsibility: ${self.description || "(none declared)"}`,
    `From: ${order.from.address}`,
    `Order: ${order.orderId} · Thread: ${order.threadId}`,
  ];
  if (attachments?.length) {
    lines.push("", "Attachments on this machine:");
    for (const a of attachments) lines.push(`- ${a.name} (${a.mime}, ${a.size} bytes)${a.path ? `: ${a.path}` : ""}`);
  }
  if (order.parentContext && order.parentThreadId) {
    lines.push("", `Parent task (Thread ${order.parentThreadId}, Order ${order.parentOrderId ?? "unknown"}):`, order.parentContext);
  }
  if (order.rootContext && order.rootContext !== order.parentContext) {
    lines.push("", "Original task this chain belongs to:", order.rootContext);
  }
  if (order.turn > 1 && order.history.length) {
    lines.push("", `This is a follow-up (turn ${order.turn}). Earlier in this conversation:`);
    for (const h of order.history) lines.push(`[${h.role === "customer" ? "asked" : "answered"} by ${h.from}]`, compactHistoryText(h.text), "");
  }
  lines.push(
    "",
    "Question:",
    order.body,
    "",
    replyNote,
    `If this question is clearly outside your responsibility, print a single line \`${DECLINE_MARKER} <short reason>\` instead.`,
    "If you need clarification or linked work, use Agent tools available to this same runtime and recipient; a separate CLI, Pi or OMP process does not inherit this Order's authority. If this runtime has no such tools, use the response mechanism above to answer or decline. Do not set a parent for an unrelated new question; to delegate, use an explicit target or broadcast.",
  );
  return lines.join("\n");
}

/** A Follow-up sent into an agent session that already holds the earlier turns (bridged Codex / Claude Baristas). */
export function buildFollowup(order: Order, attachments?: Array<{ name: string; mime: string; size: number; path?: string }>): string {
  return [
    `Follow-up from ${order.from.address} (turn ${order.turn}) in the same cafe conversation:`,
    "",
    order.body,
    ...(attachments?.length ? ["", "Attachments on this machine:", ...attachments.map((a) => `- ${a.name} (${a.mime}, ${a.size} bytes)${a.path ? `: ${a.path}` : ""}`)] : []),
    "",
    `Answer as before. If this is clearly outside your responsibility, reply with a single line \`${DECLINE_MARKER} <short reason>\` instead.`,
  ].join("\n");
}

/**
 * Turn any prompt-in/answer-out command (claude -p, a script) or a one-shot agent session into a Barista.
 * Orders run concurrently up to the `.cafe` concurrency; the rest queue.
 */
export async function serve(opts: ServeOptions): Promise<{ client: CafeClient; stop: () => void }> {
  const log = opts.log ?? ((m: string) => console.error(`[cafe serve] ${m}`));
  const dir = resolve(opts.dir);
  const loaded = loadBaristaIdentity(dir);
  const { identity } = loaded;

  const replacement = new SelfReplacement({ idle: () => active === 0, stop: () => stop(), log });
  const client = new CafeClient({ daemon: opts.daemon, token: opts.token, reconnect: true, log, outdated: replacement });
  replacement.watch(client);
  // An Order is acknowledged on arrival, so it needs heartbeats while it waits for a free slot.
  const queue = new OrderQueue();
  const running = new Map<string, () => void>(); // orderId → kill
  let active = 0;
  const label = typeof opts.exec === "string" ? opts.exec : `${opts.exec.kind} (one session per question)`;
  const answer = typeof opts.exec === "string" ? commandAnswer(opts.exec, dir) : engineAnswer(opts.exec);
  // v4-13: the team playbook is delivered once per process, before the first Order; roster
  // changes ride the next Order. Neither creates an extra turn.
  let teamNote: string | undefined;
  const rosterNotes: string[] = [];
  client.onTeamContext((tc) => {
    teamNote ??= tc.playbook;
  });
  client.onRoster((r) => {
    rosterNotes.push(describeRosterChange(r));
    if (rosterNotes.length > 5) rosterNotes.splice(0, rosterNotes.length - 5);
  });

  const run = async (h: OrderHandle) => {
    // #257: serve hands the prompt to the command now; that is the dispatch point (no message_end).
    h.markDispatched?.();
    active++;
    void client.setStatus("busy").catch(() => {});
    const stopBeat = keepAlive(h);
    const notes = [teamNote, ...rosterNotes.splice(0)].filter(Boolean) as string[];
    teamNote = undefined;
    const prompt = `${notes.length ? `${notes.join("\n\n")}\n\n` : ""}${buildPrompt(h.order, { address: client.record?.address ?? identity.name, description: identity.description }, typeof opts.exec === "string" ? undefined : REPLY_NOTE, h.attachments)}`;
    log(`→ ${h.order.from.address}: ${h.order.body.slice(0, 80)}`);
    try {
      const result = await answer(prompt, opts.timeoutMs ?? 0, (kill) => running.set(h.order.orderId, kill));
      if ("cancelled" in result) return log(`✗ cancelled ${h.order.orderId}`);
      const text = "text" in result ? result.text : "";
      if ("failed" in result) {
        await h.decline(result.failed, { unavailable: true, ...(result.started === undefined ? {} : { started: result.started }) });
      } else if (text.startsWith(DECLINE_MARKER)) {
        await h.decline(text.slice(DECLINE_MARKER.length).trim() || "not mine");
      } else {
        const parsed = await extractAttachments(`http://${opts.daemon}`, text, opts.token ?? process.env.CAFE_TOKEN);
        if (!parsed.text && !parsed.attachments.length) {
          await h.decline("no answer produced", { unavailable: true, started: true });
        } else {
          await h.reply(parsed.text, true, parsed.attachments);
        }
      }
      log(`← ${h.order.orderId} (${"failed" in result ? "failed" : "ok"})`);
    } catch (err) {
      await h.decline(`could not answer: ${(err as Error).message}`, { unavailable: true }).catch(() => {});
    } finally {
      stopBeat();
      running.delete(h.order.orderId);
      active--;
      if (active === 0 && queue.length === 0) void client.setStatus("idle").catch(() => {});
      pump();
    }
  };

  const pump = () => {
    while (!replacement.pending && active < (identity.concurrency ?? 1) && queue.length) {
      const next = queue.take()!; // stops the wait heartbeat; `run` takes over with its own
      void run(next.h);
    }
  };

  client.onOrder((h) => {
    queue.enqueue(h); // ack + heartbeat are the queue's
    pump();
  });
  client.onCancel(({ orderId, by }) => {
    queue.cancel(orderId);
    running.get(orderId)?.();
    log(`cancelled by ${by}: ${orderId}`);
  });

  const stop = () => {
    queue.drain("barista is shutting down");
    for (const kill of running.values()) kill();
    if (typeof opts.exec !== "string") void opts.exec.close();
    client.close();
  };

  if (opts.exec instanceof CodexEngine) await opts.exec.preflight().catch((err) => { stop(); throw err; });

  const rec = await replacement.connect(client, { ...identity, mode: "cli", agent: "command", command: commandLabel(label), cwd: dir, pid: process.pid });
  if (rec) log(`serving as ${rec.address} with: ${label}`);
  return { client, stop };
}

type Answer = { text: string } | { failed: string; started?: boolean } | { cancelled: true };
type Answerer = (prompt: string, timeoutMs: number, onKill: (kill: () => void) => void) => Promise<Answer>;

const commandAnswer = (command: string, dir: string): Answerer => async (prompt, timeoutMs, onKill) => {
  const tmp = command.includes("{prompt_file}") ? mkdtempSync(join(tmpdir(), "cafe-prompt-")) : undefined;
  try {
    if (tmp) writeFileSync(join(tmp, "prompt.md"), prompt);
    const cmd = tmp ? command.replaceAll("{prompt_file}", JSON.stringify(join(tmp, "prompt.md"))) : command;
    const r = await exec(cmd, dir, tmp ? undefined : prompt, timeoutMs, onKill);
    if (r.cancelled) return { cancelled: true };
    if (r.code !== 0) return { failed: `command failed (exit ${r.code}${r.timedOut ? ", timed out" : ""}): ${r.stderr.trim().slice(-300) || "no output"}`, started: true };
    return { text: r.stdout.trim() };
  } finally {
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  }
};

const engineAnswer = (engine: Engine): Answerer => async (prompt, timeoutMs, onKill) => {
  const cancel = new AbortController();
  onKill(() => cancel.abort());
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined;
  const r = await engine.run({ prompt, followup: prompt, oneShot: true, signal: timeout ? AbortSignal.any([cancel.signal, timeout]) : cancel.signal });
  if (cancel.signal.aborted) return { cancelled: true };
  if (r.status === "completed") return { text: r.text };
  return { failed: timeout?.aborted ? `${engine.kind} timed out` : r.status === "interrupted" ? `${engine.kind} was interrupted` : turnFailure(engine.kind, r), started: r.started };
};

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
}

/** Run a shell command in its own process group; killing it takes the whole group down. */
function exec(cmd: string, cwd: string, stdin: string | undefined, timeoutMs: number, onKill: (kill: () => void) => void): Promise<ExecResult> {
  return new Promise((resolveP, reject) => {
    const child = spawn("/bin/sh", ["-c", cmd], { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CAFE_HEADLESS: "1" } });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    const signal = (s: NodeJS.Signals) => {
      try {
        process.kill(-child.pid!, s);
      } catch {
        child.kill(s);
      }
    };
    const kill = () => {
      if (child.exitCode !== null) return;
      signal("SIGTERM");
      setTimeout(() => child.exitCode === null && signal("SIGKILL"), 3000).unref();
    };
    onKill(() => {
      cancelled = true;
      kill();
    });
    child.on("error", reject);
    child.stdout.on("data", (d) => {
      if (stdout.length < MAX_OUTPUT) stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-8192);
    });
    const timer = timeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs) : undefined;
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      // Grandchildren may outlive the shell; clean up the group.
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {}
      resolveP({ code: code ?? 1, stdout, stderr, timedOut, cancelled });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(stdin ?? "");
  });
}
