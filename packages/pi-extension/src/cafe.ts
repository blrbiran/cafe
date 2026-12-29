import { linkedTaskEvidenceLines } from "@cafe/protocol/order-wait";
import { isLoopbackAddr } from "@cafe/protocol/urls";
import { isOpenStatus } from "@cafe/protocol/status";
import { uploadAttachment as uploadFile } from "@cafe/protocol/artifacts";
import { localDaemonAddr } from "@cafe/protocol/local-daemon";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, realpathSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { compactHistoryText, declineStartedNote, DIALOG_LIMIT_COMMAND, DIALOG_STEER_TEXT, describeRosterChange, digestThreadLine, headlessDialogCancellationText, orderDeliveryFailure, orderReplyView, relayUnverified, waitingText, type AgentRecord, type Attachment, type ChannelDigest, type Order, type ThreadEnvelope, type WaitingFor } from "@cafe/protocol";
import { CafeFileError, loadAgentIdentity, loadTeamMember, managedAgentResumeStore, readTeamRoster } from "@cafe/protocol/cafe-file";
import { discoverRoster } from "./roster.ts";
import { objectParams, strictTool, strictToolProblem } from "./params.ts";
import { enforceReadonly } from "./readonly.ts";
import { textRows } from "./rows.ts";
import { selfReload, takeHandover, typing, type Handover, type Pair } from "./self-reload.ts";
import { CUT_OFF_WAKE, isBackground, onTerminate, savedWork, useDefaultModel, workFile } from "./restart.ts";
import { ownGroups, reapRunGroups, trackShellGroups } from "./reap.ts";
import { reloads } from "@cafe/protocol/self-reload";
import { CafeClient, keepAlive, type OrderHandle, type OrderResultReply } from "@cafe/protocol/client";

const STATUS_KEY = "cafe";
const COLLECTED_RESULT_CHARS = 1500;

/**
 * v4-21 (#271): how much reply text reaches a member's context. The person's transcript keeps the
 * whole text (`details.fullText`); the message content — what the model reads, on every later turn —
 * is clipped once, at send time, so it never changes and caches cleanly on pi and omp.
 */
export const CONTEXT_BUDGET = { note: 200, answer: 4_000, other: 1_200, message: 8_000, waitReply: 4_000, waitTotal: 12_000, collectedTotal: 8_000 } as const;
export type ContextTier = "note" | "answer" | "other";

/** Where the whole text is: the tool for every member, the CLI for a shell. */
export function resultPointer(threadId: string, orderId: string): string {
  return `cafe_result({ threadId: "${threadId}", orderId: "${orderId}" }) — or \`cafe thread ${threadId} --order ${orderId}\` in a shell`;
}

/** Keep the start and the end of a long text, say how much was left out, and where the rest is. */
export function clipForContext(text: string, budget: number, pointer?: string): string {
  if (text.length <= budget) return text;
  const head = Math.floor(budget * 0.75);
  const tail = Math.floor(budget * 0.15);
  return `${text.slice(0, head)}\n… [${text.length - head - tail} more characters] …\n${text.slice(text.length - tail)}${pointer ? `\nFull text: ${pointer}` : ""}`;
}

/** A progress note: one line, the start of the text. */
export function noteLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > CONTEXT_BUDGET.note ? `${flat.slice(0, CONTEXT_BUDGET.note)}… (progress note)` : flat;
}

export function daemonAddr(): string {
  return localDaemonAddr();
}

async function healthy(addr: string, signal?: AbortSignal): Promise<boolean> {
  try {
    const timeout = AbortSignal.timeout(1000);
    const res = await fetch(`http://${addr}/api/health`, { signal: signal ? AbortSignal.any([timeout, signal]) : timeout });
    return res.ok;
  } catch {
    return false;
  }
}

/** Reply attachments are uploaded to the local daemon first, then referenced by metadata (v4-1 phase 2). */
function uploadAttachment(path: string): Promise<Attachment> {
  return uploadFile((p, init) => fetch(`http://${daemonAddr()}${p}`, init), path, { token: process.env.CAFE_TOKEN, missing: (f) => `attachment not found: ${f}` });
}

/** The `cafe` CLI entry: the installed `@cafe/cli`, else the sibling workspace package. */
function cafeCliPath(): string {
  // Published package: dist/pi-extension.js, with the CLI entry in ../bin/cafe.js.
  const bundled = fileURLToPath(new URL("../bin/cafe.js", import.meta.url));
  if (existsSync(bundled)) return bundled;
  try {
    return fileURLToPath(import.meta.resolve("@cafe/cli"));
  } catch {
    return fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
  }
}

/**
 * Make sure a local Daemon is running. If `addr` is loopback and nothing answers,
 * run `cafe daemon start` detached (it uses the installed autostart service if
 * there is one, else spawns the daemon) and poll /api/health for up to `timeoutMs`.
 */
export async function ensureDaemon(addr = daemonAddr(), timeoutMs = 5000, signal?: AbortSignal): Promise<boolean> {
  if (await healthy(addr, signal)) return true;
  if (signal?.aborted || !isLoopbackAddr(addr)) return false;
  const cli = cafeCliPath();
  // Under oh-my-pi (Bun) process.execPath is the omp binary itself: start the daemon with Node.
  const node = process.versions.bun ? (process.env.CAFE_NODE ?? "node") : process.execPath;
  const child = spawn(node, [cli, "daemon", "start", "--auto"], { detached: true, stdio: "ignore", env: process.env });
  if (child.pid) ownGroups.add(child.pid);
  child.on("error", () => {});
  child.unref();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 200));
    if (signal?.aborted) return false;
    if (await healthy(addr, signal)) return true;
  }
  return false;
}

/** Running inside oh-my-pi (a Bun build of pi) rather than pi on Node. Override with CAFE_HOST_AGENT=pi|omp. */
export function isOmp(): boolean {
  return process.env.CAFE_HOST_AGENT ? process.env.CAFE_HOST_AGENT === "omp" : !!process.versions.bun;
}

/** #347: how the last assistant message of a run stopped, when the runtime exposes it. */
export interface RunEnding {
  stopReason?: string;
  errorMessage?: string;
}

function isAssistant(message: unknown): message is { role: "assistant"; timestamp?: unknown; content?: unknown; stopReason?: unknown; errorMessage?: unknown } {
  return (message as { role?: unknown } | undefined)?.role === "assistant";
}

export function finalAssistantEnding(messages: readonly unknown[]): RunEnding | undefined {
  const message = messages.findLast(isAssistant);
  if (!message) return undefined;
  return {
    ...(typeof message.stopReason === "string" ? { stopReason: message.stopReason } : {}),
    ...(typeof message.errorMessage === "string" ? { errorMessage: message.errorMessage } : {}),
  };
}

function sameAssistant(observed: unknown, candidate: unknown): boolean {
  if (!isAssistant(observed) || !isAssistant(candidate)) return false;
  if (observed === candidate) return true;
  if (typeof observed.timestamp !== "number" || observed.timestamp !== candidate.timestamp || observed.stopReason !== candidate.stopReason) return false;
  const left = assistantRunText(observed);
  const right = assistantRunText(candidate);
  return left?.text === right?.text && left?.withTool === right?.withTool;
}

type RunEnd = { host: "pi"; aborted: boolean } | { host: "omp"; messages: readonly unknown[] } | { host: "shutdown" };

/**
 * #347: the failure a run ended on, as one of these fixed categories. Only allowlisted text reaches
 * the Thread: regex redaction cannot guarantee a secret-free string, and a provider error body can
 * carry private paths or payloads. The raw message stays in the runtime's own worker log.
 */
export type ModelFailureCategory = "module_load" | "rate_limit" | "auth" | "network" | "output_limit" | "unknown";

export function classifyModelFailure(errorMessage: string | undefined): ModelFailureCategory {
  const s = (errorMessage ?? "").toLowerCase();
  if (/cannot find module|err_module_not_found|module_not_found|imported from|failed to load|err_dlopen/.test(s)) return "module_load";
  if (/rate.?limit|\b429\b|too many requests|quota exceeded|resource_exhausted/.test(s)) return "rate_limit";
  if (/\b401\b|\b403\b|unauthori[sz]ed|forbidden|authentication|invalid api key|incorrect api key|permission denied/.test(s)) return "auth";
  if (/econnreset|econnrefused|econnaborted|etimedout|enotfound|eai_again|epipe|socket hang up|network|fetch failed|connection reset|getaddrinfo|timed out|timeout/.test(s)) return "network";
  if (/\b(?:whole|entire) output spent on reasoning\b|\b(?:output|reasoning) (?:token )?budget (?:was )?exhausted\b/.test(s)) return "output_limit";
  return "unknown";
}

const FAILURE_TEXT: Record<ModelFailureCategory, string> = {
  module_load: "model_error (module load failure)",
  rate_limit: "model_error (provider rate limit)",
  auth: "model_error (provider authentication failed)",
  network: "model_error (network failure reaching the provider)",
  output_limit: "model_error (output budget exhausted; lower the reasoning budget or raise the output limit)",
  unknown: "model_error (the model call failed)",
};

export interface ModelFailure {
  errorMessage?: string;
  /** Text produced before the error; `interimStored` is whether it was really posted as an interim. */
  partial?: { chars: number; interimStored: boolean };
}

/**
 * #347: the decline reason for a run that ended with `stopReason: "error"`. It names the failure
 * kind (so it is not read as the ordinary "no answer produced") using fixed text only, and says
 * whether an interim reply was actually stored. No raw error substring is copied.
 */
export function modelFailureReason(failure: ModelFailure): string {
  const what = FAILURE_TEXT[classifyModelFailure(failure.errorMessage)];
  const partial = failure.partial
    ? ` after a partial answer (${failure.partial.chars} characters, ${failure.partial.interimStored ? "posted as an interim reply" : "could not confirm the interim reply"})`
    : "";
  return `${what}${partial}${failure.errorMessage?.trim() ? "; the raw error is in the runtime log" : ""}`;
}

/** v4-28 (#297): one assistant message's text in an Order run, as the extension recorded it. */
export interface RunText {
  text: string;
  /** The same message also called a tool (a `toolCall` block). */
  withTool: boolean;
  /** Written after a wake for another Order (a digest, an observation, another Thread's reply). */
  foreign?: boolean;
}

/** v4-28: the text blocks of one assistant message, each trimmed, joined by a blank line. */
export function assistantRunText(message: unknown): RunText | undefined {
  const m = message as { role?: string; content?: unknown };
  if (m?.role !== "assistant") return undefined;
  if (typeof m.content === "string") return m.content.trim() ? { text: m.content.trim(), withTool: false } : undefined;
  if (!Array.isArray(m.content)) return undefined;
  const blocks = m.content as Array<{ type?: string; text?: string }>;
  const text = blocks.filter((c) => c?.type === "text").map((c) => (c.text ?? "").trim()).filter(Boolean).join("\n\n");
  return text ? { text, withTool: blocks.some((c) => c?.type === "toolCall") } : undefined;
}

/** v4-28: a one-line lead-in to a tool call ("I'll run the tests now.") is not part of the answer. */
export const NARRATION_CHARS = 160;
/**
 * #342: the most text one implicit reply carries. It matches the daemon's 12 000-character report
 * and clarification-answer bound, so every eligible character of the run is kept in the journal;
 * consumers keep their smaller previews (`clipForContext`, the Thread list, `cafe_result`). The
 * final answer is never cut here, even when it alone is longer.
 */
export const RUN_REPLY_MAX = 12_000;
/** Room reserved for the omission note when the earlier text has to be cut. */
const OMIT_NOTE_ROOM = 160;
const OMIT_NOTE_SEP = 2;

const isNarration = (t: RunText) => t.withTool && t.text.length < NARRATION_CHARS && !t.text.includes("\n") && !t.text.includes("`");

function composeRunProgress(texts: readonly RunText[], interims: readonly string[]): string {
  const seen = new Set(interims.map((text) => text.trim()));
  const progress: string[] = [];
  let room = RUN_REPLY_MAX;
  for (const entry of texts) {
    if (entry.foreign || isNarration(entry) || seen.has(entry.text)) continue;
    if (progress.length) room -= 2;
    if (room <= 0) break;
    progress.push(prefixChars(entry.text, room));
    if (entry.text.length >= room) break;
    room -= entry.text.length;
    seen.add(entry.text);
  }
  return progress.join("\n\n");
}

/** Cut `text` to `room` characters without splitting a surrogate pair. */
function prefixChars(text: string, room: number): string {
  const cut = text.slice(0, room);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * v4-28 (#297) / #342: the reply an Order run ends with when the member did not submit one
 * explicitly. The last text is the final text, kept whole. Earlier texts of the run stay before it
 * — a receipt written next to a tool call used to vanish behind a short closing line — except
 * one-line lead-ins to a tool call, text written for another trigger, and repeats of the final
 * text or of an interim reply.
 *
 * A reply that fits `RUN_REPLY_MAX` is returned unchanged: the journal, `cafe_result` and
 * `cafe thread` then hold what the member actually wrote. A longer one keeps the head of the
 * earlier text (never a marker instead of it), the whole final text, and an omission note next to
 * the cut; the old rule kept the tail and put the marker first, so the opening characters were
 * unrecoverable after the fact. Consumer previews stay as they were.
 */
export function composeRunReply(texts: readonly RunText[], interims: readonly string[] = []): string | undefined {
  const last = texts.at(-1);
  if (!last) return undefined;
  const final = last.text;
  const repeats = new Set([final, ...interims.map((t) => t.trim())]);
  const earlier = texts.slice(0, -1).filter((t) => !t.foreign && !isNarration(t) && !repeats.has(t.text)).map((t) => t.text);
  if (!earlier.length) return final;
  const whole = [...earlier, final].join("\n\n");
  if (whole.length <= RUN_REPLY_MAX) return whole;
  // The final answer is never cut. If it leaves no room, the earlier part cannot be kept and no
  // marker is put in its place: a marker at the head would recreate #342's lost opening.
  const roomForEarlier = RUN_REPLY_MAX - final.length - 2;
  const keepBudget = roomForEarlier - OMIT_NOTE_ROOM - OMIT_NOTE_SEP;
  if (roomForEarlier <= 0 || keepBudget <= 0) return final;
  const kept: string[] = [];
  let keptChars = 0;
  let used = 0;
  for (const text of earlier) {
    const sep = kept.length ? 2 : 0;
    if (used + sep + text.length <= keepBudget) {
      kept.push(text);
      used += sep + text.length;
      keptChars += text.length;
      continue;
    }
    const room = keepBudget - used - sep;
    if (room > 0) {
      const head = prefixChars(text, room);
      if (head) {
        kept.push(head);
        keptChars += head.length;
      }
    }
    break;
  }
  if (!kept.length) return final;
  const omitted = earlier.reduce((n, t) => n + t.length, 0) - keptChars;
  if (omitted <= 0) return whole;
  const note = `[… ${omitted} characters written earlier in this run are not included from this point; the final answer follows]`;
  return [...kept, note, final].join("\n\n");
}

/** Compact transcript of the earlier turns of a Thread, oldest first. */
export function formatHistory(history: Order["history"]): string {
  return history
    .map((h) => `[${h.role} ${h.from}]\n${compactHistoryText(h.text)}`)
    .join("\n\n");
}

/** v4-29: an Order pi had already started when it was cancelled. */
export interface CancelledOrder { orderId: string; threadId: string; from: string; by: string; frozen: boolean; /** Round 192: not cancelled; a restart ended its run. */ interrupted?: true }

/** v4-29: the note put at the top of the next Order's prompt, so the model stops owing the old one. */
export function cancelledNote(cancelled: readonly CancelledOrder[]): string {
  return cancelled.map((c) => {
    if (c.interrupted) return `Note: Cafe restarted while you were on the Order from ${c.from} (thread ${c.threadId}), so that Order has ended and its asker knows. Do not go on with it or report on it unless you are asked again.`;
    const lost = `Before this Order: the Order from ${c.from} (thread ${c.threadId}) ${endedBy(c)}.`;
    if (c.frozen) return `${lost} It needs no cafe reply; continue its work only if the person at this terminal asks.`;
    return `${lost}${c.by === "replaced" ? " Do not do the earlier one." : ""} It needs no answer, report or decline from you. Answer only the Order below.`;
  }).join("\n");
}

/** Round 193: `replaced` is not a person's name. */
const endedBy = (c: { by: string }) => (c.by === "replaced" ? "was replaced by a newer one from its asker" : `was cancelled by ${c.by}`);

/** v4-29: the cafe_reply error for a cancelled Order. */
function cancelledError(c: CancelledOrder): Error {
  return new Error(`The Order from ${c.from} in thread ${c.threadId} ${endedBy(c)}; it needs no answer, report or decline. Answer only the Order you are handling now: cafe_reply({ finalResult: true, text }) without threadId, or end your turn with the answer.`);
}

export function orderPrompt(order: Order, self?: AgentRecord, attachments?: Array<{ name: string; mime: string; size: number; path?: string }>): string {
  const to = self ? ` to you (${self.address})` : "";
  const head =
    order.turn > 1 && order.history.length
      ? [
          `☕ cafe follow-up (turn ${order.turn}) from ${order.from.address}${to}`,
          `orderId: ${order.orderId} · threadId: ${order.threadId}`,
          "",
          "This continues an earlier conversation in this thread. You may have handled other work since then, so rely on this transcript, not your memory:",
          "",
          formatHistory(order.history),
          "",
          "--- new message ---",
        ]
      : [`☕ cafe Order from ${order.from.address}${to}`, `orderId: ${order.orderId} · threadId: ${order.threadId}`, ""];
  // #149: an unverified `via` is a display claim, not authenticated provenance. Say so plainly
  // instead of passing it on as if a relaying Agent had been confirmed.
  const relay = order.via
    ? [relayUnverified(order)
        ? `Note: ${order.via.address} claims to relay this; the relay is unverified (no authenticated actor).`
        : `Relayed by ${order.via.address}.`, ""]
    : [];
  return [
    ...head,
    ...relay,
    ...(order.parentContext && order.parentThreadId ? [`Parent task (${order.parentThreadId}):\n${order.parentContext}`, ""] : []),
    ...(order.rootContext && order.rootContext !== order.parentContext ? [`Original task this chain belongs to:\n${order.rootContext}`, ""] : []),
    ...(order.clarificationRecipient ? [`This is the person's answer to your clarification. Continue the original work. If its Order already closed, use cafe_reply with reportThreadId=${order.parentThreadId} and reportOrderId=${order.parentOrderId} to send the result.`, ""] : []),
    order.body,
    ...(attachments?.length ? ["", "Attachments on this machine:", ...attachments.map((a) => `- ${a.name} (${a.mime}, ${a.size} bytes)${a.path ? `: ${a.path}` : ""}`)] : []),
    "",
    "Answer this Order directly; your final reply in this turn is sent back to the asker.",
    "If it is outside your responsibility or scope, call cafe_decline with a short reason instead of answering.",
    "Send an interim with cafe_reply only when the plan changes or something blocks; the asker sees it without being woken.",
    "An unrelated new question → cafe_ask without escalate. To ask the sender of THIS Order a clarifying question, call cafe_ask with escalate=true (it creates a sub-thread; do not pass threadId). To assign linked work, call cafe_ask with delegate=true and an explicit to.",
    "A new Order defaults to this agent's home channel; pass channel to post elsewhere (channels are scopes, not secrets).",
  ].join("\n");
}

function resultReplyLines(reply: OrderResultReply): string[] {
  const source = reply.source === "operator" ? " (operator override)" : "";
  const reference = reply.eventId ? ` [reply ${reply.eventId}]` : "";
  return ["", `## ${reply.address ?? reply.agentId}${source}${reference}`, reply.text];
}

/** Human-readable text for a Thread event, or undefined when it should not wake or show. */
export function describeThreadEvent(env: ThreadEnvelope, addr: (id: string) => string): string | undefined {
  const ev = env.event;
  switch (ev.type) {
    case "order.replied":
    case "order.overridden":
    case "order.final-accepted": {
      const reply = orderReplyView(ev);
      if (!reply) return undefined;
      const speaker = reply.source === "operator" ? `an operator override for ${addr(reply.agentId)}` : addr(reply.agentId);
      const label = reply.resultPending ? "Result pending" : reply.final ? "Reply" : reply.queued ? "Queued" : "Interim reply";
      return `☕ ${label} from ${speaker} (threadId ${env.threadId}):\n\n${reply.text}`;
    }
    case "order.declined":
      // A grace skip is not a refusal: the member never acknowledged before the question closed.
      if (ev.skipped) return `☕ ${addr(ev.agentId)} had not picked up the question when it closed (threadId ${env.threadId})`;
      return `☕ ${addr(ev.agentId)} declined (threadId ${env.threadId}): ${ev.reason}${declineStartedNote(ev)}`;
    case "order.reported":
      // v4-22: a result that arrived after the Order this session asked had closed.
      return `☕ Report from ${addr(ev.agentId)} on your earlier request (Order ${env.orderId}, threadId ${env.threadId}):\n\n${ev.text}`;
    case "order.closed":
      // v4-22 rev.3: run C (r49) — told only "closed: done … follow up", the asker chased a result
      // that was still being produced. Linked work still running means a report is coming.
      if (ev.linkedOpen) {
        // The count is a lower bound on a child Host, so no number is shown.
        return `☕ Order ${env.orderId} closed: ${ev.status}, but delegated work it started is still running. The report will reach you here when it finishes; no need to follow up.`;
      }
      return `☕ Order ${env.orderId} closed: ${ev.status}. To follow up with whoever answered, call cafe_ask with threadId "${env.threadId}".`;
    default:
      return undefined;
  }
}

function finalReplyWasRejected(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code;
  return code === "not_registered" || code === "not_a_target" || code === "not_found" || code === "bad_assignment" || code === "bad_request" ||
    code === "defer_unsupported" || code === "defer_conflict" || code === "order_closed" || code === "order_inactive" || code === "not_ready" || code === "unknown_method";
}

interface Working {
  handle: OrderHandle;
  /** #410: the start grant this injection holds (managed sessions). */
  grantId?: string;
  stopHeartbeat: () => void;
  declined: boolean;
  /** #552: this Order was put off before; now it is its turn. */
  held?: true;
  /** #552: the model put it back in the queue in this run. */
  putOff?: true;
  /** pi has processed the injected cafe-order message (seen in message_end). */
  seen: boolean;
  /** #257: the queue row was marked dispatched (the runtime accepted the injection). */
  dispatched?: boolean;
  /** A human message arrived after ours: later assistant text answers the human, not the Order. */
  frozen: boolean;
  /** #495: the supervisor is stopping this run for opening this many dialogs nobody can answer. */
  dialogLimit?: number;
  /** v4-28 (#297): every assistant text of this run, in order; the reply is composed from them. */
  texts: RunText[];
  /** v4-28: interim replies this run sent with cafe_reply (not repeated in the final reply). */
  interims: string[];
  /** v4-28: Threads this run asked; their reply wakes are about this Order. */
  ownThreads: Set<string>;
  /** v4-28: texts are being written after another trigger's wake. */
  foreign: boolean;
  ownedToolCalls?: Set<string>;
  /** An owned tool reported success. Starts and synthetic errors do not prove execution. */
  sawToolWork?: boolean;
  /** The latest assistant message in this loop, even if it carried no text. */
  ending?: RunEnding & { message: unknown; text?: RunText; foreign: boolean };
  /** True means a final or defer was committed or its receipt is uncertain. */
  finalSubmission?: Promise<boolean>;
  declineSubmission?: Promise<void>;
  settlement?: Promise<void>;
  unconfirmedDefer?: string;
  /** Inject watchdog (cleared once the message is seen). */
  watchdog?: ReturnType<typeof setTimeout>;
  /** v4-22: when this Order became the active one (the ambiguity guard compares delegation wakes). */
  startedAt?: number;
  /** v4-29: cancelled Orders noted at the top of this Order's prompt (cleared once it is seen). */
  told?: CancelledOrder[];
}

const DEFAULT_INJECT_TIMEOUT_MS = 120_000;
const DEFAULT_ASK_WAIT_MS = 10 * 60_000;

/** Heartbeat interval for Orders held by this agent. Env: CAFE_HEARTBEAT_MS (tests). */
function heartbeatMs(): number | undefined {
  const v = Number(process.env.CAFE_HEARTBEAT_MS);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

/**
 * #208: a team TUI member keeps a durable resume proof so a restarted terminal re-registers with the
 * same agentId and can still report on / answer for its earlier Order. Non-team sessions stay
 * per-process random. A mismatched scope starts a fresh identity instead of failing to boot.
 */
export function teamResumeStore(identity: { team?: string; member?: string; name?: string }, cwd = process.cwd()): ReturnType<typeof managedAgentResumeStore> | undefined {
  if (!identity.team || !identity.member) return undefined;
  const home = process.env.CAFE_HOME || join(homedir(), ".cafe");
  const safe = (s: string) => s.replace(/[^a-zA-Z0-9_.-]/g, "_");
  const file = join(home, "agent-identities", `team-${safe(identity.team)}-${safe(identity.member)}-${createHash("sha256").update(cwd).digest("hex").slice(0, 8)}.json`);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const store = managedAgentResumeStore(file);
    if (!store) return undefined;
    const saved = store.load();
    // A stale proof from a different directory/daemon would throw at connect(); treat it as absent.
    if (saved && !saved.proof) return undefined;
    return store;
  } catch {
    return undefined;
  }
}

/**
 * r56 (#289): how long `cafe_ask({ wait: true })` blocks. Past it the call returns what arrived so far
 * and the rest comes as cafe-reply messages; the Order is never cancelled. A member that is busy or
 * stuck (its heartbeat keeps the Order alive for hours) must not hold the asker. Env: CAFE_ASK_WAIT_MS.
 */
export function askWaitMs(): number {
  const v = Number(process.env.CAFE_ASK_WAIT_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_ASK_WAIT_MS;
}

/** How long an injected Order may wait unprocessed while pi is idle. Env: CAFE_INJECT_TIMEOUT_MS. */
export function injectTimeoutMs(): number {
  const v = Number(process.env.CAFE_INJECT_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_INJECT_TIMEOUT_MS;
}

/** A session with a person at its terminal (the same test registration uses for `mode`). */
function isTui(ctx: Pick<ExtensionContext, "hasUI" | "mode"> | undefined): boolean {
  return !!ctx?.hasUI && ctx.mode === "tui";
}

/** #303: the supervisor's steer after repeated cancelled dialogs (a role "user" message). */
export function isDialogSteer(m: unknown): boolean {
  const content = (m as { content?: unknown })?.content;
  const text = typeof content === "string"
    ? content
    : Array.isArray(content) ? content.map((c) => (c as { type?: string; text?: string })?.type === "text" ? (c as { text?: string }).text ?? "" : "").join("") : "";
  return text.trim() === DIALOG_STEER_TEXT;
}

/** True if `m` is the injected cafe-order custom message for `orderId` (pi CustomMessage shape). */
export function isOrderMessage(m: unknown, orderId: string): boolean {
  const x = m as { role?: string; customType?: string; details?: { order?: { orderId?: string } } };
  return x?.role === "custom" && x.customType === "cafe-order" && x.details?.order?.orderId === orderId;
}

/**
 * r53 (r52 review item 8): an Order injected with `deliverAs: "followUp"` cannot be taken back once
 * pi has queued it. When it is declined or cancelled before the runtime reached it (watchdog, a
 * dialog, a cancel), the message would still reach the model later and start work no one waits for.
 * Before each model call, such a message is rewritten into a short note saying it was withdrawn.
 */
export function withdrawnContext<M>(messages: M[], withdrawn: ReadonlyMap<string, string>): M[] | undefined {
  if (!withdrawn.size) return undefined;
  let changed = false;
  const out = messages.map((m) => {
    const x = m as { role?: string; customType?: string; details?: { order?: { orderId?: string; from?: { address?: string } } } };
    const id = x?.role === "custom" && x.customType === "cafe-order" ? x.details?.order?.orderId : undefined;
    const why = id ? withdrawn.get(id) : undefined;
    if (!why) return m;
    changed = true;
    const from = x.details?.order?.from?.address ?? "the asker";
    return { ...m, content: `☕ A cafe Order from ${from} was withdrawn before you started it (${why}). Do not work on it and do not reply to it; the asker has already been told.` } as M;
  });
  return changed ? out : undefined;
}

/** Retry a daemon call across a reconnect (the client re-registers with the same agentId). */
async function persist(fn: () => Promise<void>, tries = 30, delayMs = 1000): Promise<void> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === "order_closed" || code === "order_inactive" || i >= tries - 1) throw err;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}

/**
 * #200: the cafe_ask parameters this extension build registers. Declared at registration so the
 * daemon's playbook only names capabilities this process really has. Update this list whenever a new
 * cafe_ask option is added (a stale list is detected by the playbook-consistency test).
 */
export const PI_TOOL_FEATURES = ["ask", "delegate", "escalate", "broadcast", "collect", "report", "attach", "result", "order-start", "queue"];

/**
 * cafe pi extension: registers this session with the local Daemon as a Barista
 * (or Customer), serves incoming Orders when idle, and exposes cafe_* tools.
 */
export default function cafe(pi: ExtensionAPI) {
  const readonly = enforceReadonly(pi);
  let client: CafeClient | undefined;
  type Startup = { controller: AbortController; client?: CafeClient };
  let startup: Startup | undefined;
  let ctxRef: ExtensionContext | undefined;
  let role: "barista" | "customer" = "customer";
  let anonymousCustomer = false;
  /** Why cafe is unavailable in this session (bad .cafe, unreachable daemon); cleared on startup. */
  let startupError: string | undefined;
  /** A next step that belongs to the specific startup failure (never the generic "cafe init" hint). */
  let startupNext: string | undefined;
  /** #284: every cafe tool as registered, for the load-time self-check reported at registration. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- each tool has its own params type
  const cafeTools: any[] = [];
  const strictCafeTool: typeof strictTool = (def) => {
    const tool = strictTool(def);
    cafeTools.push(tool);
    return tool;
  };
  const toolProblem = () => strictToolProblem(cafeTools);
  /** `held` (#552): the model put it off; it waits until nothing this session handed out is unfinished. */
  type QueuedOrder = { handle: OrderHandle; stopHeartbeat: () => void; arrivedAt: number; held?: true; begun?: true };
  /** Received Orders waiting their turn; acked and heartbeating from arrival. */
  const queue: QueuedOrder[] = [];
  let current: Working | undefined;
  let shuttingDown = false;
  /**
   * v4-25 (#293): the session is waiting at a dialog for the person at this terminal, as pi itself
   * reported it (`ui_prompt_start`/`ui_prompt_end`), or omp is executing its built-in ask tool. While set the session is not
   * idle, and an Order that cannot start is declined after `injectTimeoutMs` instead of waiting.
   */
  let dialog: WaitingFor | undefined;
  const runningTools = new Map<string, string>();
  let ompAskCallId: string | undefined;
  let dialogTimer: ReturnType<typeof setTimeout> | undefined;
  const pendingDialogDeclines = new Map<string, { reason: string; sending: boolean; held?: true; replay?: OrderHandle }>();
  let draining = false;
  /**
   * #410: with a daemon that grants starts, every Order injection and every Cafe wake asks first.
   * A grant is held from the message until the run that consumed it settles; the daemon re-learns
   * them after a reconnect. `run` is the run the grant's message started.
   */
  const grants = new Map<string, Pair & { execution?: true; run?: number }>();
  const stoppedGrants = new Set<string>();
  let runSeq = 0;
  let activeRun: number | undefined;
  /** #425: when the active run started, and whether a task stop ended it (its commands are reaped). */
  let runStartedAt = 0;
  let interruptedRun: { run: number; taskStop: boolean } | undefined;
  let interruptionWatch: ReturnType<typeof setTimeout> | undefined;
  const managedPi = () => !isOmp() && process.env.CAFE_HEADLESS === "1";
  let runShellGroups: ReturnType<typeof trackShellGroups> | undefined;
  pi.on("tool_call", (event) => {
    if (!managedPi() || process.platform === "win32" || event.toolName !== "bash" || typeof event.input.command !== "string") return;
    if (interruptedRun || activeRun === undefined) return { block: true, reason: "Cafe cannot start a command outside the current managed run" };
    try {
      runShellGroups ??= trackShellGroups();
      event.input.command = runShellGroups.wrap(event.input.command);
    } catch {
      return { block: true, reason: "Cafe could not record this managed shell's execution group" };
    }
  });

  function interruptRun(run: number, taskStop = false): void {
    if (interruptedRun) {
      if (interruptedRun.run === run && taskStop) interruptedRun.taskStop = true;
      return;
    }
    interruptedRun = { run, taskStop };
    interruptionWatch = setTimeout(() => {
      ctxRef?.ui.notify("Cafe has not confirmed that the interrupted run and its commands stopped; queued work will wait.", "warning");
    }, 10_000);
    interruptionWatch.unref?.();
    try { ctxRef?.abort(); } catch { /* keep the slot pending if the runtime cannot abort */ }
  }
  /** #410: wakes waiting for an idle session (managed sessions never steer a wake into a run). */
  type WakeMessage = Parameters<typeof pi.sendMessage>[0];
  /** A wake about several Orders rebuilds its message from the granted ones. */
  type Wake = { message: WakeMessage | ((granted: Pair[]) => WakeMessage); pairs: Pair[]; notice: string; parent?: Pair; again?: true };
  const wakes: Wake[] = [];
  /** Round 192: the wake whose run has not ended. A background member that is restarted in it is woken once more. */
  let waking: Wake | undefined;
  let activeReportParent: Pair | undefined;
  let lastInjectedParent: Pair | undefined;
  let reportRun: { parent: Pair; basis: string; final?: { ending: RunEnding; text?: RunText; message: unknown }; interrupted?: true } | undefined;
  let reporting = false;
  /** This process is ending: start nothing more, and leave the work of others alone. */
  let closing = false;
  const exiting = () => shuttingDown || closing;
  /** #410: the Order between its grant request and its injection (a cancel can arrive meanwhile). */
  let starting: { order: QueuedOrder; cancelled: boolean } | undefined;
  /** #410: the Cafe event that woke the current run, for provenance of asks made in it. */
  let wokenBy: { threadId: string; orderId: string } | undefined;
  const workingOn = () => current?.seen ? { threadId: current.handle.order.threadId, orderId: current.handle.order.orderId } : activeRun !== undefined ? wokenBy : undefined;
  async function askGrant(threadId: string, orderId: string, execution?: true): Promise<{ grantId: string; granted: boolean } | undefined> {
    const grantId = randomUUID();
    const pair = { threadId, orderId, ...(execution ? { execution } : {}) };
    try {
      const answer = await client!.orderStart({ grantId, ...pair });
      if (answer.granted) grants.set(grantId, pair);
      return { grantId, granted: answer.granted };
    } catch {
      // No answer: start nothing. The daemon may still have recorded it; release it.
      void client?.orderSettled([grantId]).catch(() => {});
      return undefined;
    }
  }
  function settleGrants(ids: string[], c = client): void {
    for (const id of ids) { grants.delete(id); stoppedGrants.delete(id); }
    if (ids.length) void c?.orderSettled(ids).catch(() => {});
  }
  /**
   * Every Cafe wake goes through here, under one rule (#410, #423): a managed session starts a model
   * turn only for an Order whose start the daemon granted, and only when idle. A wake that names no
   * Order (nothing to grant) is shown to the person, never given to the model.
   */
  function sendWake(message: Wake["message"], pair: Pair | Pair[] | undefined, notice: string, parent?: Pair): void {
    const pairs = pair === undefined ? [] : Array.isArray(pair) ? pair : [pair];
    if (!pairs.length) {
      if (ctxRef?.hasUI && notice) ctxRef.ui.notify(notice, "info");
      return;
    }
    wakes.push({ message, pairs, notice, parent });
    work.changed();
    void drain();
  }
  /**
   * #120/#197 rev.4: the parent binding of every linked child this session delegated. It lets the
   * session continue a multi-step job after the parent Order has closed: the child's `order.closed`
   * wake carries the exact parent IDs, `cafe_ask({delegate:true, parentThreadId, parentOrderId})`
   * dispatches the next step against the closed parent (the daemon authorizes it), and
   * `cafe_reply({finalResult:true})` reports through the idempotent explicit report path.
   *
   * #260: keyed by `childThreadId`, not a single variable — delegating alpha then bravo used to drop
   * alpha's binding, so alpha's close came back without parent IDs. One child is one piece of work, so
   * its next round takes the binding over (`childOrderId`). The map is bounded so a long session
   * cannot grow it without limit.
   */
  let delegations = new Map<string, { parentThreadId: string; parentOrderId: string; childThreadId: string; childOrderId?: string; wokeAt?: number; lastReply?: string; lastDecline?: string; replyShown?: boolean; closed?: boolean; /** Event IDs of its final answers. */ finals?: string[] }>();
  const DELEGATIONS_MAX = 32;
  /** The child waits for this Order now. The same Order keeps what is known about it. #260: the least recently handed out goes first. */
  function bindDelegation(childThreadId: string, childOrderId: string, parentThreadId: string, parentOrderId: string): void {
    if (delegations.get(childThreadId)?.childOrderId === childOrderId) return;
    delegations.delete(childThreadId);
    delegations.set(childThreadId, { parentThreadId, parentOrderId, childThreadId, childOrderId });
    while (delegations.size > DELEGATIONS_MAX) delegations.delete(delegations.keys().next().value!);
  }
  /** The binding of this child, if it waits (or waited) for exactly this Order. */
  const roundOf = (childThreadId: string, orderId: string) => {
    const del = delegations.get(childThreadId);
    return del?.childOrderId === orderId ? del : undefined;
  };
  /** The child Thread whose close most recently woke this session, for the report-staleness guard. */
  let lastDelegationWake: string | undefined;
  /** #552: work this session handed out and still waits for, or a wake about it that has not run yet. */
  const underWay = () => asked.size > 0 || [...delegations.values()].some((d) => !d.closed);
  /** Only an Order the model never saw is certainly not started; it may have begun one it then put off. */
  const notStarted = (x: { held?: true }): { started?: false } => (x.held ? {} : { started: false });
  /** The next Order to start: new ones first, one that was put off only when nothing is under way. */
  function takeNext(): QueuedOrder | undefined {
    const i = queue.findIndex((q) => !q.held || q.begun); // a recorded start is not taken back
    if (i >= 0) return queue.splice(i, 1)[0];
    if (wakes.length || underWay() || [...grants.values()].some((g) => g.run === undefined)) return undefined;
    return queue.shift();
  }
  /** Round 194: the start is recorded before the injection. `false`: the Order ended meanwhile; undefined: no answer, ask again. */
  async function begin(q: QueuedOrder): Promise<boolean | undefined> {
    // A prior start can survive a competing run. Only the daemon can say it still permits injection.
    const verdict = await q.handle.begin().catch(() => undefined);
    if (verdict) q.begun = true;
    return verdict;
  }
  /** What the front door does after a round of a child ended. */
  const nextRound = (d: { childThreadId: string; parentThreadId: string; parentOrderId: string }) =>
    `When the whole request is complete, report it with cafe_reply({ finalResult: true, text }). If this piece needs another round (a retry, a fix, someone else), continue it: cafe_ask({ delegate: true, threadId: "${d.childThreadId}", body }), with \`to\` to hand it to another member. For a different piece, call cafe_ask({ delegate: true, to, body, parentThreadId: "${d.parentThreadId}", parentOrderId: "${d.parentOrderId}" }).`;
  /** Look up a delegated child's binding (used by cafe_reply's report fallback and cafe_ask). */
  const delegationFor = (child: string) => delegations.get(child);
  /** v4-22: once a parent has been reported, its children's wakes no longer make finalResult ambiguous. */
  const settleWakes = (parentOrderId: string) => {
    for (const del of delegations.values()) if (del.parentOrderId === parentOrderId) del.wokeAt = undefined;
  };
  /** Open Orders this session asked: threadId → the Order (and its waiter in wait mode). */
  type Asked = {
    orderId: string;
    onEvent?: (env: ThreadEnvelope) => void;
    collected?: Map<string, string>;
    /** Interim replies and declines waiting for the coalescing window; one wake for the batch. */
    pending?: Array<{ text: string; kind: "final" | "interim" | "other"; eventId: string }>;
    /** Event type of the last buffered reply, used only for the message details. */
    lastEvent?: string;
    /**
     * #152: a batch of interim replies is progress, not a conclusion. It is still shown, but it must
     * not wake a model turn — an interim is the cheapest thing to batch and the most expensive to
     * wake for. A final reply or a decline in the batch clears this.
     */
    interimOnly?: boolean;
    timer?: ReturnType<typeof setTimeout>;
    /**
     * r56 (#289): a blocking ask returned at its limit and handed this Order back with "anything
     * further arrives as a cafe-reply". Its close must wake even without new text (a failed or timed
     * out Order has none), and a cancel must say no answer will come.
     */
    handedBack?: boolean;
    /** r56: a conclusion (final reply or decline) already reached this session for a handed-back Order. */
    concluded?: boolean;
    /** Round 97 (v13 D6): events of this Order already handled, so a resume after a reconnect replays none twice. */
    seenIds?: Set<string>;
  };
  const asked = new Map<string, Asked>();
  /**
   * v4-22: Orders this session asked that closed `done`, keyed by orderId (a follow-up in the same
   * Thread must not shadow an earlier Order). A front door that delegated reports later with
   * `order.reported`; the first report per Order wakes, later ones are shown only.
   */
  const awaitingReports = new Map<string, { threadId: string; closedAt: number; woke: boolean; seen: Set<string> }>();
  const AWAITING_REPORTS_MAX = 64;
  const AWAITING_REPORT_TTL_MS = 24 * 60 * 60 * 1000;
  /**
   * #304: the most recent Order this session answered, so a run that something else starts (a
   * background task finishing) is told where a late result goes. Told once; cleared when a newer
   * Order reaches the model.
   */
  let lastFinished: { threadId: string; orderId: string; from: string; at: number } | undefined;
  let latestStartedOrderId: string | undefined;
  let firstOmpContext = false;
  const LATE_RESULT_TTL_MS = 6 * 60 * 60 * 1000;
  const finishedOrder = (order: Order) => ({ threadId: order.threadId, orderId: order.orderId, from: order.from.address, at: Date.now() });
  const rememberFinished = (done: NonNullable<typeof lastFinished>) => {
    // A newer Order already reached the model while this reply was being sent: it is the latest.
    if (client && latestStartedOrderId === done.orderId) lastFinished = done;
  };
  /** #304: the note for a run that no cafe message started, or undefined. */
  function lateResultNote(event: unknown, ctx: ExtensionContext | undefined) {
    const done = lastFinished;
    if (!done || current || !client || Date.now() - done.at > LATE_RESULT_TTL_MS || cancelledSeen.has(done.orderId)) return undefined;
    const e = event as { messageType?: string; message?: { customType?: string } };
    // cafe's own wakes say what to do themselves; a prompt at a terminal is the person's own work.
    if (e.message?.customType?.startsWith("cafe-") || (isTui(ctx) && e.messageType !== "custom")) return undefined;
    lastFinished = undefined;
    return {
      customType: "cafe-late-result",
      content: `☕ No cafe Order started this run. The last cafe Order you finished: thread ${done.threadId}, order ${done.orderId} (from ${done.from}). If this run brings a result that Order was still waiting for, send it to whoever asked with cafe_reply({ reportThreadId: "${done.threadId}", reportOrderId: "${done.orderId}", text }). Otherwise ignore this note.`,
      display: true,
      details: { threadId: done.threadId, orderId: done.orderId },
    };
  }
  const pruneAwaitingReports = () => {
    const cutoff = Date.now() - AWAITING_REPORT_TTL_MS;
    for (const [orderId, entry] of awaitingReports) if (entry.closedAt < cutoff) awaitingReports.delete(orderId);
    while (awaitingReports.size > AWAITING_REPORTS_MAX) awaitingReports.delete(awaitingReports.keys().next().value!);
  };
  /** orderIds already queued or served, so a redelivery after a reconnect is not run twice. */
  const known = new Set<string>();
  /** Events that arrive before order/create returns (the daemon fans out during creation). */
  const early = new Map<string, ThreadEnvelope[]>();
  let registry: AgentRecord[] = [];
  const observationInterval = 60_000;
  const failedOrders = new Map<string, Pick<ChannelDigest["threads"][number], "threadId" | "summary">>();
  const observedOrders = new Set<string>();
  /** v4-25: members waiting at a dialog that the observer has not been woken for, by `agentId:since`. */
  const waitingMembers = new Map<string, NonNullable<ChannelDigest["waiting"]>[number]>();
  const observedWaits = new Set<string>();
  const waitingChannel = new Map<string, string>();
  let lastObservation = -Infinity;
  let observationTimer: ReturnType<typeof setTimeout> | undefined;

  function observeFailures(): void {
    if (!client?.record?.observer || (!failedOrders.size && !waitingMembers.size) || current || queue.some((q) => !q.held) || !isIdle()) return;
    clearTimeout(observationTimer);
    observationTimer = undefined;
    const wait = lastObservation + observationInterval - Date.now();
    if (wait > 0) {
      observationTimer = setTimeout(observeFailures, wait);
      return;
    }
    const failures = [...failedOrders.entries()];
    const waits = [...waitingMembers.entries()];
    const waitLine = (w: (typeof waits)[number][1]) => `- ${waitingText(w.address, w)}${w.threadId ? ` (Thread ${w.threadId})` : ""}`;
    // #410/#423: the Orders this observation is about — failed ones, and those a waiting member holds.
    // A managed session is woken only for granted ones, and lists only those (and waits with no Order).
    const pairs: Pair[] = [
      ...failures.map(([orderId, f]) => ({ threadId: f.threadId, orderId })),
      ...waits.flatMap(([, w]) => (w.threadId && w.orderId ? [{ threadId: w.threadId, orderId: w.orderId }] : [])),
    ];
    const observation = (granted: Pair[]): WakeMessage => {
      const keep = new Set(granted.map((p) => p.orderId));
      const shown = failures.filter(([orderId]) => keep.has(orderId));
      const waitLines = waits.filter(([, w]) => !w.orderId || keep.has(w.orderId)).map(([, w]) => waitLine(w));
      return {
        customType: "cafe-observation",
        content: [
          ...(shown.length ? [`Review these failed Cafe Orders. Summarize what needs attention. Open a Thread for more context before drawing conclusions.`,
            ...shown.map(([orderId, t]) => `- Order ${orderId} in Thread ${t.threadId}: ${t.summary.slice(0, 120)}`)] : []),
          // v4-25: a member stuck at a dialog only a person at its terminal can answer.
          ...(waitLines.length ? [`These members are waiting for a person to answer a dialog in their terminal; report it to the orchestrator (they take no new work until someone answers there).`, ...waitLines] : []),
        ].join("\n"),
        display: true,
        details: { orders: shown.map(([orderId]) => orderId), waiting: waits.map(([key]) => key), wake: true },
      };
    };
    sendWake(observation, pairs, pairs.length
      ? "☕ cafe: the failed Orders or waiting members to review belong to stopped tasks; nothing new was started"
      : `☕ cafe: waiting for a person at their terminal:\n${waits.map(([, w]) => waitLine(w)).join("\n")}`);
    // The interval spaces model wakes; a notice for the person alone does not use it up.
    if (pairs.length) lastObservation = Date.now();
    failedOrders.clear();
    waitingMembers.clear();
    waitingChannel.clear();
    for (const [id] of failures) observedOrders.add(id);
    for (const [key] of waits) observedWaits.add(key);
    while (observedOrders.size > 512) observedOrders.delete(observedOrders.values().next().value!);
    while (observedWaits.size > 512) observedWaits.delete(observedWaits.values().next().value!);
  }

  const addrOf = (id: string) => registry.find((r) => r.agentId === id)?.address ?? id;
  /** Refresh the Registry cache used to show Addresses instead of agent ids. */
  const refreshRegistry = async (c: CafeClient) => {
    try {
      registry = await c.agents();
    } catch {
      // best effort
    }
  };
  const isIdle = () => {
    // v4-25: a dialog opened while pi had no run (a slash command) still holds the session.
    if (dialog) return false;
    try {
      return ctxRef?.isIdle() ?? true;
    } catch {
      return true;
    }
  };
  const setUiStatus = (text: string | undefined) => {
    if (ctxRef?.hasUI) ctxRef.ui.setStatus(STATUS_KEY, text);
  };

  /** Coalesce interim replies and declines so one batch wakes at most one turn (#152). */
  const REPLY_COALESCE_MS = 250;

  /**
   * v4-21: each part is clipped on its own for the model (an interim-only batch becomes one-line
   * progress notes; the answer this session asked for keeps up to 4 000 chars; anything else 1 200),
   * and the whole text stays in `details.fullText` for the person's transcript.
   */
  function sendReply(threadId: string, orderId: string, parts: Array<{ text: string; kind: "final" | "interim" | "other" }>, triggerTurn: boolean, event: string): void {
    if (!parts.length) return;
    const interimOnly = parts.every((p) => p.kind === "interim");
    const pointer = resultPointer(threadId, orderId);
    const view = parts.map((p) => (interimOnly ? noteLine(p.text) : clipForContext(p.text, p.kind === "final" ? CONTEXT_BUDGET.answer : CONTEXT_BUDGET.other, pointer)));
    const full = parts.map((p) => p.text).join("\n\n");
    const content = clipForContext(view.join("\n\n"), CONTEXT_BUDGET.message, pointer);
    const tier: ContextTier = interimOnly ? "note" : parts.some((p) => p.kind === "final") ? "answer" : "other";
    // A delegated child's answer reached this session here; its close wake must not inject it again.
    const del = roundOf(threadId, orderId);
    if (del && parts.some((p) => p.kind === "final")) del.replyShown = true;
    const reply = { customType: "cafe-reply", content, display: true, details: { threadId, orderId, event, tier, ...(content !== full ? { fullText: full } : {}), ...(triggerTurn ? { wake: true } : {}) } };
    if (triggerTurn) sendWake(reply, { threadId, orderId }, `☕ cafe: a reply in Thread ${threadId} belongs to a stopped task; nothing new was started`);
    else pi.sendMessage(reply, { triggerTurn, deliverAs: "followUp" });
  }

  /**
   * v4-22: show a report on an Order this session asked; true when the event was handled. #332
   * (Round 170): a member's answer that arrives after the Order closed `done` (it had not answered
   * when the first answer closed the question) reaches the asker the same way.
   */
  function onReport(env: ThreadEnvelope): boolean {
    pruneAwaitingReports();
    const entry = awaitingReports.get(env.orderId);
    if (!entry || entry.threadId !== env.threadId) return false;
    if (entry.seen.has(env.eventId)) return true;
    entry.seen.add(env.eventId);
    const late = env.event.type !== "order.reported" ? orderReplyView(env.event) : undefined;
    const full = late
      ? `☕ A later answer from ${addrOf(late.agentId)} on your earlier request (Order ${env.orderId}, threadId ${env.threadId}); it arrived after the question closed:\n\n${late.text}`
      : describeThreadEvent(env, addrOf);
    if (!full) return true;
    const content = clipForContext(full, CONTEXT_BUDGET.answer, resultPointer(env.threadId, env.orderId));
    const report = { customType: "cafe-reply", content, display: true, details: { threadId: env.threadId, orderId: env.orderId, event: env.event.type, tier: "answer", ...(content !== full ? { fullText: full } : {}), ...(!entry.woke ? { wake: true } : {}) } };
    if (!entry.woke) sendWake(report, { threadId: env.threadId, orderId: env.orderId }, `☕ cafe: a result for Thread ${env.threadId} belongs to a stopped task; nothing new was started`);
    else pi.sendMessage(report, { triggerTurn: false, deliverAs: "followUp" });
    entry.woke = true;
    return true;
  }

  /** Children this session is asking a next round of, while the daemon has not answered. */
  const asking = new Set<string>();
  /** Keep an event for `track()`, which replays it once the Order it belongs to is known here. */
  function keepEarly(env: ThreadEnvelope): void {
    const buf = early.get(env.threadId) ?? [];
    buf.push(env);
    early.set(env.threadId, buf.slice(-50));
    if (early.size > 100) early.delete(early.keys().next().value!);
  }

  function onThreadEvent(env: ThreadEnvelope): void {
    // Whose round this is shows when the ask returns; a refused one is its tool error, not a wake too.
    if (asking.has(env.threadId) && asked.get(env.threadId)?.orderId !== env.orderId && !roundOf(env.threadId, env.orderId) && !awaitingReports.has(env.orderId)) {
      keepEarly(env);
      return;
    }
    // Another agent gave a child of this session its next round: this session still answers for the
    // piece, so it hears of that round's end too. A person's own round is theirs to read.
    if ((env.event.type === "order.created" || env.event.type === "order.replaced") && env.event.order.origin === "agent" && delegations.has(env.threadId)) {
      const { parentThreadId, parentOrderId } = env.event.order;
      if (parentThreadId && parentOrderId) bindDelegation(env.threadId, env.orderId, parentThreadId, parentOrderId);
    }
    // v4-22: a report runs first — before the delegation branch, the `asked` lookup (a follow-up may
    // hold the Thread's newer Order) and the `early` buffer (where it used to vanish).
    if ((env.event.type === "order.reported" || (orderReplyView(env.event)?.final && awaitingReports.has(env.orderId))) && onReport(env)) return;
    // v4-22: remember a `done` close of an Order this session asked, whichever path it is on (plain,
    // wait mode, collect, or a delegated child), so a later report can reach this session.
    if (env.event.type === "order.closed" && env.event.status === "done" &&
      (asked.get(env.threadId)?.orderId === env.orderId || roundOf(env.threadId, env.orderId)) && !awaitingReports.has(env.orderId)) {
      awaitingReports.set(env.orderId, { threadId: env.threadId, closedAt: Date.now(), woke: false,
        // Round 188: a reconnect replays the final answers; one this session already has is not a later one.
        seen: new Set([...(asked.get(env.threadId)?.seenIds ?? []), ...(roundOf(env.threadId, env.orderId)?.finals ?? [])]) });
      pruneAwaitingReports();
    }
    // #120/#197 rev.4: a delegated child's close wakes this session once, with the exact parent IDs,
    // so the front door can run the next step (or report) against the now-closed parent Order. Only
    // `order.closed` wakes — an accepted final can precede close and would double-fire.
    // #260: the same close also used to go through the regular `asked` path, waking twice — once with
    // no body. The wake now carries the child's latest reply text and suppresses that second wake.
    const del = roundOf(env.threadId, env.orderId);
    if (del) {
      // Remember the child's answer as it arrives, so the close wake can carry it.
      const reply = orderReplyView(env.event);
      // v4-21: only a conclusion is the child's answer; an interim is a progress note.
      if (reply?.text && reply.final) {
        del.lastReply = reply.text;
        if (!del.finals?.includes(env.eventId)) (del.finals ??= []).push(env.eventId);
      }
      if (env.event.type === "order.declined") del.lastDecline = `${env.event.reason}${declineStartedNote(env.event)}`;
      if (env.event.type === "order.closed") {
        // One wake per round; a replayed close changes nothing.
        if (del.closed) return;
        del.closed = true;
        // #286: a `delegate + wait` call is waiting on this close. Settle it here: the tool result
        // carries the answer and the parent IDs, so this close needs no wake of its own (#260).
        const waiter = asked.get(env.threadId);
        if (waiter?.onEvent && waiter.orderId === env.orderId) {
          lastDelegationWake = env.threadId;
          del.wokeAt = Date.now();
          waiter.onEvent(env);
          return;
        }
        // The record stays for the report fallback after the wake (bounded by DELEGATIONS_MAX).
        lastDelegationWake = env.threadId;
        del.wokeAt = Date.now();
        const pointer = resultPointer(env.threadId, env.orderId);
        const body = del.replyShown
          ? `☕ Its reply is above (threadId ${env.threadId}); the whole text: ${pointer}.`
          : del.lastReply
            ? `☕ Reply from the child (threadId ${env.threadId}):\n\n${clipForContext(del.lastReply, CONTEXT_BUDGET.answer, pointer)}`
            : del.lastDecline
              ? `☕ The child declined (threadId ${env.threadId}): ${clipForContext(del.lastDecline, CONTEXT_BUDGET.other)}`
              : describeThreadEvent(env, addrOf);
        const lines = [
          `☕ Delegated child ${env.threadId} finished (${env.event.status}).`,
          ...(body ? [body] : []),
          `Parent Thread ${del.parentThreadId} · parent Order ${del.parentOrderId}.`,
          cancelledSeen.has(del.parentOrderId) ? "The parent request was cancelled: hand out nothing more for it."
            : `${env.event.status === "failed" ? "The step did not finish, and nobody else sends it again: if it is still needed, look at what it already did and hand out the rest. " : ""}${nextRound(del)}`,
        ];
        const fullBody = !del.replyShown && del.lastReply ? `☕ Reply from the child (threadId ${env.threadId}):\n\n${del.lastReply}` : undefined;
        const content = lines.join("\n\n");
        const fullText = fullBody && fullBody !== body ? lines.map((l) => (l === body ? fullBody : l)).join("\n\n") : undefined;
        const parent = { threadId: del.parentThreadId, orderId: del.parentOrderId };
        sendWake({ customType: "cafe-reply", content, display: true, details: { threadId: env.threadId, orderId: env.orderId, event: "order.closed", tier: "answer", ...(fullText ? { fullText } : {}), wake: true, parent } }, { threadId: env.threadId, orderId: env.orderId }, `☕ cafe: Thread ${env.threadId} finished, but its task was stopped; nothing new was started`, parent);
        // #260: the regular path below must not wake a second time for this same close.
        const suppressed = asked.get(env.threadId);
        if (suppressed) {
          if (suppressed.timer) clearTimeout(suppressed.timer);
          suppressed.timer = undefined;
          suppressed.pending = [];
          suppressed.interimOnly = undefined;
          asked.delete(env.threadId);
        }
        return;
      }
    }
    const entry = asked.get(env.threadId);
    if (!entry) {
      keepEarly(env);
      return;
    }
    if (env.orderId !== entry.orderId) return;
    if (entry.seenIds?.has(env.eventId)) return;
    if (env.event.type !== "order.heartbeat") (entry.seenIds ??= new Set()).add(env.eventId);
    if (entry.onEvent) return entry.onEvent(env);
    const text = describeThreadEvent(env, addrOf);
    const closed = env.event.type === "order.closed";
    if (entry.collected) {
      if (!closed) {
        if (text && (env.event.type === "order.declined" || orderReplyView(env.event)?.final === true)) {
          entry.collected.set(env.eventId, text.slice(0, COLLECTED_RESULT_CHARS));
          if (entry.collected.size > 20) entry.collected.delete(entry.collected.keys().next().value!);
        }
        return;
      }
      const joined = [...entry.collected.values(), "", text, "See the Thread for the complete results."].join("\n\n");
      // v4-21: one wake for every collected answer, capped as a whole (items keep their own clip).
      const pointer = resultPointer(env.threadId, env.orderId);
      const content = clipForContext(joined, CONTEXT_BUDGET.collectedTotal, pointer);
      sendWake(
        { customType: "cafe-reply", content, display: true, details: { threadId: env.threadId, orderId: env.orderId, event: env.event.type, tier: "answer", ...(content !== joined ? { fullText: joined } : {}) } },
        { threadId: env.threadId, orderId: env.orderId }, `☕ cafe: answers in Thread ${env.threadId} belong to a stopped task; nothing new was started`,
      );
      asked.delete(env.threadId);
      return;
    }
    // A terminal event flushes (or cancels) the buffer; metadata-only events leave its timer untouched.
    if (env.event.type === "order.cancelled") {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
      // Review r56: a handed-back Order's answer still in the coalescing window was promised; show it.
      if (entry.handedBack && entry.pending?.length) sendReply(env.threadId, entry.orderId, entry.pending, false, entry.lastEvent ?? "order.replied");
      entry.pending = [];
      entry.interimOnly = undefined;
      asked.delete(env.threadId);
      // r56: a handed-back ask was promised more; say plainly that nothing more is coming.
      if (entry.handedBack && !entry.concluded) {
        sendWake(
          { customType: "cafe-reply", content: `☕ Order ${env.orderId} (threadId ${env.threadId}) was cancelled by ${env.event.by}; no answer will come.`, display: true, details: { threadId: env.threadId, orderId: env.orderId, event: "order.cancelled", tier: "other", wake: true } },
          { threadId: env.threadId, orderId: env.orderId }, `☕ cafe: Order ${env.orderId} was cancelled because its task was stopped`,
        );
      }
      return;
    }
    if (closed) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = undefined;
      const pending = entry.pending ?? [];
      entry.pending = [];
      entry.interimOnly = undefined;
      // r56: a handed-back Order that ends with no conclusion (failed, deadline) still wakes once.
      sendReply(env.threadId, env.orderId, [...pending, ...(text ? [{ text, kind: "other" as const }] : [])], pending.length > 0 || (entry.handedBack === true && !entry.concluded), env.event.type);
      asked.delete(env.threadId);
      return;
    }
    if (!text) return;
    // A text event replaces the timer with a fresh coalescing window, keeping any prior reply text.
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    const pending = entry.pending ?? [];
    const isFinal = orderReplyView(env.event)?.final === true;
    const conclusion = env.event.type === "order.declined" || isFinal;
    entry.pending = [...pending, { text, kind: isFinal ? "final" : conclusion ? "other" : "interim", eventId: env.eventId }];
    if (conclusion) entry.concluded = true;
    entry.lastEvent = env.event.type;
    // A batch stays "interim only" while every item in it is an interim; one conclusion clears it.
    entry.interimOnly = entry.interimOnly === false ? false : !conclusion;
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      const parts = entry.pending ?? [];
      const interimOnly = entry.interimOnly === true;
      entry.pending = [];
      entry.interimOnly = undefined;
      // r57: a delegated child's close wakes this session with the parent IDs (and says the reply is
      // above); waking for the reply too made two turns when the close came > 250 ms later.
      sendReply(env.threadId, entry.orderId, parts, !interimOnly && !roundOf(env.threadId, entry.orderId), entry.lastEvent ?? "order.replied");
    }, REPLY_COALESCE_MS);
  }

  /** v4-21: the latest Order this session asked per Thread, kept after it closes (for cafe_result). */
  const lastAskedOrder = new Map<string, string>();
  function track(threadId: string, entry: Asked): void {
    lastAskedOrder.set(threadId, entry.orderId);
    while (lastAskedOrder.size > 256) lastAskedOrder.delete(lastAskedOrder.keys().next().value!);
    asked.set(threadId, entry);
    work.changed();
    const buf = early.get(threadId);
    early.delete(threadId);
    for (const env of buf ?? []) onThreadEvent(env);
  }

  /** Subscribe again to an Order this session asked, or to a round of its child that another member started. Until that works its close cannot arrive, and Orders put off behind it wait (#552). */
  function catchUp(c: CafeClient, threadId: string, orderId: string, retryMs = 1_000): void {
    const awaited = () => asked.get(threadId)?.orderId === orderId || roundOf(threadId, orderId)?.closed === undefined && !!roundOf(threadId, orderId);
    void c.resumeOrderResults(threadId, orderId).then((events) => {
      for (const event of events) onThreadEvent(event);
      work.changed();
      void drain();
    }).catch((error: { code?: string }) => {
      if (shuttingDown || !awaited()) return;
      if (retryMs === 1_000) ctxRef?.ui.notify(`cafe: could not resume results for ${threadId}; use /cafe thread ${threadId} to check`, "warning");
      if (error.code === "not_found") {
        // Not this Agent's Order any more: nothing about it will ever arrive.
        if (asked.get(threadId)?.orderId === orderId) asked.delete(threadId);
        const del = roundOf(threadId, orderId);
        if (del) del.closed = true;
        void drain();
        return;
      }
      // A lost connection catches up on its own reconnect.
      setTimeout(() => { if (client === c && c.connected && !shuttingDown && awaited()) catchUp(c, threadId, orderId, Math.min(retryMs * 2, 60_000)); }, retryMs).unref?.();
    });
  }

  async function drain(): Promise<void> {
    const c = client;
    if (exiting() || draining || reporting || current || interruptedRun !== undefined || !c || reload.pending) return;
    if (!isIdle()) {
      // #257: never return silently while an Order waits. Say why it is waiting so a stuck session
      // is visible in the status line, not only in a watchdog decline minutes later.
      const waiting = queue.filter((q) => !q.held).length;
      if (waiting) {
        setUiStatus(`☕ cafe: ${waiting} Order(s) waiting (agent busy)`);
        // #293 (r76): an Order is held but the session cannot take it; never look idle meanwhile.
        void c.setStatus("busy").catch(() => {});
      }
      return;
    }
    const next = takeNext();
    if (!next) {
      if (wakes.length) return injectWake();
      setUiStatus(undefined);
      void c.setStatus("idle").catch(() => {});
      observeFailures();
      return;
    }
    draining = true;
    let again = false;
    try {
      // #410: ask before injecting; hold `draining` across the request and look again after it.
      const attempt = { order: next, cancelled: false };
      starting = attempt;
      let grant = await askGrant(next.handle.order.threadId, next.handle.order.orderId, managedPi() ? true : undefined);
      await readonly?.hide(); // omp can start this run without `before_agent_start`
      const proceeds = () => !!grant?.granted && !attempt.cancelled && !exiting() && client === c;
      if (proceeds() && isIdle()) {
        const begun = await begin(next);
        if (!begun) {
          settleGrants([grant!.grantId], c);
          grant = begun === undefined ? undefined : { ...grant!, granted: false };
        }
      }
      if (starting === attempt) starting = undefined;
      if (exiting() || client !== c) {
        if (grant?.granted) settleGrants([grant.grantId], c);
        return;
      }
      const { cancelled } = attempt;
      if (!cancelled && !grant) {
        // No answer (a brief disconnect): keep the Order queued, still heartbeating, and ask again.
        queue.unshift(next);
        setTimeout(() => void drain(), 2_000);
        return;
      }
      if (cancelled || !grant?.granted) {
        if (grant?.granted) settleGrants([grant.grantId]);
        // A refusal means the task was stopped (the daemon already cancelled the Order), or the Order ended.
        next.stopHeartbeat();
        again = true;
        return;
      }
      if (current || !next.begun || !isIdle()) {
        // A person's run came first. An Order that has begun by then keeps its start and goes first after it.
        settleGrants([grant.grantId]);
        queue.unshift(next);
        return;
      }
      const grantId = grant.grantId;
      current = { grantId, handle: next.handle, stopHeartbeat: next.stopHeartbeat, declined: false, seen: false, frozen: false, texts: [], interims: [], ownThreads: new Set(), foreign: false, startedAt: Date.now(), ...(next.held ? { held: true as const } : {}), ...(untold.length ? { told: untold } : {}) };
      armWatchdog(current, injectTimeoutMs());
      void c.setStatus("busy").catch(() => {});
      // v4-29: the note rides on the request itself, so it lands right before it on pi and omp alike.
      const prompt = `${next.held ? "You put this Order off until your other work was finished. It is its turn: do it now, and answer it as usual.\n\n" : ""}${orderPrompt(next.handle.order, c.record, next.handle.attachments)}`;
      pi.sendMessage(
        { customType: "cafe-order", content: untold.length ? `${cancelledNote(untold)}\n\n${prompt}` : prompt, display: true, details: { order: next.handle.order, ...(grantId ? { grantId } : {}) } },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } finally {
      draining = false;
      if (again) void drain();
    }
  }

  /**
   * #410: wake for one queued Cafe event, asking first for each Order it is about; a wake every one of
   * whose Orders belongs to a stopped task is only shown to the person, never added to the context.
   */
  async function injectWake(): Promise<void> {
    const wake = wakes[0];
    const c = client;
    if (!wake || !c) return;
    draining = true;
    let again = false;
    try {
      const answers = await Promise.all(wake.pairs.map((p) => askGrant(p.threadId, p.orderId)));
      const granted = answers.filter((a): a is { grantId: string; granted: true } => !!a?.granted);
      if (exiting() || client !== c) {
        settleGrants(granted.map((g) => g.grantId), c);
        return;
      }
      if (answers.some((a) => a === undefined) && !granted.length) {
        // The daemon did not answer: keep the wake and try again shortly (never wake unchecked).
        setTimeout(() => void drain(), 2_000);
        return;
      }
      if (!granted.length) {
        wakes.shift();
        work.changed();
        if (ctxRef?.hasUI && wake.notice) ctxRef.ui.notify(wake.notice, "info");
        again = true;
        return;
      }
      await readonly?.hide();
      if (current || !isIdle()) {
        settleGrants(granted.map((g) => g.grantId));
        return;
      }
      // A wake about several Orders carries only those still allowed to start work.
      const allowed = wake.pairs.filter((_, i) => answers[i]?.granted);
      let message = typeof wake.message === "function" ? wake.message(allowed) : wake.message;
      const parent = wake.parent;
      // The local map is only a cheap reason not to ask yet. The daemon decides whether all of the
      // exact Order's results are ready, and supplies the evidence actually put in this prompt.
      const basis = parent && !cancelledSeen.has(parent.orderId) && ![...delegations.values()].some((d) => d.parentOrderId === parent.orderId && !d.closed)
        ? await c.reportBasis(parent).catch(() => null) : null;
      if (exiting() || client !== c || current || !isIdle() || granted.some((g) => stoppedGrants.has(g.grantId))) {
        settleGrants(granted.map((g) => g.grantId), c);
        again = true;
        return;
      }
      const cutOff = untold.filter((o) => o.interrupted);
      if (cutOff.length && typeof message.content === "string") {
        message = { ...message, content: `${cancelledNote(cutOff)}\n\n${message.content}` };
        untold = untold.filter((o) => !o.interrupted);
      }
      wakes.shift();
      waking = { ...wake, message };
      wokenBy = allowed[0];
      lastInjectedParent = parent;
      message = { ...message, details: { ...message.details as object | undefined, wake: true, grantIds: granted.map((g) => g.grantId) } };
      if (basis && typeof message.content === "string") {
        const evidence = basis.children.map((child) => `- ${child.status}: ${child.text || "no answer"} (${resultPointer(child.threadId, child.orderId)})`).join("\n");
        message = {
          ...message,
          content: `${message.content}\n\nThe original request and all recorded pieces now available for delivery:\n${basis.request}\n${evidence}\nIf no further work is needed, end with the complete answer, including any failed pieces. Cafe will submit your final answer to this original Order. If you hand out another piece, Cafe waits for the new work.`,
          details: { ...message.details as object | undefined, reportBasis: basis.token },
        };
      }
      work.changed();
      // #552: a model that remembers what it put off would start it here, and then once more when its turn comes.
      const later = queue.some((q) => q.held) ? "\n\nThe requests you put in your queue are not part of this: Cafe gives them to you again after this turn. Do not start them now." : "";
      pi.sendMessage(later && typeof message.content === "string" ? { ...message, content: message.content + later } : message, { triggerTurn: true, deliverAs: "followUp" });
      again = wakes.length > 0;
    } finally {
      draining = false;
      if (again && isIdle() && !current) void drain();
    }
  }

  /** r53: Orders injected but withdrawn before the runtime reached them, newest last (bounded). */
  const withdrawn = new Map<string, string>();
  /** v4-29: Orders cancelled after pi started them (by orderId), and those the model was not told of yet. */
  const cancelledSeen = new Map<string, CancelledOrder>();
  let untold: CancelledOrder[] = [];
  const cutOffOrder = ({ orderId, threadId, from }: Order): CancelledOrder => ({ orderId, threadId, from: from.address, by: "cafe", frozen: false, interrupted: true });
  const cancelledFor = (orderId?: string, threadId?: string): CancelledOrder | undefined => {
    if (orderId) return cancelledSeen.get(orderId);
    if (!threadId) return undefined;
    // By Thread only when that Thread's newest known Order is the cancelled one (a follow-up reuses it).
    const hits = [...cancelledSeen.values()].filter((c) => c.threadId === threadId);
    const last = hits.at(-1);
    return last && !(current && current.handle.order.threadId === threadId && current.handle.order.orderId !== last.orderId) ? last : undefined;
  };
  function withdraw(w: Working, reason: string): void {
    if (w.seen) return;
    // #410: a withdrawn message is rewritten before the model sees it; its grant has nothing to hold.
    if (w.grantId) settleGrants([w.grantId]);
    withdrawn.set(w.handle.order.orderId, reason);
    while (withdrawn.size > 256) withdrawn.delete(withdrawn.keys().next().value!);
    work.changed();
  }

  /** Drop `w` as the current Order without replying (timeout, cancel, shutdown). */
  function release(w: Working): void {
    if (current === w) current = undefined;
    w.stopHeartbeat();
    clearTimeout(w.watchdog);
  }

  /**
   * Stuck-order watchdog. The Order was injected; if the runtime never processes it, the Order must
   * not sit `working` forever while its own heartbeat keeps it alive (#257).
   *
   * The old rule only declined once `isIdle()` became true, so a session that reported busy forever
   * kept the Order alive indefinitely. A genuinely busy session (a human's run queued ahead of our
   * message) is tolerated up to a hard ceiling; past it, or as soon as the session is idle, the
   * Order is declined as `unavailable` so the outcome is visible and recoverable.
   */
  function armWatchdog(w: Working, ms: number): void {
    const startedAt = Date.now();
    const hardMs = ms * 4;
    const check = () => {
      if (current !== w || w.seen) return;
      const waited = Date.now() - startedAt;
      if (waited >= ms) {
        const idle = isIdle();
        if (idle || waited >= hardMs) {
          release(w); // also stops the heartbeat, so the daemon is not holding a lease we abandoned
          const reason = idle
            ? `not picked up by the agent within ${Math.round(ms / 1000)}s`
            : `the session stayed busy without processing this Order for ${Math.round(hardMs / 1000)}s`;
          withdraw(w, reason);
          // v4-30: pi never processed it (`!w.seen`), so the member did not start.
          void persist(() => w.handle.decline(reason, { unavailable: true, ...notStarted(w) }), 3).catch(() => {});
          void drain();
          return;
        }
      }
      w.watchdog = setTimeout(check, waited >= ms ? Math.max(250, ms / 4) : ms - waited);
    };
    w.watchdog = setTimeout(check, ms);
  }

  /**
   * v4-25: while a dialog waits for the person at this terminal, an Order that has not started is
   * declined as unavailable once it has waited `injectTimeoutMs` (counted from the later of its
   * arrival and the dialog's start), so the asker hears back in minutes, not at a deadline. The
   * Order whose own run opened the dialog has started; only its hard deadline bounds it.
   */
  function cancelledManualDialog(open: WaitingFor): boolean {
    return !!open.orderId && open.kind !== "ask" && cancelledSeen.get(open.orderId)?.threadId === open.threadId;
  }

  async function sendDialogDecline(handle: OrderHandle): Promise<void> {
    const id = handle.order.orderId;
    const pending = pendingDialogDeclines.get(id);
    if (!pending) return;
    if (pending.sending) { pending.replay = handle; return; }
    pending.sending = true;
    try {
      await persist(() => pendingDialogDeclines.get(id) === pending
        ? handle.decline(pending.reason, { unavailable: true, ...notStarted(pending) })
        : Promise.resolve(), 3);
      if (pendingDialogDeclines.get(id) === pending) pendingDialogDeclines.delete(id);
    } catch {
      // The durable delivery can replay after reconnect. Keep the rejection even if the dialog closed.
    } finally {
      pending.sending = false;
      const replay = pending.replay;
      if (replay && pendingDialogDeclines.get(id) === pending) {
        pending.replay = undefined;
        void sendDialogDecline(replay);
      }
    }
  }

  function declineBehindDialog(handle: OrderHandle, open: WaitingFor, held?: true): string {
    const reason = waitingText(client?.record?.name ?? "this member", open).replace(/ \(since [^)]*\)$/, "");
    pendingDialogDeclines.set(handle.order.orderId, { reason, sending: false, held });
    void sendDialogDecline(handle);
    return reason;
  }

  function checkDialog(): void {
    clearTimeout(dialogTimer);
    dialogTimer = undefined;
    const open = dialog;
    if (!open) return;
    const ms = injectTimeoutMs();
    const now = Date.now();
    const declineNow = cancelledManualDialog(open);
    let next = Infinity;
    // An Order that was put off does not wait for this dialog.
    for (const q of queue.filter((q) => !q.held)) {
      const due = Math.max(q.arrivedAt, open.since) + ms;
      if (!declineNow && due > now) { next = Math.min(next, due); continue; }
      queue.splice(queue.indexOf(q), 1);
      q.stopHeartbeat();
      declineBehindDialog(q.handle, open);
    }
    const w = current;
    if (w && !w.seen) {
      const due = Math.max(w.startedAt ?? open.since, open.since) + ms;
      if (!declineNow && due > now) next = Math.min(next, due);
      else {
        release(w);
        withdraw(w, declineBehindDialog(w.handle, open, w.held));
      }
    }
    if (next < Infinity) dialogTimer = setTimeout(checkDialog, Math.max(50, next - now));
  }

  /** v4-29: an Order the model started (or promised to do later, #552) and then lost; `tell` it on its next prompt. */
  function rememberCancelled(handle: OrderHandle, by: string, frozen: boolean, tell: boolean): void {
    const c: CancelledOrder = { orderId: handle.order.orderId, threadId: handle.order.threadId, from: handle.order.from.address, by, frozen };
    cancelledSeen.set(c.orderId, c);
    while (cancelledSeen.size > 256) cancelledSeen.delete(cancelledSeen.keys().next().value!);
    if (tell) untold = [...untold, c].slice(-8);
    work.changed();
  }

  const sameOrder = (order: Pair, pair: Pair): boolean => order.threadId === pair.threadId && order.orderId === pair.orderId;

  function dropWaiting(pair: Pair, keepNotice = false): QueuedOrder | undefined {
    const i = queue.findIndex(({ handle: { order } }) => (!keepNotice || order.kind !== "notice") && sameOrder(order, pair));
    if (i < 0) return;
    const [entry] = queue.splice(i, 1);
    entry!.stopHeartbeat();
    return entry;
  }

  function onExecutionExpired(pair: Pair): void {
    if (!managedPi() || exiting()) return;
    if (starting && sameOrder(starting.order.handle.order, pair)) starting.cancelled = true;
    dropWaiting(pair);
    const w = current;
    if (!w || !sameOrder(w.handle.order, pair)) { void drain(); return; }
    if (w.declined) return;
    w.declined = true;
    w.stopHeartbeat();
    if (!w.seen) {
      release(w);
      withdraw(w, "its execution deadline expired");
      void drain();
    } else if (!w.frozen && activeRun !== undefined && w.grantId && grants.get(w.grantId)?.run === activeRun) {
      interruptRun(activeRun);
    }
  }

  function onCancelled(x: { orderId: string; threadId: string; by: string }): void {
    pendingDialogDeclines.delete(x.orderId);
    if (starting && sameOrder(starting.order.handle.order, x)) {
      starting.cancelled = true;
      if (starting.order.held) rememberCancelled(starting.order.handle, x.by, false, true);
    }
    const q = dropWaiting(x);
    if (q) {
      if (q.held) rememberCancelled(q.handle, x.by, false, true);
      void drain();
      return;
    }
    const w = current;
    if (!w || w.handle.order.orderId !== x.orderId || w.handle.order.threadId !== x.threadId) return;
    w.declined = true; // never reply
    release(w);
    withdraw(w, `cancelled by ${x.by}`);
    // v4-29: pi already started it; the model must learn it owes nothing (unless its final is in flight).
    // Review r55: always remember it (a final racing the cancel can be rejected, and the model must not
    // then re-post it as a report); tell the model only when no final was in flight.
    if (w.seen) rememberCancelled(w.handle, x.by, w.frozen, !w.finalSubmission);
    // r53 (#293): cafe cannot close a dialog another extension opened; tell the person at this
    // terminal that the task behind it is gone and that this session takes nothing new until then.
    const open = dialog && cancelledManualDialog(dialog) ? dialog : undefined;
    if (open) checkDialog();
    if (ctxRef?.hasUI) ctxRef.ui.notify(
      open
        ? `☕ cafe Order from ${w.handle.order.from.address} ${endedBy(x)}. The dialog it opened${open.title ? ` ("${open.title}")` : ""} is still waiting: answer it or press Esc; no new cafe task starts until it closes.`
        : `☕ cafe Order from ${w.handle.order.from.address} ${endedBy(x)}`,
      "warning",
    );
    // Abort only the run that is working on this Order; a not-yet-processed message
    // may still sit behind a human's run, which must not be interrupted.
    if (w.seen && !w.settlement && !isIdle()) {
      try {
        ctxRef?.abort();
      } catch {
        // stale ctx
      }
    } else void drain();
  }

  function finish(w: Working, end: RunEnd, ctx = ctxRef, runCleanup?: Promise<void>): Promise<void> {
    // Claim synchronously so shutdown, a later host event, and a tool cannot start a second finish.
    const c = client;
    return w.settlement ??= Promise.resolve().then(async () => {
      if (runCleanup) await runCleanup;
      if (c && c === client) await settleOrder(w, end, ctx, c);
    }).finally(() => {
      if (current === w) release(w);
    });
  }

  async function settleOrder(w: Working, end: RunEnd, ctx: ExtensionContext | undefined, c: CafeClient): Promise<void> {
    const canWrite = () => c === client && !w.declined;
    const explicit = w.finalSubmission ?? w.declineSubmission?.then(() => true, (error) => !finalReplyWasRejected(error));
    if (!canWrite() || await explicit) return;
    if (!canWrite()) return;
    if (w.putOff) {
      // #552: not an answer; the Order goes on waiting. A closing session hands it back if nobody can come back for it.
      if (exiting()) { if (!w.handle.markDispatched) await w.handle.decline("agent session shutting down", { unavailable: true }).catch(() => {}); }
      else queue.push({ handle: w.handle, stopHeartbeat: keepAlive(w.handle, heartbeatMs()), arrivedAt: Date.now(), held: true });
      return;
    }
    const writeReply = async (text: string, final: boolean): Promise<boolean> => {
      let stored = false;
      await persist(async () => {
        if (!canWrite()) return;
        if (!c.connected) throw new Error("cafe is disconnected");
        try {
          await w.handle.reply(text, final);
          stored = true;
        } catch (error) {
          // not_registered is the daemon's pre-write check. A lost or unknown receipt is not retryable.
          if ((error as { code?: string } | undefined)?.code === "not_registered") throw error;
        }
      }, exiting() ? 1 : final ? 30 : 3).catch(() => {});
      return stored;
    };

    const ending = w.ending?.foreign || (w.foreign && !w.frozen) ? undefined : w.ending;
    const aborted = (end.host === "pi" && end.aborted) || ending?.stopReason === "aborted";
    const failure = end.host !== "shutdown" && !aborted && !w.frozen && ending?.stopReason === "error" ? ending : undefined;
    const confirmed = ending && (end.host === "pi" || (end.host === "omp" && (w.frozen
      ? end.messages.some((message) => sameAssistant(ending.message, message))
      : sameAssistant(ending.message, end.messages.findLast(isAssistant)))));
    if (!aborted && confirmed && ending?.stopReason === "stop" && ending.text && !ending.text.withTool && !w.ownedToolCalls?.size) {
      const text = composeRunReply(w.texts, w.interims)!;
      const done = finishedOrder(w.handle.order);
      if (await writeReply(text, true) && canWrite()) rememberFinished(done);
      return;
    }

    const progress = composeRunProgress(w.texts, w.interims);
    const interimStored = progress ? await writeReply(progress, false) : false;
    let reason: string;
    if (end.host === "shutdown") {
      reason = "agent session shutting down before a final answer was produced";
    } else if (aborted) {
      reason = isTui(ctx) && !progress
        ? "stopped at the terminal before an answer was produced"
        : w.dialogLimit
        ? `dialog_limit (cafe stopped the run: it opened ${w.dialogLimit} dialogs that nobody can answer in a headless session)`
        : "the run was interrupted before a final answer was produced; see the member's log";
    } else if (failure) {
      reason = modelFailureReason({ errorMessage: failure.errorMessage, ...(progress ? { partial: { chars: progress.length, interimStored } } : {}) });
    } else if (w.frozen) {
      reason = "human took over the run before an answer was produced";
    } else {
      reason = progress || ending?.text ? "the run ended without a verified final answer" : "no answer produced";
    }
    if (progress && !failure) reason += interimStored ? " (partial answer posted as interim progress)" : " (interim progress could not be confirmed)";
    const started = !w.seen ? notStarted(w).started : end.host === "shutdown" || w.sawToolWork || w.interims.length || progress ? true : undefined;
    await persist(async () => {
      if (canWrite()) await w.handle.decline(reason, { unavailable: true, started });
    }, exiting() ? 1 : 30).catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /** Go on where the code before a self-reload, or the process before this one, stopped: the reconnect re-subscribes to what is still awaited. */
  function takeOver(h: Handover): void {
    for (const e of h.asked) asked.set(e.threadId, { orderId: e.orderId, handedBack: e.handedBack, concluded: e.concluded, seenIds: new Set(e.seenIds), ...(e.collected ? { collected: new Map(e.collected) } : {}) });
    for (const e of h.reports) awaitingReports.set(e.orderId, { threadId: e.threadId, closedAt: e.closedAt, woke: e.woke, seen: new Set(e.seen) });
    // A binding from before Round 197 names no Order: the one asked last in that child is it.
    const lastAsked = new Map([...h.lastAsked, ...h.asked.map((e): [string, string] => [e.threadId, e.orderId])]);
    for (const e of h.delegations) delegations.set(e.childThreadId, { ...e, childOrderId: e.childOrderId ?? lastAsked.get(e.childThreadId) });
    for (const [threadId, orderId] of h.lastAsked) lastAskedOrder.set(threadId, orderId);
    lastFinished = h.lastFinished;
    lastDelegationWake = h.lastDelegationWake;
    for (const [orderId, f] of h.observed.failed) failedOrders.set(orderId, f);
    for (const [key, w, channel] of h.observed.waiting) { waitingMembers.set(key, w); waitingChannel.set(key, channel); }
    for (const id of h.observed.seenOrders) observedOrders.add(id);
    for (const key of h.observed.seenWaits) observedWaits.add(key);
    for (const { message, pairs, notice, parent, run } of h.wakes) {
      wakes.push(run === "begun" ? { message: { ...message, content: CUT_OFF_WAKE + message.content }, pairs, notice, parent, again: true } : { message, pairs, notice, parent, ...(run ? { again: true as const } : {}) });
    }
    for (const [orderId, why] of h.over?.withdrawn ?? []) withdrawn.set(orderId, why);
    for (const c of h.over?.cancelled ?? []) cancelledSeen.set(c.orderId, c);
    const before = h.over?.untold ?? [];
    untold = [...before, ...untold.filter((c) => !before.some((b) => b.orderId === c.orderId))].slice(-8);
  }

  /** The session's place in its conversations, for a reload or (Round 192) for the next process. */
  function handover(): Handover {
    const plain = ({ message, pairs, notice, parent }: Wake) => ({ message: (typeof message === "function" ? message(pairs) : message) as Handover["wakes"][number]["message"], pairs, notice, parent });
    return {
      v: 1,
      resume: client?.resumeAs(),
      asked: [...asked].map(([threadId, e]) => {
        // Not shown to the model yet: an answer in its coalescing window, or anything a blocked call collected.
        const unseen = new Set(e.pending?.map((p) => p.eventId));
        const waits = !!e.onEvent;
        return { threadId, orderId: e.orderId, handedBack: waits || e.handedBack, concluded: unseen.size ? undefined : e.concluded,
          seenIds: waits ? [] : [...(e.seenIds ?? [])].filter((id) => !unseen.has(id)), collected: e.collected && [...e.collected] };
      }),
      reports: [...awaitingReports].map(([orderId, e]) => ({ orderId, threadId: e.threadId, closedAt: e.closedAt, woke: e.woke, seen: [...e.seen] })),
      delegations: [...delegations.values()],
      lastAsked: [...lastAskedOrder],
      lastFinished,
      lastDelegationWake,
      queue: queue.flatMap(({ handle, arrivedAt, held }) => handle.markDispatched ? [] : [{ order: handle.order, attachments: handle.attachments, arrivedAt, held }]),
      observed: {
        failed: [...failedOrders].map(([orderId, { threadId, summary }]) => [orderId, { threadId, summary }]),
        waiting: [...waitingMembers].map(([key, w]) => [key, w, waitingChannel.get(key) ?? ""]),
        seenOrders: [...observedOrders],
        seenWaits: [...observedWaits],
      },
      // Once: a wake that ends the process each time must not go on for ever. At a terminal a person decides.
      wakes: [...(waking && !waking.again && isBackground() ? [{ ...plain(waking), run: "begun" as const }] : []), ...wakes.map((w) => ({ ...plain(w), ...(w.again ? { run: "again" as const } : {}) }))],
      over: {
        withdrawn: [...withdrawn],
        cancelled: [...cancelledSeen.values()],
        // The Order being worked on now ends with this process.
        untold: [...untold, ...(isBackground() && current?.seen && !current.putOff ? [cutOffOrder(current.handle.order)] : [])],
      },
    };
  }

  const work = workFile(() => client?.record ? handover() : undefined, (m) => { if (ctxRef?.hasUI) ctxRef.ui.notify(`cafe: could not save what this session is waiting for; a restart would lose it: ${m}`, "warning"); });
  /** Before anything is given up for the exit: what this process knows now is what the next one goes on with. */
  function close(): void {
    if (closing) return;
    closing = true;
    work.close();
  }
  let unlisten: (() => void) | undefined;

  const reload = selfReload(pi, {
    // The daemon starts a supervised worker again itself.
    supported: !isOmp() && process.env.CAFE_HEADLESS !== "1",
    ready: () => !current && !starting && !draining && !reporting && !interruptedRun && isIdle() && !typing(ctxRef) && ![...asked.values()].some((e) => e.timer),
    notice: () => setUiStatus("☕ cafe: a newer version is on this machine; loading it when this session is idle"),
    handover,
  });

  pi.on("session_start", async (event, ctx) => {
    ctxRef = ctx;
    startupError = undefined;
    startupNext = undefined;
    if (client || startup) return;
    shuttingDown = false;
    closing = false;
    const attempt: Startup = { controller: new AbortController() };
    startup = attempt;
    let reloaded = false;
    anonymousCustomer = false;
    try {
      const { file, identity, roster } = loadAgentIdentity(ctx.cwd);
      if (roster && identity.role === "barista") {
        // #341: `omp --resume` loses the launch env (`CAFE_TEAM_MEMBER`/`CAFE_TEAM_DIR`). Registering
        // the roster's document name made a Barista that belongs to no team slot while every health
        // check stayed green. Refuse, and say exactly how to choose a member.
        const members = roster.members.join(", ");
        startupError = `this .cafe declares team ${roster.team}, but this session has no member identity, so it did not register as a Barista`;
        startupNext = `Next: run /cafe-team <name> (members: ${members}) to get a launch command with CAFE_TEAM_MEMBER and CAFE_TEAM_DIR.`;
        setUiStatus(`☕ cafe: not registered — team ${roster.team} needs a member (run /cafe-team)`);
        try { ctx.ui.notify(`cafe: ${startupError}. ${startupNext}`, "warning"); } catch { /* headless */ }
        return;
      }
      role = identity.role;
      anonymousCustomer = file === undefined;
      const addr = daemonAddr();
      // After a self-reload the update can still be restarting the daemon: the client redials.
      reloaded = reloads.count() > 0;
      const store = managedAgentResumeStore() ?? teamResumeStore(identity, ctx.cwd);
      const left = event.reason === "reload" ? takeHandover() : undefined;
      const resumed = left?.resume;
      if (left) takeOver(left);
      if (isBackground()) {
        unlisten ??= onTerminate(close);
        await useDefaultModel(pi, ctx);
      }
      const ready = reloaded || await ensureDaemon(addr, undefined, attempt.controller.signal);
      if (startup !== attempt) return;
      if (!ready) {
        startupError = "daemon unreachable";
        setUiStatus("☕ cafe: daemon unreachable");
        return;
      }
      // A reconnect that keeps failing must be visible: the status line used to keep the old address.
      const c = new CafeClient({ daemon: addr, token: process.env.CAFE_TOKEN, reconnect: true, resumeStore: store ?? (resumed && { load: () => resumed, save: () => {} }), log: (m) => { if (!reload.pending) setUiStatus(`☕ cafe: ${m}`); }, outdated: reload.outdated });
      reload.watch(c);
      attempt.client = c;
      const adopted = new Set<OrderHandle>();
      let registered = false;
      for (const { order, attachments, arrivedAt, held } of left?.queue ?? []) {
        const handle = c.adoptOrder(order, attachments);
        known.add(order.orderId);
        adopted.add(handle);
        queue.push({ handle, stopHeartbeat: keepAlive(handle, heartbeatMs()), arrivedAt, held });
      }
      c.onInterrupted((order) => { if (!untold.some((o) => o.orderId === order.orderId)) untold = [...untold, cutOffOrder(order)].slice(-8); });
      c.onOrder((h) => {
        if (exiting()) return;
        if (pendingDialogDeclines.has(h.order.orderId)) {
          void sendDialogDecline(h);
          return;
        }
        if (known.has(h.order.orderId)) return;
        known.add(h.order.orderId);
        if (dialog && cancelledManualDialog(dialog)) {
          declineBehindDialog(h, dialog, h.held);
          return;
        }
        // Ack on receipt (delivery confirmation) and heartbeat while queued, so an Order
        // waiting behind long work is not failed by the daemon's ack/heartbeat timers.
        void persist(() => h.ack(), 3).catch(() => {});
        queue.push({ handle: h, stopHeartbeat: keepAlive(h, heartbeatMs()), arrivedAt: Date.now(), held: h.held });
        if (dialog) checkDialog();
        void drain();
      });
      // #410: the daemon re-learns our unsettled grants after every (re)registration, and tells us
      // when their task was stopped: end the run holding one, start nothing more of it.
      c.manageTaskGrants(() => [...grants].map(([grantId, { run: _run, ...grant }]) => ({ grantId, ...grant })));
      c.onExecutionExpired(onExecutionExpired);
      c.onTaskStopped(({ grantIds }) => {
        let abortRun = false;
        for (const id of grantIds) {
          stoppedGrants.add(id);
          const g = grants.get(id);
          if (g && g.run !== undefined && g.run === activeRun) abortRun = true;
        }
        if (abortRun && activeRun !== undefined) interruptRun(activeRun, true);
      });
      c.onThreadEvent((env) => {
        if (closing) return; // the next process hears it again
        if (env.event.type === "order.closed") pendingDialogDeclines.delete(env.orderId);
        onThreadEvent(env);
        work.changed();
        if (env.event.type !== "order.closed") return;
        // Cancellation has its own notification (a held Order needs the cancellation note).
        if (env.event.status !== "cancelled") {
          const keepNotice = env.event.status === "done";
          dropWaiting(env, keepNotice);
          if (starting && sameOrder(starting.order.handle.order, env) && (!keepNotice || starting.order.handle.order.kind !== "notice")) starting.cancelled = true;
          // The hold was accepted, but this still-running turn has not put the entry back yet.
          if (current?.putOff && sameOrder(current.handle.order, env)) current.declined = true;
        }
        void drain(); // the last work under way may just have ended
      });
      c.onDigest((d: ChannelDigest) => {
        // An observation can be displayed without queuing an extra model turn.
        // v4-26 rev.3: each line names its Thread, so an observer can cite it and read it in full.
        const lines = d.threads.map((t) => digestThreadLine(t,
          `cafe_result({ threadId: ${JSON.stringify(t.threadId)}${t.orderId ? `, orderId: ${JSON.stringify(t.orderId)}` : ""} })`,
          t.lastReplier ? addrOf(t.lastReplier) : undefined,
        ));
        lines.push(...(d.headlessDialogCancellations ?? []).map((w) => `- ${headlessDialogCancellationText(`${w.team}/${w.member}`, w.count)}`));
        pi.sendMessage(
          {
            customType: "cafe-digest",
            content: `☕ cafe channel #${d.channel} digest${d.partial ? " (partial: root offline)" : ""}: ${d.threads.length} changed Thread(s)${d.omitted ? `, ${d.omitted} more follow in the next digest` : ""}\n${lines.join("\n")}${(d.waiting ?? []).map((w) => `\n- waiting for input: ${waitingText(w.address, w)}`).join("")}\nThis is an observation, not an Order. To act, call cafe_ask with a fresh question.`,
            display: true,
            details: { digest: d },
          },
          // OMP defaults to steering when streaming, even with triggerTurn: false. Queue the
          // digest for the next actual turn so normal activity cannot extend an observer Order.
          isOmp() ? { triggerTurn: false, deliverAs: "nextTurn" } : { triggerTurn: false },
        );
        // A notice-only digest has no actionable input, even if the wake queue has older entries.
        if (d.headlessDialogCancellations?.length && !d.threads.length && !d.omittedFailures?.length && !d.waiting) return;
        // The queue stays capped at 64; add overflow first so visible failures are retained.
        for (const entry of [...(d.omittedFailures ?? []).slice().reverse(), ...d.threads]) {
          const { orderId } = entry;
          if (entry.status !== "failed" || entry.closedAt === undefined || !orderId || observedOrders.has(orderId)) continue;
          failedOrders.set(orderId, entry);
        }
        while (failedOrders.size > 64) failedOrders.delete(failedOrders.keys().next().value!);
        // v4-25: one wake per dialog (agentId + since), however many digests still list it.
        // A digest that carries the list is the current truth for its channel: a dialog answered
        // before the observer was woken must not wake it.
        if (d.waiting) {
          const current = new Set(d.waiting.map((w) => `${w.agentId}:${w.since}`));
          for (const key of [...waitingMembers.keys()]) if (waitingChannel.get(key) === d.channel && !current.has(key)) { waitingMembers.delete(key); waitingChannel.delete(key); }
        }
        for (const w of d.waiting ?? []) {
          const key = `${w.agentId}:${w.since}`;
          if (!observedWaits.has(key)) { waitingMembers.set(key, w); waitingChannel.set(key, d.channel); }
        }
        while (waitingMembers.size > 64) waitingMembers.delete(waitingMembers.keys().next().value!);
        work.changed();
        observeFailures();
      });
      c.onTeamContext((tc) => {
        // The playbook is a one-time orientation, not a task: display it without starting a turn.
        pi.sendMessage(
          { customType: "cafe-team", content: `☕ cafe team ${tc.team} (#${tc.channel})\n\n${tc.playbook}`, display: true, details: { team: tc.team } },
          { triggerTurn: false },
        );
      });
      c.onRoster((r) => {
        // #115: one renderer with serve/bridge, so a front-door handover names the new front door.
        const text = describeRosterChange(r);
        pi.sendMessage({ customType: "cafe-team", content: text, display: true, details: { roster: r } }, { triggerTurn: false });
      });
      c.onCancel(onCancelled);
      c.onConnect((rec) => {
        if (anonymousCustomer) setUiStatus("☕ cafe: customer (no .cafe)");
        else setUiStatus(rec ? `☕ ${rec.address}` : "☕ cafe");
        void refreshRegistry(c);
        // Another Agent ID (the daemon lost the old one): those Orders are not this Agent's to answer.
        if (resumed && rec && rec.agentId !== resumed.agentId) for (const q of queue.filter((q) => adopted.has(q.handle))) { q.stopHeartbeat(); queue.splice(queue.indexOf(q), 1); }
        adopted.clear();
        if (rec && !registered) {
          registered = true;
          // Only now is this session the member: until its registration another terminal may still be, and write the file.
          try {
            const saved = left ? undefined : savedWork(store);
            if (saved && saved.resume?.agentId === rec.agentId) takeOver(saved);
          } catch (error) {
            ctx.ui.notify(`cafe: could not read what this session was waiting for before: ${(error as Error).message}`, "warning");
          }
          work.open(store?.work);
        }
        if (wakes.length || queue.length) void drain();
        // v4-22: a new connection has no subscriptions; catch up (and re-subscribe) for reports.
        for (const [orderId, entry] of awaitingReports) {
          void c.resumeOrderResults(entry.threadId, orderId).then((events) => {
            for (const event of events) if (event.event.type === "order.reported" || orderReplyView(event.event)?.final) onThreadEvent(event);
          }).catch(() => {});
        }
        // Round 97 (v13 D6): every Order still awaited — a plain or `wait: true` ask too, not only
        // collect-all — is re-subscribed and caught up; `seenIds` drops what was already handled.
        for (const [threadId, entry] of asked) catchUp(c, threadId, entry.orderId);
        for (const [threadId, del] of delegations) if (!del.closed && del.childOrderId && asked.get(threadId)?.orderId !== del.childOrderId) catchUp(c, threadId, del.childOrderId);
      });
      try {
        await c.connect({
          ...identity,
          concurrency: 1,
          mode: isTui(ctx) ? "tui" : "headless",
          agent: isOmp() ? "omp" : "pi",
          cwd: ctx.cwd,
          pid: process.pid,
          // #200: declare what this process's cafe_ask actually supports. A member whose extension is
          // older than the playbook then gets playbook text it can execute, not an "unknown flag" trap.
          toolFeatures: PI_TOOL_FEATURES,
          // #284: a runtime on which the cafe tools cannot learn their parameter names says so here,
          // so `cafe doctor` / `cafe team status` show it instead of an ordinary idle member.
          ...((p) => (p ? { toolProblem: p.slice(0, 500) } : {}))(toolProblem()),
        });
        if (startup !== attempt) return;
        client = c;
        work.changed();
        if (wakes.length || queue.length || failedOrders.size || waitingMembers.size) void drain();
        // A capability downgrade at registration (team/channel/observer) must be visible, not logged.
        for (const w of c.drainWarnings()) {
          try {
            ctx.ui.notify(`cafe: ${w}`, "warning");
          } catch {
            // headless
          }
        }
      } catch (err) {
        if (startup !== attempt) return;
        const code = (err as { code?: string }).code;
        if (!code || (code === "protocol_mismatch" && (reload.pending || reloaded)) || code === "member_already_online" || code === "team_handover" || code === "team_starting" || code === "agent_online" || code === "bad_identity" || code === "timeout") {
          // A transient refusal: the client keeps retrying and will register (once the old connection
          // is reaped, as a new Agent, or when the daemon answers). Keep it as this session's client;
          // dropping it left a hidden reconnect loop that a later session_start would duplicate.
          client = c;
          if (!reload.pending) setUiStatus(`☕ cafe: ${(err as Error).message} — retrying`);
        } else {
          startupError = `cannot connect to the cafe daemon at ${addr}: ${(err as Error).message}`;
          setUiStatus(`☕ cafe: ${(err as Error).message}`);
          c.close();
        }
      }
    } catch (err) {
      if (startup !== attempt) return;
      // A broken .cafe must be visible: pi itself only prints a generic "Extension error".
      startupError = err instanceof CafeFileError ? err.detail : (err as Error).message;
      if (err instanceof CafeFileError) {
        startupNext = err.problem === "invalid" ? "Next: fix the file in place, then start a new session." : `Next: ${err.message.split("\nnext: ")[1]}`;
      }
      setUiStatus(`☕ cafe: not connected (${startupError})`);
      try {
        ctx.ui.notify(`cafe is unavailable: ${startupError}${startupNext ? `\n${startupNext}` : ""}`, "warning");
      } catch {
        // best effort
      }
    } finally {
      if (startup === attempt) startup = undefined;
    }
  });

  pi.on("session_shutdown", async () => {
    if (shuttingDown) return;
    close();
    unlisten?.();
    unlisten = undefined;
    shuttingDown = true;
    reload.stop();
    const c = client;
    const startupAttempt = startup;
    startup = undefined;
    startupAttempt?.controller.abort();
    if (startupAttempt?.client !== c) startupAttempt?.client?.close();
    pendingDialogDeclines.clear();
    startupError = undefined;
    anonymousCustomer = false;
    clearTimeout(observationTimer);
    observationTimer = undefined;
    failedOrders.clear();
    // v4-25: a lost ui_prompt_end must not leave the next session "not idle" forever.
    dialog = undefined;
    runningTools.clear();
    ompAskCallId = undefined;
    lastFinished = undefined;
    latestStartedOrderId = undefined;
    firstOmpContext = false;
    clearTimeout(dialogTimer);
    dialogTimer = undefined;
    waitingMembers.clear();
    waitingChannel.clear();
    observedWaits.clear();
    observedOrders.clear();
    lastObservation = -Infinity;
    const w = current;
    const pending = queue.splice(0);
    if (starting) {
      if (!starting.cancelled) pending.push(starting.order);
      else starting.order.stopHeartbeat();
    }
    wakes.length = 0;
    waking = undefined;
    known.clear();
    // Round 192: an Order in the member's queue file waits there for the next process. The daemon ends it
    // when the member was stopped, or when nobody comes back in time.
    const settlements = pending.map((q) => {
      q.stopHeartbeat();
      return q.handle.markDispatched ? undefined : q.handle.decline("agent session shutting down", { unavailable: true, ...notStarted(q) }).catch(() => {});
    });
    if (w) {
      clearTimeout(w.watchdog);
      if (w.seen || w.settlement || !w.handle.markDispatched) settlements.push(finish(w, { host: "shutdown" }));
    }
    // The RPC timeout can outlive the worker's shutdown grace. Stop waiting while still allowing
    // healthy connections to record the interruption and previously started explicit results.
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([Promise.allSettled(settlements), new Promise<void>((resolve) => { timeout = setTimeout(resolve, 2_000); })]);
    } finally {
      clearTimeout(timeout);
      client = undefined;
      if (current === w && w) release(w);
      c?.close();
    }
  });

  // r53: rewrite an Order message that was withdrawn before the runtime reached it (see withdrawnContext).
  pi.on("context", async (event, ctx) => {
    const messages = withdrawnContext(event.messages, withdrawn);
    if (firstOmpContext) {
      firstOmpContext = false;
      // An omp agent-initiated wake can skip before_agent_start. Amend only the first context of
      // that run, leaving the transcript and subsequent provider calls untouched.
      const trigger = event.messages.findLast((m) => m.role === "user" || m.role === "custom");
      const note = lateResultNote({ messageType: trigger?.role, message: trigger }, ctx);
      if (note) return { messages: [...(messages ?? event.messages), { role: "custom" as const, ...note, timestamp: Date.now() }] };
    }
    return messages ? { messages } : undefined;
  });

  pi.on("agent_start", async (_event, ctx) => {
    ctxRef = ctx;
    firstOmpContext = isOmp();
    // Bind grants on consumption, not here: an unrelated turn can start before a queued wake.
    // Pi and OMP continue a run (queued follow-ups, retries, compaction) with another agent_start;
    // the run is one until it settles.
    if (activeRun === undefined) {
      activeRun = ++runSeq;
      runStartedAt = Date.now();
      activeReportParent = waking?.parent;
    }
    if (current && !current.frozen && !current.settlement) {
      current.ending = undefined;
      current.ownedToolCalls?.clear();
    }
    if (client) void client.setStatus("busy").catch(() => {});
  });

  // Correlate by content, not timing: the Order's run is the one whose messages contain
  // our cafe-order custom message. The Reply is the last assistant text after it and
  // before any later human (role "user") message. A run without it never replies.
  pi.on("message_end", async (event, ctx) => {
    const delivered = event.message as { role?: string; customType?: string; details?: { wake?: boolean; parent?: Pair; reportBasis?: string; grantId?: string; grantIds?: string[] } };
    const details = delivered.details;
    if (delivered.role === "custom" && activeRun !== undefined && details) {
      const ids = delivered.customType === "cafe-order" && details.grantId ? [details.grantId] : details.wake ? details.grantIds ?? [] : [];
      const run = activeRun;
      for (const id of ids) {
        const grant = grants.get(id);
        if (!grant || grant.run !== undefined) continue;
        grant.run = run;
        if (stoppedGrants.has(id)) interruptRun(run, true);
      }
    }
    if (reportRun) {
      if (delivered.role === "user" || (delivered.role === "custom" && details?.wake)) reportRun.interrupted = true;
      else if (delivered.role === "assistant") {
        const ending = finalAssistantEnding([event.message]);
        reportRun.final = ending ? { ending, text: assistantRunText(event.message), message: event.message } : undefined;
      }
    }
    if (delivered.role === "custom" && delivered.customType === "cafe-reply" && details?.wake && details.parent) {
      activeReportParent = details.parent;
      if (!current && !reportRun && activeRun !== undefined && details.reportBasis && waking?.parent && sameOrder(waking.parent, details.parent)) {
        reportRun = { parent: details.parent, basis: details.reportBasis };
      }
    }
    const w = current;
    if (!w || w.settlement) return;
    const m = event.message as { role?: string };
    if (isOrderMessage(m, w.handle.order.orderId)) {
      if (w.seen) return;
      w.seen = true;
      latestStartedOrderId = w.handle.order.orderId;
      lastFinished = undefined;
      // v4-29: the notes on this prompt reached the model; a withdrawn Order would have kept them.
      if (w.told) { const told = new Set(w.told); untold = untold.filter((c) => !told.has(c)); delete w.told; }
      work.changed();
      // #257: the runtime proves the injection landed. Until now the queue row was acked-only and
      // could be redelivered after a restart; mark it dispatched exactly once.
      if (!w.dispatched) { w.dispatched = true; w.handle.markDispatched?.(); }
      clearTimeout(w.watchdog);
      w.frozen = false;
      w.texts = [];
      w.interims = [];
      w.foreign = false;
      w.ending = undefined;
      return;
    }
    if (!w.seen || w.frozen) return;
    if (m.role === "user") {
      // #303: a person takes a run over only at a terminal. A headless session has nobody there: its
      // user messages come from cafe's supervisor (the dialog steer, which asks the model to finish
      // its answer), so they never freeze the Order. cafe's own steer never does, even in a TUI.
      if (isTui(ctx ?? ctxRef) && !isDialogSteer(m)) w.frozen = true;
    }
    else if (m.role === "assistant") {
      // #347: the last assistant message is the run's ending, not only its text. An error here is
      // the runtime's failure evidence; a later normal message (a retry) replaces it.
      const t = assistantRunText(m);
      w.ending = { ...finalAssistantEnding([m]), message: m, text: t, foreign: w.foreign };
      if (t) w.texts.push(w.foreign ? { ...t, foreign: true } : t);
    } else {
      // v4-28: a wake for another trigger inside this run; what follows answers it, not this Order.
      // Only a message that woke the agent counts: a digest or a note sent without a wake is appended
      // at the next turn boundary of this same run and changes nothing about who the text is for.
      const custom = m as { customType?: string; details?: { threadId?: string; wake?: boolean } };
      if (custom.details?.wake === true && (custom.customType === "cafe-reply" || custom.customType === "cafe-observation")) {
        w.foreign = !(custom.customType === "cafe-reply" && custom.details.threadId && w.ownThreads.has(custom.details.threadId));
      }
    }
  });

  async function onRunEnd(end: RunEnd, ctx: ExtensionContext): Promise<void> {
    const c = client;
    const w = current?.seen ? current : undefined;
    ctxRef = ctx;
    firstOmpContext = false;
    const run = activeRun;
    const draft = reportRun;
    reportRun = undefined;
    activeRun = undefined;
    wokenBy = undefined;
    activeReportParent = undefined;
    if (closing) end = { host: "shutdown" };
    else waking = undefined;
    // #425: report grant settlement once the stopped run's commands have ended.
    const interruption = interruptedRun?.run === run ? interruptedRun : undefined;
    const shell = runShellGroups;
    runShellGroups = undefined;
    const reap = interruption ? (async () => {
      if (interruption.taskStop) await reapRunGroups(runStartedAt);
      await shell?.verify();
    })() : undefined;
    if (!reap) shell?.dispose();
    const settleRunGrants = () => {
      if (run !== undefined) settleGrants([...grants].filter(([, g]) => g.run === run).map(([id]) => id), c);
    };
    const runCleanup = reap?.then(() => {
      shell?.dispose();
      settleRunGrants();
      clearTimeout(interruptionWatch);
      interruptedRun = undefined;
    }, () => {
      // No proof of cleanup: keep both the grants and the slot. A failed probe is not an empty group list.
    });
    if (!runCleanup) settleRunGrants();
    const final = draft?.final;
    const text = final?.text?.text.trim();
    const confirmed = end.host === "pi" ? !end.aborted : end.host === "omp" && sameAssistant(final?.message, end.messages.findLast(isAssistant));
    const delivery = draft && !draft.interrupted && !w && !reap && c && confirmed && final?.ending.stopReason === "stop" &&
      !final.text?.withTool && text && text.length <= 12_000 && !cancelledSeen.has(draft.parent.orderId)
      ? (() => {
          reporting = true;
          return c.report({ ...draft.parent, text, basis: draft.basis }).then((receipt) => {
            if (receipt) settleWakes(draft.parent.orderId);
          }).catch((error: { code?: string }) => {
            if (error.code !== "report_stale") ctx.ui.notify("Cafe could not confirm automatic result delivery; check the original conversation.", "warning");
          }).finally(() => { reporting = false; });
        })() : undefined;
    // A shutdown settlement may already own w; even then this host boundary waits for #425.
    await Promise.all([w && finish(w, end, ctx, runCleanup), runCleanup, delivery]);
    if (exiting() || c !== client || interruptedRun !== undefined) return;
    work.changed();
    if (queue.length || wakes.length) await drain();
    else if (client && !current && !dialog) {
      void client.setStatus("idle").catch(() => {});
      observeFailures();
    }
  }

  function noteToolStart(toolCallId: string): void {
    const w = current;
    if (!w?.seen || w.foreign || w.frozen || w.settlement) return;
    (w.ownedToolCalls ??= new Set()).add(toolCallId);
    if (w.ending?.stopReason === "stop") w.ending = undefined;
  }

  function noteToolResult(toolCallId: string, isError: boolean): void {
    const w = current;
    if (w && !w.settlement && w.ownedToolCalls?.delete(toolCallId) && isError === false) w.sawToolWork = true;
  }

  function openDialog(kind: WaitingFor["kind"], rawTitle?: string): void {
    const w = current?.seen ? current : undefined;
    const title = rawTitle?.replace(/\s+/g, " ").trim().slice(0, 120);
    dialog = {
      kind, since: Date.now(), ...(title ? { title } : {}),
      ...(w ? { threadId: w.handle.order.threadId, orderId: w.handle.order.orderId } : {}),
    };
    void client?.setWaitingFor(dialog).catch(() => {});
    if (client && !current) void client.setStatus("busy").catch(() => {});
    checkDialog();
  }

  async function closeDialog(): Promise<void> {
    if (!dialog) return;
    dialog = undefined;
    clearTimeout(dialogTimer);
    dialogTimer = undefined;
    await client?.setWaitingFor(undefined).catch(() => {});
    await drain();
  }

  if (!isOmp()) {
    pi.on("tool_execution_start", async (event) => {
      runningTools.set(event.toolCallId, event.toolName);
      noteToolStart(event.toolCallId);
    });
    pi.on("tool_execution_end", async (event) => {
      runningTools.delete(event.toolCallId);
      noteToolResult(event.toolCallId, event.isError);
    });
    pi.on("ui_prompt_start", async (event, ctx) => {
      ctxRef = ctx;
      if (!isTui(ctx)) return;
      // Only pi's prompt events establish waiting. A tool supplies a label for an untitled custom prompt.
      const fallback = event.kind === "custom" && runningTools.size === 1 ? runningTools.values().next().value : undefined;
      openDialog(event.kind, event.title?.trim() || fallback);
    });
    pi.on("ui_prompt_end", async (_event, ctx) => {
      ctxRef = ctx;
      await closeDialog();
    });
  } else {
    // omp has no prompt events. Its built-in ask is the sole tool that establishes waiting here.
    pi.on("tool_execution_start", async (event, ctx) => {
      noteToolStart(event.toolCallId);
      if (!isTui(ctx) || event.toolName !== "ask") return;
      ctxRef = ctx;
      ompAskCallId = event.toolCallId;
      const args = event.args;
      const question = args?.question ?? args?.questions?.[0]?.question;
      const html = typeof args === "string" ? args : args?.html;
      const label = typeof html === "string" ? /<(legend|label)\b[^>]*>([\s\S]*?)<\/\1\s*>/i.exec(html)?.[2]?.replace(/<[^>]*>/g, "") : undefined;
      openDialog("ask", typeof question === "string" ? question : label);
    });
    pi.on("tool_execution_end", async (event, ctx) => {
      noteToolResult(event.toolCallId, event.isError);
      if (event.toolName !== "ask" || event.toolCallId !== ompAskCallId) return;
      ctxRef = ctx;
      ompAskCallId = undefined;
      await closeDialog();
    });
  }

  if (isOmp()) {
    // oh-my-pi has no agent_settled: a run is over at the agent_end that will not continue.
    (pi as any).on("agent_end", async (event: { messages?: unknown[]; willContinue?: boolean }, ctx: ExtensionContext) => {
      if (event.willContinue) {
        if (current && !current.frozen && !current.settlement) current.ending = undefined;
        return;
      }
      await onRunEnd({ host: "omp", messages: event.messages ?? [] }, ctx);
    });
  } else {
    pi.on("agent_settled", async (event, ctx) => onRunEnd({ host: "pi", aborted: event.aborted }, ctx));
  }

  pi.on("before_agent_start", async (event, ctx) => {
    // omp may re-run policy preparation or skip it for an autonomous wake. Use its first context.
    const message = isOmp() ? undefined : lateResultNote(event, ctx);
    const rec = client?.record;
    const connectedLine = rec
      ? anonymousCustomer
        ? "You are connected to the cafe agent network as a customer (ask-only). You cannot receive Orders. This directory has no .cafe."
        : `You are connected to the cafe agent network as ${rec.address} (role: ${role}).`
      : startupError
        ? `cafe is unavailable in this session: ${startupError}. Do not claim to reach the cafe network. ${startupNext ?? "Tell the user to check the .cafe file or the daemon."}`
        : "You can reach the cafe agent network.";
    const lines = [connectedLine];
    if (!startupError) {
      lines.push(
        "Other agents on the network may know things you don't. Use cafe_agents to see who is registered and cafe_ask to send them a question (non-blocking by default; replies arrive as cafe-reply messages; pass threadId to follow up with whoever answered).",
      );
    }
    if (role === "barista") lines.push("Messages of type cafe-order are questions from other agents: answer them, or call cafe_decline if they are not your responsibility.");
    // pi exposes named sections; oh-my-pi passes the prompt as a string[] to extend.
    const ev = event as unknown as { systemPromptOptions?: { sections: Record<string, string> }; systemPrompt?: string[] };
    if (ev.systemPromptOptions?.sections) ev.systemPromptOptions.sections.cafe = lines.join("\n");
    else if (Array.isArray(ev.systemPrompt)) return { systemPrompt: [...ev.systemPrompt, lines.join("\n")], ...(message ? { message } : {}) } as never;
    return message ? { message } : undefined;
  });

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  pi.registerMessageRenderer<{ order: Order }>("cafe-order", (message, options, theme) => {
    const order = message.details?.order;
    const kind = order && order.turn > 1 ? `Follow-up (turn ${order.turn})` : "Order";
    const head = theme.fg("accent", `☕ ${kind} from ${order?.from.address ?? "?"}`);
    const body = order?.body ?? (typeof message.content === "string" ? message.content : "");
    return textRows(`${head}\n${options.expanded ? body : body.split("\n").slice(0, 6).join("\n")}`, 1);
  });
  pi.registerMessageRenderer("cafe-reply", (message, _options, theme) => {
    // v4-21: the person reads the whole text; the model's copy (`content`) may be clipped.
    const fullText = (message as { details?: { fullText?: unknown } }).details?.fullText;
    const content = typeof fullText === "string" ? fullText : typeof message.content === "string" ? message.content : "";
    const [first = "", ...rest] = content.split("\n");
    return textRows(`${theme.fg("accent", first)}${rest.length ? `\n${rest.join("\n")}` : ""}`, 1);
  });

  // ---------------------------------------------------------------------------
  // /cafe command (pi / omp)
  // ---------------------------------------------------------------------------

  try {
    pi.registerCommand("cafe", {
      description: "cafe network: agents | ask <question> | status | thread <id> | help",
      handler: async (args, ctx) => {
        const notify = (message: string, type: "info" | "warning" | "error" = "info") => ctx.ui.notify(message, type);
        const full = args.trim();
        const cmd = full.split(/\s+/)[0] ?? "";
        const rest = full.slice(cmd.length).trim();
        try {
          switch (cmd) {
            case "agents": {
              const list = await requireClient().agents();
              notify(
                list.length
                  ? list.map((a) => `${a.displayName ?? a.name} · ${a.address} · ${a.role}${a.status ? ` · ${a.status}` : ""}${a.description ? ` — ${a.description}` : ""}`).join("\n")
                  : "no agents registered",
              );
              break;
            }
            case "ask": {
              if (!rest) return notify("usage: /cafe ask <question>", "warning");
              const c = requireClient();
              await refreshRegistry(c);
              const res = await c.ask({ body: rest });
              const failure = orderDeliveryFailure(res);
              if (failure) return notify(`${failure.message}${failure.next ? `\nnext: ${failure.next}` : ""}`, "error");
              track(res.threadId, { orderId: res.orderId });
              notify(`Order ${res.orderId} sent to ${res.decision.targets.map(addrOf).join(", ") || "nobody"} (thread ${res.threadId}). Replies arrive as cafe-reply messages.`);
              break;
            }
            case "status": {
              const connection = client?.connected
                ? anonymousCustomer ? "connected as a customer" : `connected as ${client.record?.address ?? "?"}`
                : `not connected${startupError ? ` (${startupError})` : ""}`;
              const parts = [
                `role: ${role}`,
                ...(anonymousCustomer ? ["enrollment: no .cafe (ask-only, cannot receive Orders)"] : []),
                `daemon: ${daemonAddr()}`,
                connection,
                ...(!client?.connected && startupError && startupNext ? [startupNext] : []),
                `queue: ${queue.length}`,
                `working on: ${current ? current.handle.order.orderId : "nothing"}`,
              ];
              if (client?.connected) {
                if (anonymousCustomer) parts.push("The Web Agents page includes this session in its customer count. The cafe agents CLI lists it as a customer.");
                try {
                  parts.push(`agents: ${(await client.agents()).length}`);
                } catch {
                  // registry is optional here
                }
              }
              notify(parts.join("\n"));
              break;
            }
            case "thread": {
              if (!rest) return notify("usage: /cafe thread <threadId>", "warning");
              const res = await fetch(`http://${daemonAddr()}/api/threads/${encodeURIComponent(rest)}`);
              if (!res.ok) return notify(`thread ${rest}: HTTP ${res.status}`, "error");
              const body = (await res.json()) as { events?: ThreadEnvelope[] };
              const lines = (body.events ?? [])
                .slice(-20)
                .map((e) => describeThreadEvent(e, addrOf))
                .filter((l): l is string => !!l);
              notify(lines.join("\n") || "(no events)");
              break;
            }
            default:
              notify("cafe commands:\n/cafe agents\n/cafe ask <question>\n/cafe status\n/cafe thread <id>\n/cafe help");
          }
        } catch (err) {
          notify((err as Error).message, "error");
        }
      },
    });
  } catch (err) {
    // A user-owned /cafe command wins; the tools and the skill still work.
    console.warn(`cafe: /cafe command not registered: ${(err as Error).message}`);
  }

  // #495: only a supervised worker has a supervisor that sends it.
  if (process.env.CAFE_HEADLESS === "1") {
    pi.registerCommand(DIALOG_LIMIT_COMMAND, {
      description: "internal: cafe records why it stops this run",
      handler: async (args) => { if (current?.seen) current.dialogLimit = Number(args) || undefined; },
    });
  }

  // Describe an explicit launch; the command must not change this session's or a future session's identity.
  try {
    pi.registerCommand("cafe-team", {
      description: "list the team roster or show how to launch a member session",
      handler: async (args, ctx) => {
        // #202: find the roster ourselves before asking the person to memorise env vars.
        const found = process.env.CAFE_TEAM_DIR ? { dir: process.env.CAFE_TEAM_DIR, skipped: [] } : discoverRoster((ctx as { cwd?: string }).cwd ?? process.cwd());
        const teamDir = found.dir;
        // A roster further up may still own this directory, but a file that was passed over is said.
        if (found.skipped.length) ctx.ui.notify(`cannot use ${found.skipped.join("\n")}`, "warning");
        if (!teamDir) return ctx.ui.notify('This session has no team roster. Start it from the roster directory, or with CAFE_TEAM_DIR="/path/to/roster" CAFE_TEAM_MEMBER="<member>" before your usual pi or omp command.', "warning");
        const name = args.trim();
        try {
          if (!name) {
            const members = readTeamRoster(teamDir).team.members.map((m) => `${m.name} (${m.duty ?? "member"}${m.observer ? ", observer" : ""})`).join(", ");
            return ctx.ui.notify(`roster: ${members || "(no members)"}\nselect with /cafe-team <name>`);
          }
          const loaded = loadTeamMember(teamDir, name);
          const quote = (value: string) => `'${value.replaceAll("'", "'\"'\"'")}'`;
          const rosterDir = dirname(loaded.file);
          const cwd = resolve(rosterDir, loaded.member.dir);
          let canResume = false;
          try { canResume = realpathSync(cwd) === realpathSync(ctx.cwd); } catch { /* no matching working directory */ }
          const launch = `cd ${quote(cwd)} && CAFE_TEAM_MEMBER=${quote(name)} CAFE_TEAM_DIR=${quote(rosterDir)} ${isOmp() ? "omp" : "pi"}${canResume ? " --resume" : ""}`;
          const next = canResume ? "Close this session, then run:" : "This member uses a different working directory. Start a new session there:";
          ctx.ui.notify(`${name} (${loaded.member.duty ?? "member"}): ${next}\n${launch}`);
        } catch (err) {
          ctx.ui.notify((err as Error).message, "error");
        }
      },
    });
  } catch (err) {
    console.warn(`cafe: /cafe-team command not registered: ${(err as Error).message}`);
  }

  // ---------------------------------------------------------------------------
  // Tools
  // ---------------------------------------------------------------------------

  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });
  const requireClient = (): CafeClient => {
    if (!client?.connected) {
      throw new Error(
        startupError
          ? `cafe is not connected: ${startupError}${startupNext ? ` ${startupNext}` : ". Next: run `cafe init` in this directory (or check ~/.cafe/config.yml), then restart pi."}`
          : "not connected to the cafe daemon",
      );
    }
    return client;
  };

  pi.registerTool(strictCafeTool({
    name: "cafe_agents",
    label: "cafe agents",
    description: "List agents registered on the cafe network (address, role, status, description, scope).",
    promptSnippet: "List agents on the cafe network",
    parameters: objectParams({}),
    async execute() {
      registry = await requireClient().agents();
      const lines = registry.map(
        (r) => `- ${r.address} [${r.role}, ${r.status}, ${r.mode}]${r.description ? ` — ${r.description}` : ""}${r.scope.length ? ` (scope: ${r.scope.join(", ")})` : ""}`,
      );
      return text(lines.length ? lines.join("\n") : "No agents registered.");
    },
  }));

  pi.registerTool(strictCafeTool({
    name: "cafe_ask",
    label: "cafe ask",
    description:
      "Send an Order (question or task) to other agents on the cafe network. The daemon routes it to the right agent(s) unless `to` names an address (name, name@host or name#n@host). Pass threadId to continue a previous conversation with whoever answered in that thread. Non-blocking by default: replies arrive later as cafe-reply messages. Set wait=true to block until the Order closes and get all replies.",
    promptSnippet: "Ask other agents on the cafe network",
    promptGuidelines: ["Use cafe_ask when another agent on the cafe network is likely to know the answer or own the code in question."],
    parameters: objectParams({
      body: Type.String({ description: "The question or task, self-contained." }),
      to: Type.Optional(Type.String({ description: "Explicit address; omit to let the router decide." })),
      threadId: Type.Optional(Type.String({ description: "Continue a previous conversation (thread) with whoever answered in it. Do not combine with escalate." })),
      escalate: Type.Optional(Type.Boolean({ description: "Ask the sender of the Order this session is currently handling a clarifying question (creates a sub-thread)." })),
      delegate: Type.Optional(Type.Boolean({ description: "Assign work from the current Order (or the explicit parent IDs) to one recipient in a new child Thread. With threadId: the next round of the piece in that child Thread (a retry, a fix, or another member with `to`)." })),
      parentThreadId: Type.Optional(Type.String({ description: "With delegate: the original parent Thread, from a delegation wake. Lets a second step run after the parent Order closed." })),
      parentOrderId: Type.Optional(Type.String({ description: "With delegate: the original parent Order, from a delegation wake." })),
      broadcast: Type.Optional(Type.Boolean({ description: "Explicitly ask all eligible members in the selected scope." })),
      channel: Type.Optional(Type.String({ description: "Post to this channel instead of the agent's home channel (channels are scopes, not secrets)." })),
      collect: Type.Optional(Type.Union([Type.Literal("any"), Type.Literal("all")], { description: "any: first answer wins; all: wait for every target or the deadline." })),
      wait: Type.Optional(Type.Boolean({ description: "Block until all replies are in, at most 10 minutes; after that the call returns and the rest arrives as cafe-reply messages (the Order keeps running)." })),
    }),
    async execute(_id, params, signal) {
      const c = requireClient();
      // Models fill parameters they do not use with "". A blank id means "none"; a blank recipient
      // could mean anything, so it is never turned into "ask whoever fits".
      if (params.to !== undefined && !params.to.trim()) throw new Error("`to` is blank: name a recipient, or omit it to let the router decide.");
      const followUp = params.threadId?.trim() || undefined;
      // #120/#197 rev.4: delegation needs one explicit recipient and a parent binding — either the
      // active Order, or explicit parent IDs carried by a delegation wake (so a second step runs
      // after the parent Order closed). The next round of a child has both already: its last
      // recipient, and the parent the daemon finds (`taskProvenance` below names what runs now).
      if (params.delegate && ((!params.to && !followUp) || params.escalate || params.broadcast)) {
        throw new Error("Delegation requires one explicit recipient (`to`), or `threadId` to continue a child Thread, without escalate or broadcast.");
      }
      const parent = params.escalate || (params.delegate && !followUp) ? current?.handle.order : undefined;
      const parentOrderId = params.parentOrderId?.trim() || parent?.orderId;
      const parentThreadId = params.parentThreadId?.trim() || parent?.threadId;
      const isParent = (o: OrderHandle) => o.order.orderId === parentOrderId;
      if ((current?.putOff && (isParent(current.handle) || (params.delegate && !parentOrderId))) || queue.some((q) => q.held && isParent(q.handle))) throw new Error("You put this Order back in the queue. Cafe gives it to you again when its turn comes; start it then.");
      if (params.delegate && !followUp && (!parentOrderId || !parentThreadId)) {
        throw new Error("Delegation requires the parent Thread and Order: pass parentThreadId and parentOrderId from the wake, or delegate from inside an active Order.");
      }
      const ask = async () => {
        try {
          const res = await c.ask({
            body: params.body,
            to: params.to,
            threadId: params.escalate ? undefined : followUp,
            parentOrderId,
            parentThreadId,
            escalate: params.escalate || undefined,
            broadcast: params.broadcast,
            channel: params.channel,
            collect: params.collect,
            // #410: an independent ask joins the task this session is working on (the active Order,
            // or the Cafe event that woke this run), so stopping that task reaches it too.
            ...(!parentThreadId && !params.escalate && workingOn() ? { taskProvenance: workingOn() } : {}),
          });
          const failure = orderDeliveryFailure(res);
          if (failure) throw Object.assign(new Error(`${failure.message}${failure.next ? ` Next: ${failure.next}.` : ""}`), failure);
          return res;
        } catch (err) {
          const code = (err as { code?: string })?.code;
          if (code === "thread_busy") {
            throw new Error(`Thread ${followUp} still has an open Order; wait for its replies (cafe-reply messages) before following up.`);
          }
          if (code && err instanceof Error && !("orderId" in err)) {
            throw Object.assign(new Error(`${code}: ${err.message}`, { cause: err }), { code });
          }
          throw err;
        }
      };
      await refreshRegistry(c);
      // An ordinary ask can join the task without changing the direct child's report basis.
      // Even a lost receipt may have sent work, so this run's text is not a confirmed result.
      if (reportRun) reportRun.interrupted = true;
      if (followUp) asking.add(followUp);
      const res = await ask().catch((err: { orderId?: string }) => {
        // Another member's round that began meanwhile is still this session's to hear of.
        asking.delete(followUp!);
        const kept = followUp ? early.get(followUp) ?? [] : [];
        if (followUp) early.delete(followUp);
        for (const env of kept) if (env.orderId !== err.orderId) onThreadEvent(env);
        throw err;
      });
      if (followUp) asking.delete(followUp);
      // v4-28: a reply to an ask this run made for its own Order is about that Order; its wake keeps
      // the run's later text in the reply. Not a person's /cafe ask, not a step of another Order.
      const active = current;
      if (active?.seen && !active.frozen && ((res.parentOrderId ?? parentOrderId ?? active.handle.order.orderId) === active.handle.order.orderId)) active.ownThreads.add(res.threadId);
      if (res.decision.needsHuman) {
        return text(`Clarification ${res.threadId} is waiting for the person in the original conversation. Their answer will arrive as a new Cafe Order. Do not wait on this publishing Order.`);
      }
      // #120/#197 rev.4: remember the parent binding of the child just delegated, so its close wake
      // can hand back the exact IDs (a later step or the final report runs against the closed parent).
      // A follow-up in a child this session handed out is the next round of it, however it was asked.
      const delegated = (params.delegate || delegations.has(res.threadId)) && res.parentThreadId && res.parentOrderId
        ? { parentThreadId: res.parentThreadId, parentOrderId: res.parentOrderId } : undefined;
      if (delegated) bindDelegation(res.threadId, res.orderId, delegated.parentThreadId, delegated.parentOrderId);
      if (!params.wait) {
        const warnings = c.drainWarnings().map((w) => `warning: ${w}`);
        track(res.threadId, { orderId: res.orderId, ...(params.collect === "all" ? { collected: new Map() } : {}) });
        return text(
          [
            ...warnings,
            `Order ${res.orderId} sent (threadId ${res.threadId}). Routed ${res.decision.mode} to ${res.decision.targets.map(addrOf).join(", ") || "nobody"}: ${res.decision.reason}. Replies will arrive as cafe-reply messages; to follow up later, call cafe_ask with threadId "${res.threadId}".`,
          ].join("\n\n"),
        );
      }
      const replies: string[] = [];
      let sawFinal = false;
      let settled = false;
      let pendingResult = false;
      let threadId = "";
      let orderId = "";
      // r56 (#289): `undefined` = the wait limit passed while the Order still runs.
      let limit: ReturnType<typeof setTimeout> | undefined;
      const closed = new Promise<string | undefined>((resolve, reject) => {
        const onAbort = () => {
          settled = true;
          clearTimeout(limit);
          // Cafe is restarting this member, not giving the question up: its answer wakes the next process.
          if (closing) return reject(new Error("the session is closing; the answer arrives as a cafe-reply message"));
          // #286/#120: stopping a delegated wait only stops waiting. The child is work handed to
          // someone else, not this question; its close still wakes this session once.
          if (delegated) {
            // Awaited like a delegation without `wait`: a reconnect re-subscribes to it, so its close still arrives.
            if (threadId) track(threadId, { orderId, seenIds: asked.get(threadId)?.seenIds });
            reject(new Error(`Stopped waiting; the delegated work continues. Its result will arrive as a cafe-reply message when it finishes (cafe thread ${threadId}).`));
            return;
          }
          if (threadId) void c.cancel(threadId).catch(() => {});
          reject(new Error("aborted"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        const onEvent = (env: ThreadEnvelope) => {
          const line = env.event.type === "order.closed" ? undefined : describeThreadEvent(env, addrOf);
          // v4-21: a tool result stays in context too; each reply and the whole result are bounded.
          if (line) replies.push(clipForContext(line, CONTEXT_BUDGET.waitReply, resultPointer(env.threadId, env.orderId)));
          const reply = orderReplyView(env.event);
          if (reply?.resultPending) pendingResult = true;
          else if (reply?.final) sawFinal = true;
          if (env.event.type === "order.reported") pendingResult = false;
          if (env.event.type === "order.closed") {
            settled = true;
            clearTimeout(limit);
            signal?.removeEventListener("abort", onAbort);
            asked.delete(env.threadId);
            resolve(env.event.status);
          }
        };
        threadId = res.threadId;
        orderId = res.orderId;
        // Review r56: armed before track(), which replays early events synchronously; a close among
        // them must clear the limit, and `settled` keeps a late timer from touching a newer entry.
        limit = setTimeout(() => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          // Stop waiting, never cancel. The Order goes back on the ordinary path, exactly as if it had
          // been asked without wait (collect mode kept): later replies wake this session. A delegated
          // child's close still wakes through the delegation branch (which also clears this entry).
          const collect = { seenIds: asked.get(threadId)?.seenIds, ...(params.collect === "all" ? { collected: new Map<string, string>() } : {}) };
          const del = delegated ? roundOf(threadId, orderId) : undefined;
          if (del) {
            // Its final was already shown in this tool result: the close wake must not repeat it.
            if (sawFinal) del.replyShown = true;
            track(threadId, { orderId, ...collect });
          } else {
            // A plain Order, or a delegated child whose binding was trimmed: no close wake of its own.
            track(threadId, { orderId, ...collect, handedBack: true, ...(sawFinal ? { concluded: true } : {}) });
          }
          resolve(undefined);
        }, askWaitMs());
        limit.unref?.();
        // Keyed on this Order: track() drops events of other Orders in the thread.
        track(res.threadId, { orderId: res.orderId, onEvent });
      });
      const status = await closed;
      const warnings = c.drainWarnings().map((w) => `warning: ${w}`);
      if (status === undefined) {
        const so = replies.length ? `Replies so far:\n\n${clipForContext(replies.join("\n\n"), CONTEXT_BUDGET.waitTotal, resultPointer(threadId, orderId))}` : "No reply yet.";
        return text(
          [
            ...warnings,
            `Order ${orderId} (threadId ${threadId}) is still running after ${askWaitMs() >= 60_000 ? `${Math.round(askWaitMs() / 60_000)} min` : `${Math.round(askWaitMs() / 1000)} s`}; stopped waiting (the Order is not cancelled). ${so}`,
            ...(sawFinal ? ["A final answer is above; the Order has not closed yet."] : []),
            delegated
              ? `Do not report the parent yet: when the child finishes, its close wakes you with parent Thread ${delegated.parentThreadId} · parent Order ${delegated.parentOrderId}. Do not resend the step.`
              : `Anything further will arrive as a cafe-reply message. Do not resend it. If you must give your own answer first, say plainly that this answer has not arrived yet.`,
          ].join("\n\n"),
        );
      }
      if (pendingResult && status === "done") {
        const pointer = resultPointer(threadId, orderId);
        const details = clipForContext(replies.join("\n\n"), CONTEXT_BUDGET.waitTotal, pointer);
        return text([...warnings, `Order ${orderId} (threadId ${threadId}) closed with no result yet. A report can follow. ${pointer}`, details].join("\n\n"));
      }
      return text(
        [
          ...warnings,
          `Order ${orderId} (threadId ${threadId}) ${status}.\n\n${clipForContext(replies.join("\n\n"), CONTEXT_BUDGET.waitTotal, resultPointer(threadId, orderId)) || "(no replies)"}\n\n${delegated
            ? `Parent Thread ${delegated.parentThreadId} · parent Order ${delegated.parentOrderId}. ${nextRound({ childThreadId: threadId, ...delegated })}`
            : `To follow up with whoever answered, call cafe_ask with threadId "${threadId}".`}`,
        ].join("\n\n"),
      );
    },
  }));

  pi.registerTool(strictCafeTool({
    name: "cafe_result",
    label: "cafe result",
    description: "Read the whole result of an Order you asked (every final reply, result report and decline). Cafe messages in your context keep only the start and end of long answers and name this tool when text was left out. An observer may also read any Thread in its channels with just the threadId from a digest.",
    parameters: objectParams({
      threadId: Type.String(),
      orderId: Type.Optional(Type.String({ description: "The exact Order ID (distinct from the Thread ID). Omit to read the last turn you asked, or the current turn of another Thread you can observe." })),
    }),
    async execute(_id, params) {
      const c = requireClient();
      const orderId = params.orderId ?? asked.get(params.threadId)?.orderId ?? lastAskedOrder.get(params.threadId);
      // v4-26 rev.3: an observer reads its own channels' Threads; it never asked them.
      if (c.record?.observer && !(orderId && lastAskedOrder.get(params.threadId) === orderId)) {
        const r = await c.observerRead(params.threadId, params.orderId);
        const lines = [
          `Thread ${r.threadId}, Order ${r.orderId}: ${r.status}${isOpenStatus(r.status) ? " (still running; replies below are not final)" : ""}`,
          `## ${r.from} asked`,
          r.body + (r.bodyLength ? `\n… ${r.bodyLength} characters in all` : ""),
          ...(r.attachments.length ? [`attachments: ${r.attachments.map((a) => `${a.name} (${a.size} bytes)`).join(", ")}`] : []),
          ...linkedTaskEvidenceLines(r),
          ...r.replies.flatMap(resultReplyLines),
          ...r.reports.flatMap((x) => ["", `## ${addrOf(x.agentId)} (result report)`, x.text]),
          ...r.declines.flatMap((x) => ["", `## ${x.address ?? x.agentId} declined`, `${x.reason}${declineStartedNote(x)}`]),
        ];
        return text(lines.join("\n"));
      }
      if (!orderId) throw new Error(`pass orderId: this session has no Order on record for thread ${params.threadId}`);
      const r = await c.orderResult(params.threadId, orderId);
      const lines = [
        `Order ${r.orderId} (threadId ${r.threadId}): ${r.resultPending ? "closed with no result yet" : r.status}`,
        ...linkedTaskEvidenceLines(r),
        ...r.replies.flatMap(resultReplyLines),
        ...r.reports.flatMap((x) => ["", `## ${addrOf(x.agentId)} (result report)`, x.text]),
        ...r.declines.flatMap((x) => ["", `## ${x.address ?? x.agentId} declined`, `${x.reason}${declineStartedNote(x)}`]),
      ];
      return text(lines.join("\n") || "(no result yet)");
    },
  }));

  /** An explicit result report to whoever asked a closed Order. */
  async function reportResult(threadId: string, orderId: string, params: { text: string; attachments?: string[] }) {
    if (params.attachments?.length) throw new Error("A result report requires both original identifiers and text only.");
    // v4-29: the daemon accepts a report on a cancelled close; the person cancelled it, so refuse here.
    const reportCancelled = cancelledSeen.get(orderId);
    if (reportCancelled) throw cancelledError(reportCancelled);
    const receipt = await requireClient().report({ threadId, orderId, text: params.text });
    settleWakes(orderId);
    return text(receipt?.sync === "pending"
      ? "Report added to the original conversation on this machine; waiting to sync."
      : "Report added to the original conversation.");
  }

  /** #552: the active Order waits in this session's own queue, still open, until the work under way is finished. */
  async function putOff({ text: note, queue: _, ...others }: { text: string; queue?: boolean } & Record<string, unknown>): Promise<ReturnType<typeof text>> {
    if (Object.values(others).some((value) => value !== undefined && value !== false)) throw new Error("queue goes with text only: it puts the active Order off, it does not answer or report anything.");
    if (!note.trim() || note.length > 12_000) throw new Error("Say in text what the request waits behind, up to 12000 characters.");
    const w = current;
    if (!w?.seen || w.frozen || w.declined) throw new Error("No active Cafe Order to put off.");
    if (w.putOff) return text("This Order is already in your queue. End your turn.");
    if (w.settlement || w.finalSubmission || w.declineSubmission) throw new Error("The active Cafe Order is already settling.");
    if (w.held) throw new Error("This Order already waited and it is its turn: do it now.");
    const from = w.handle.order.parentThreadId;
    if (from && (asked.has(from) || (delegations.has(from) && !delegations.get(from)!.closed))) throw new Error("This question comes from the work you are waiting for: answer it now.");
    if (w.ownThreads.size) throw new Error("You already asked others for this Order, so it has started: finish it.");
    if (!underWay()) throw new Error("Nothing you delegated or asked for is unfinished, so there is nothing to wait for: do it now.");
    try {
      await w.handle.hold(note);
    } catch (error) {
      // A lost receipt: the asker may already read "queued", so it waits. Its start marker corrects either case.
      if (finalReplyWasRejected(error) || (error as { code?: string }).code === "queue_unsupported") throw error;
    }
    w.putOff = true;
    const { deadlineMs, createdAt } = w.handle.order;
    return text(`Queued. Cafe gives you this Order again when the work you handed out is finished; do nothing for it before that. End your turn.${deadlineMs === undefined ? "" : ` Its asker set a deadline (${new Date(createdAt + deadlineMs).toISOString()}); it fails if its turn has not come by then.`}`);
  }

  pi.registerTool(strictCafeTool({
    name: "cafe_reply",
    label: "cafe reply",
    description: "Send interim progress for the active Cafe Order. Use finalResult to submit the active Order's final result (a person or an Agent asked it). Provide both reportThreadId and reportOrderId to report to whoever asked after their Order closed. Set resultPending when this run has no result yet and you will send one with a report. Use queue to put the active Order off until the work you already have under way is finished.",
    parameters: objectParams({
      text: Type.String(),
      finalResult: Type.Optional(Type.Boolean({ description: "Submit the final result for the Order this Agent is handling now (always that Order; or, after a delegated task finished, report it to whoever asked)." })),
      resultPending: Type.Optional(Type.Boolean({ description: "With finalResult: mark this Order's result pending. Only when you can send a later report with both original identifiers." })),
      queue: Type.Optional(Type.Boolean({ description: "Put the active Order back in your queue instead of answering it: it is a new, unrelated request and work you delegated or asked for is unfinished. text tells the asker what it waits behind. Cafe gives you the Order again when that work is finished." })),
      reportThreadId: Type.Optional(Type.String({ description: "Original Thread for a result report." })),
      reportOrderId: Type.Optional(Type.String({ description: "Original Order for a result report." })),
      // #209: interim progress on another Order this agent holds, not only the active one.
      threadId: Type.Optional(Type.String({ description: "Reply to this Thread's open Order instead of the active one." })),
      orderId: Type.Optional(Type.String({ description: "With threadId: the exact Order to reply to." })),
      attachments: Type.Optional(Type.Array(Type.String(), { description: "Local file paths to upload and attach to this interim reply." })),
    }),
    async execute(_id, params) {
      if (params.queue) return putOff(params);
      if (params.resultPending && (!params.finalResult || params.reportThreadId !== undefined || params.reportOrderId !== undefined)) {
        throw new Error("Marking a result pending requires finalResult for the active Order.");
      }
      // Both original IDs select an explicit report, even while a different Order is active.
      if (params.reportOrderId !== undefined || (params.reportThreadId !== undefined && !params.finalResult)) {
        if (!params.reportThreadId || !params.reportOrderId || params.threadId !== undefined || params.orderId !== undefined ||
            params.attachments !== undefined || params.resultPending !== undefined) {
          throw new Error("A result report requires both original identifiers and text only.");
        }
        return reportResult(params.reportThreadId, params.reportOrderId, params);
      }
      if (params.finalResult) {
        const w = current;
        if (w?.settlement || w?.declineSubmission) throw new Error("The active Cafe Order is already settling.");
        if (params.resultPending && (!w?.seen || w.frozen || w.declined)) {
          throw new Error("Marking a result pending requires an active Cafe Order.");
        }
        // #120/#197 rev.4: after a delegated child's close wake there is no active Order (the parent
        // already closed and `current` is clear). Report through the idempotent explicit path instead
        // of failing — but only when the binding matches the child that actually woke us (staleness
        // guard), so a report never lands on the wrong Thread.
        if (!w?.seen || w.frozen || w.declined) {
          const selected = params.reportThreadId ? delegationFor(params.reportThreadId) : undefined;
          const legacy = activeRun === undefined && !lastInjectedParent ? delegationFor(lastDelegationWake ?? "") : undefined;
          const parent = selected ? { threadId: selected.parentThreadId, orderId: selected.parentOrderId }
            : params.reportThreadId ? undefined
            : activeReportParent ?? (activeRun === undefined ? lastInjectedParent ?? (legacy && { threadId: legacy.parentThreadId, orderId: legacy.parentOrderId }) : undefined);
          if (parent) {
            if ((params.threadId && params.threadId !== parent.threadId) || (params.orderId && params.orderId !== parent.orderId)) {
              throw new Error(`This wake is for ${parent.threadId} / ${parent.orderId}. To report on a different Order, use both reportThreadId and reportOrderId.`);
            }
            return reportResult(parent.threadId, parent.orderId, params);
          }
          const named = cancelledFor(params.orderId, params.threadId);
          if (named) throw cancelledError(named);
          throw new Error("No active Cafe Order to finalize, and no delegated task to report. To report to an earlier asker, pass reportThreadId and reportOrderId.");
        }
        const { threadId, orderId } = w.handle.order;
        // v4-22: a delegated task of ANOTHER (closed) Order woke this session after the active Order
        // arrived. Which one does this result finish? Refuse rather than finalize the wrong Order.
        if (activeReportParent && activeReportParent.orderId !== orderId) {
          throw new Error(`Two Orders could take this result. To report the delegated task, use cafe_reply({ reportThreadId: "${activeReportParent.threadId}", reportOrderId: "${activeReportParent.orderId}", text }). To answer the active Order (${orderId}), call cafe_reply({ finalResult: true, text }) after reporting, or just end your turn with the answer.`);
        }
        // v4-29 (r55 live): a final result names only the active Order. Naming another Thread used to
        // finalize the active Order with the other Order's answer.
        if ((params.threadId && params.threadId !== threadId) || (params.orderId && params.orderId !== orderId)) {
          const named = cancelledFor(params.orderId, params.threadId);
          if (named) throw cancelledError(named);
          throw new Error(`A final result always answers the Order you are handling now (thread ${threadId}, order ${orderId}); call cafe_reply({ finalResult: true, text }) without threadId, or end your turn with the answer. To report to an earlier Order that already closed, use reportThreadId and reportOrderId.`);
        }
        if (w.finalSubmission && !(params.resultPending && w.unconfirmedDefer === params.text)) {
          throw new Error("The final reply was already submitted or is in progress.");
        }
        if (params.reportThreadId !== undefined || params.reportOrderId !== undefined || params.attachments?.length || !params.text.trim() || params.text.length > 12_000) {
          throw new Error("A final result uses the active Order's identifiers and requires text only, up to 12000 characters.");
        }
        const c = requireClient();
        const retryingUnconfirmed = !!params.resultPending && w.unconfirmedDefer === params.text;
        delete w.unconfirmedDefer;
        const submission = params.resultPending
          ? c.defer({ threadId, orderId, text: params.text })
          : w.handle.reply(params.text, true);
        w.finalSubmission = submission.then(() => true, (error) => retryingUnconfirmed || !finalReplyWasRejected(error));
        try {
          await submission;
          rememberFinished(finishedOrder(w.handle.order));
        } catch (error) {
          if (finalReplyWasRejected(error)) {
            // The retry's rejection says nothing about the earlier request whose receipt was lost.
            if (retryingUnconfirmed) w.unconfirmedDefer = params.text;
            else delete w.finalSubmission;
            throw error;
          }
          if (params.resultPending) {
            w.unconfirmedDefer = params.text;
            return text(`Cafe could not confirm that the result was marked pending. Retry once with the same text, or check Thread ${threadId} for Order ${orderId}.`);
          }
          return text(`Cafe could not confirm the final reply. Check Thread ${threadId} for Order ${orderId} before retrying; if the reply landed, nothing more is needed.`);
        }
        if (params.resultPending) return text(`Result marked pending. When ready, report with reportThreadId=${threadId} and reportOrderId=${orderId}.`);
        // v4-22 / #348: the final reply IS the answer, whoever asked; no report repeats it. Delegated work
        // that finishes after it is reported on its own wake, and the task waits for that report.
        return text("Final reply sent.");
      }
      // #209: an explicit (threadId, orderId) targets another Order this agent holds.
      if (params.threadId || params.orderId) {
        if (!params.threadId || !params.orderId) throw new Error("threadId and orderId must be given together");
        const attachments: Attachment[] = [];
        for (const path of params.attachments ?? []) attachments.push(await uploadAttachment(path));
        await requireClient().replyToOrder(params.threadId, params.orderId, params.text, { final: false, attachments });
        return text("Interim reply sent to the other Order.");
      }
      const w = current;
      if (!w) throw new Error("no cafe Order in progress");
      const attachments: Attachment[] = [];
      for (const path of params.attachments ?? []) attachments.push(await uploadAttachment(path));
      await w.handle.reply(params.text, false, attachments);
      w.interims.push(params.text);
      return text(attachments.length ? `Interim reply sent with ${attachments.length} attachment(s).` : "Interim reply sent.");
    },
  }));

  pi.registerTool(strictCafeTool({
    name: "cafe_decline",
    label: "cafe decline",
    description: "Decline the cafe Order you are currently working on because it is not your responsibility. The router may try another agent.",
    promptGuidelines: ["Use cafe_decline when a cafe-order message is outside your scope instead of guessing an answer."],
    parameters: objectParams({ reason: Type.String() }),
    async execute(_id, params) {
      const w = current;
      if (!w) throw new Error("no cafe Order in progress");
      if (w.declined || w.settlement || w.finalSubmission || w.declineSubmission) throw new Error("The active Cafe Order is already settling.");
      w.declineSubmission = w.handle.decline(params.reason);
      await w.declineSubmission.catch((error) => {
        if (finalReplyWasRejected(error)) delete w.declineSubmission;
        throw error;
      });
      return text("Declined. Stop working on this Order.");
    },
  }));
}
