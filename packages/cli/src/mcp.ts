import { uploadAttachment } from "@cafe/protocol/artifacts";
import type { OrderResultReply } from "@cafe/protocol/client";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { cancelWaitingLines, orderReplyView, type AgentRecord, type Attachment, type CancelResult, type OrderFailurePreview, type ThreadMeta } from "@cafe/protocol";
import { callerCredentialTransport } from "@cafe/protocol/urls";
import { protocolMismatch } from "@cafe/protocol/version";
import { awaitingReport as sharedAwaitingReport, followOrder, linkedTaskEvidenceLines, stepReportGrace, type LinkedTaskEvidence } from "@cafe/protocol/order-wait";
import type { DaemonRequest } from "./daemon-http.ts";
import { failureGapNote, failureNote, unseenFailures } from "./order-failures.ts";
import { orderWaitHttpError } from "./errors.ts";

/** Below Claude Code's 2-minute auto-background and Codex's 300 s tool timeout (v3-1 Q77). */
export const MAX_WAIT_S = 100;
const LATEST_PROTOCOL = "2025-06-18";

export interface McpOptions {
  /** `http://host:port` of the local Daemon. */
  base: string;
  request?: DaemonRequest;
  token?: string;
  /** Stable human owner capability for this stdio MCP client. */
  ownerKey?: string;
  /** The CLI's order-owner key, so a Thread a person started from the CLI can be reported from MCP (#197). */
  orderOwnerKey?: string;
  /** Local operator credential; enables cafe_reply. */
  operatorKey?: string;
  /** Start the local Daemon if needed; called before the first tool runs. */
  ensure?: () => Promise<void>;
  /** Customer name shown to others; default: the MCP client's name (e.g. claude-code, codex-mcp-client). */
  as?: string;
  version: string;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  /** Cap on wait_seconds (tests use small values). */
  maxWaitS?: number;
}

const TOOLS = [
  {
    name: "cafe_agents",
    description: "List the agents (Baristas) on the cafe network and what each one is responsible for.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "cafe_ask",
    description:
      "Ask the cafe agent network a question. cafe routes it to the agent best placed to answer (or to `to`). " +
      `Waits up to wait_seconds (max ${MAX_WAIT_S}) for the answer. Returns threadId and orderId; pass both to cafe_wait for the same question. ` +
      "Pass threadId to ask a follow-up in an earlier conversation (it goes to whoever answered there).",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question or task, self-contained." },
        to: { type: "string", description: "Explicit address (name, name@host, name#n@host); skips routing." },
        broadcast: { type: "boolean", description: "Ask every eligible agent. Only when the person explicitly wants everyone; normal questions use routing." },
        threadId: { type: "string", description: "Continue this conversation (follow-up)." },
        parent_order_id: { type: "string", description: "The exact parent Order to link; the ID identifies work but grants no authority. Human-owned work requires the verified original owner." },
        parent_thread_id: { type: "string", description: "The Thread holding parent_order_id (needed when it is no longer in memory)." },
        escalate: { type: "boolean", description: "With parent_order_id: a registered Barista that received the parent Order can ask its sender a clarifying question. Standalone cafe mcp/cafe ask has no Barista identity." },
        channel: { type: "string", description: "Message scope (default: the agent's home channel, else default)." },
        collect: { type: "string", enum: ["any", "all"], description: "any: first answer wins; all: wait for every target or the deadline." },
        attachments: { type: "array", items: { type: "string" }, description: "Local file paths to attach; this MCP server reads and uploads them." },
        wait_seconds: { type: "number", description: `How long to wait for the answer (default and max ${MAX_WAIT_S}).` },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "cafe_wait",
    description: "Keep waiting for a question asked with cafe_ask. Use its returned threadId and orderId to follow the same question.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        orderId: { type: "string", description: "A specific question in the thread (default: the latest one)." },
        wait_seconds: { type: "number", description: `Default and max ${MAX_WAIT_S}.` },
      },
      required: ["threadId"],
      additionalProperties: false,
    },
  },
  {
    name: "cafe_cancel",
    description: "Cancel a question you asked that is still being worked on.",
    inputSchema: { type: "object", properties: { threadId: { type: "string" }, orderId: { type: "string" } }, required: ["threadId"], additionalProperties: false },
  },
  {
    name: "cafe_reply",
    description:
      "Submit an operator override on an open cafe Order, attributed to a named target Barista; this is not an authenticated Barista peer reply. Attachments are local paths this server uploads.",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        orderId: { type: "string", description: "The exact Order to override (default: resolve the current one once)." },
        agent: { type: "string", description: "The target Barista's address (name@host)." },
        text: { type: "string" },
        attachments: { type: "array", items: { type: "string" }, description: "Local file paths to attach." },
        final: { type: "boolean", description: "Default true; false sends an interim reply and keeps the Order open." },
        reportThreadId: { type: "string", description: "Write a result back to this Thread's Order (human owner report) instead of an operator override." },
        reportOrderId: { type: "string", description: "The exact closed Order to report the result for (with reportThreadId)." },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
];

class ToolError extends Error {}

/**
 * `cafe mcp`: cafe as an MCP server over stdio (newline-delimited JSON-RPC 2.0), so Claude Code, Codex or any
 * MCP client can be a Customer without the skill (v3-1 Q77). Talks to the local Daemon's HTTP API.
 */
export function runMcp(opts: McpOptions): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;
  const maxWait = Math.min(opts.maxWaitS ?? MAX_WAIT_S, MAX_WAIT_S);
  let customer = opts.as;
  const ownerKey = opts.ownerKey ?? randomBytes(32).toString("hex");
  let ensured: Promise<void> | undefined;
  const request: DaemonRequest = opts.request ?? ((path, init) => fetch(`${opts.base}${path}`, { ...init, redirect: "error" }));

  const headers = (owner = false, operator = false): Record<string, string> => ({
    "content-type": "application/json",
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    ...(owner ? { "x-cafe-order-owner": ownerKey } : {}),
    ...(operator && opts.operatorKey ? { "x-cafe-operator-key": opts.operatorKey } : {}),
  });
  const api = async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    ensured ??= (opts.ensure?.() ?? Promise.resolve()).catch((e) => {
      ensured = undefined;
      throw e;
    });
    await ensured;
    const owner = path === "/api/orders" || path.endsWith("/cancel");
    const operator = /^\/api\/threads\/[^/]+(?:\/orders\/[^/]+)?\/reply$/.test(path);
    if (!opts.request && (owner || operator) && callerCredentialTransport(opts.base) === "remote-plaintext") {
      throw new ToolError("tls_required: caller credentials require loopback HTTP or the configured verified HTTPS endpoint");
    }
    const allHeaders = new Headers(headers(owner, operator));
    new Headers(init.headers).forEach((value, name) => allHeaders.set(name, value));
    const res = await request(path, { ...init, headers: allHeaders });
    const body = (await res.json().catch(() => ({}))) as any;
    if (!res.ok) {
      let message = `${body.error ?? res.status}: ${body.message ?? ""}`.trim();
      if (path === "/api/orders" && typeof init.body === "string") {
        let request: Record<string, unknown> = {};
        try {
          request = JSON.parse(init.body) as Record<string, unknown>;
        } catch {}
        if (message.startsWith("not_owner:")) {
          message += ". This MCP process has no registered Barista identity. Linked work on an agent-origin parent requires its registered Barista runtime; for a human-origin parent, use its verified original owner client. The exact Order ID alone grants no authority.";
        } else if (request.escalate === true && message.startsWith("not_a_target:")) {
          message += ". This cafe MCP process has no registered Barista identity; use the registered Agent tools in its Pi or OMP runtime.";
        }
      }
      throw new ToolError(message);
    }
    return body as T;
  };

  const send = (msg: unknown) => output.write(`${JSON.stringify(msg)}\n`);

  /** Attachments are local paths: the MCP server is local, so it reads and uploads them. */
  const upload = async (file: string): Promise<Attachment> => {
    await api("/api/health");
    try {
      return await uploadAttachment(request, file, { token: opts.token, missing: (f) => `attachment not found: ${f}` });
    } catch (error) {
      throw new ToolError((error as Error).message);
    }
  };

  /** Follow one Order over SSE until it closes or `seconds` pass. */
  const REPORT_POLL_MS = Number(process.env.CAFE_TEST_REPORT_POLL_MS) || 3000;
  // v4-22 rev.3: once the delegated work has finished, wait at most this long for the report (the
  // CLI's --report-wait default); a front door that never reports must not hold the whole budget.
  const REPORT_GRACE_MS = Number(process.env.CAFE_TEST_REPORT_GRACE_MS) || 120_000;
  const waitOrder = async (threadId: string, orderId: string, seconds: number) => {
    const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a.address]));
    const who = (id?: string) => (id ? (agents.get(id) ?? id) : "?");
    const replies: { eventId?: string; from: string; text: string; final: boolean; source?: string; resultPending?: true }[] = [];
    const notes: string[] = [];
    const seenFinals = new Set<string>();
    let evidencePartial = false;
    let replayEvidence = false;
    const streamedFailureIds = new Set<string>();
    let status: string | undefined;
    let received = false;
    let sawCreation = false;
    let unverifiedRelay: string | undefined;
    const ctrl = new AbortController();
    const deadline = Date.now() + Math.max(0, seconds) * 1000;
    const timer = setTimeout(() => ctrl.abort(), Math.max(0, seconds) * 1000);
    try {
      // Round 97 (#319 v13 §3.6): the shared follower — the #258 stop race (the budget timer stops it
      // even when undici ignores the abort) and a resume after a daemon restart within the budget.
      const events = followOrder({
        orderId,
        signal: ctrl.signal,
        onEvidencePartial: () => { evidencePartial = true; },
        open: async (after, signal) => {
          const res = await request(`/api/threads/${encodeURIComponent(threadId)}/stream?orderId=${encodeURIComponent(orderId)}&waitEvidence=1${after ? `&after=${encodeURIComponent(after)}` : ""}`, { headers: headers(), signal });
          if (!res.ok || !res.body) throw await orderWaitHttpError(res, `cannot follow thread ${threadId}`);
          replayEvidence = res.headers?.get("x-cafe-wait-evidence") === "1";
          const relay = replayEvidence ? res.headers.get("x-cafe-wait-unverified-relay") : undefined;
          if (relay) unverifiedRelay ??= Buffer.from(relay, "base64url").toString("utf8");
          return res;
        },
      });
      for await (const env of events) {
        if (env.orderId !== orderId) continue;
        const e = env.event;
        const reply = orderReplyView(e);
        if (e.type === "order.created" || e.type === "order.replaced") {
          sawCreation = true;
          const { order } = e;
          if (order.origin === "agent" && order.provenanceVerified !== true) {
            unverifiedRelay = order.via?.address ?? order.from.address;
          }
        } else if (e.type === "order.acked") received = true;
        else if (reply) {
          if (reply.final && env.eventId) {
            if (seenFinals.has(env.eventId)) continue;
            seenFinals.add(env.eventId);
          }
          replies.push({ eventId: env.eventId, from: who(reply.agentId), text: reply.text, final: reply.final,
            ...(reply.source ? { source: reply.source } : {}), ...(reply.resultPending ? { resultPending: true } : {}) });
        }
        else if (e.type === "order.declined" || e.type === "order.failed") {
          notes.push(failureNote(e, who));
          streamedFailureIds.add(env.eventId);
        } else if (e.type === "order.cancelled") notes.push(`cancelled by ${e.by}`);
        else if (e.type === "order.closed") status = e.status;
      }
    } catch (err) {
      if (!ctrl.signal.aborted) throw err;
    } finally {
      clearTimeout(timer);
      ctrl.abort();
    }
    const readResult = () => api<{
      taskStatus?: ThreadMeta["taskStatus"];
      reports: { agentId: string; text: string }[];
      replies?: OrderResultReply[];
      order?: { unverifiedRelay?: string };
      resultPending?: true;
      evidencePartial?: true;
    } & LinkedTaskEvidence & OrderFailurePreview>(
      `/api/threads/${encodeURIComponent(threadId)}/result?orderId=${encodeURIComponent(orderId)}`,
    ).catch(() => undefined);
    // #120: a front door closes its Order once it has delegated; the answer the caller wants is the
    // result report that follows. Wait for it within the same wait budget.
    const exact = status || (!sawCreation && !replayEvidence) ? await readResult() : undefined;
    let result = status ? exact : undefined;
    // The shared rule (`@cafe/protocol/order-wait`); MCP does not list linked children, so it decides
    // from the task status alone.
    const awaitingReport = () => sharedAwaitingReport({ status, reports: result?.reports.length ?? 0, taskStatus: result?.taskStatus, pendingChildren: 0 });
    let finishedAt: number | undefined;
    while (awaitingReport() && Date.now() + REPORT_POLL_MS <= deadline) {
      const grace = stepReportGrace(finishedAt, result?.taskStatus === "awaiting_report", Date.now(), REPORT_GRACE_MS);
      finishedAt = grace.since;
      if (grace.expired) break;
      await new Promise((r) => setTimeout(r, REPORT_POLL_MS));
      result = (await readResult()) ?? result;
    }
    // Exact close can be replayed without its old replies when the Thread's SSE page is full.
    const streamedReplyIds = new Set(replies.map((r) => r.eventId));
    const streamedFinal = replies.some((reply) => reply.final);
    for (const r of result?.replies ?? []) {
      if (r.eventId ? streamedReplyIds.has(r.eventId) : streamedFinal) continue;
      replies.push({ from: r.address ?? who(r.agentId), text: r.text, final: true, source: r.source });
    }
    unverifiedRelay ??= exact?.order?.unverifiedRelay;
    const lines = [`threadId: ${threadId}`, `orderId: ${orderId}`, `status: ${status ?? (received ? "received" : "still working")}`];
    if (unverifiedRelay) lines.push(`claimed relay (unverified): ${unverifiedRelay}`);
    for (const r of replies) lines.push("", `## ${r.source === "operator" ? `operator override for ${r.from}` : r.from}${r.final ? "" : " (progress)"}`, r.text);
    for (const r of result?.reports ?? []) lines.push("", `## ${who(r.agentId)} (result report)`, r.text);
    for (const failure of unseenFailures(result?.failures, streamedFailureIds)) notes.push(failureNote(failure, who));
    const partial = failureGapNote(result?.failuresPartial);
    if (partial) notes.push(partial);
    notes.push(...linkedTaskEvidenceLines(result));
    if (notes.length) lines.push("", ...notes);
    evidencePartial ||= result?.evidencePartial === true;
    if (evidencePartial) lines.push("", `Some Order evidence was not shown. Check the exact result with cafe thread ${threadId} --order ${orderId}.`);
    const waitInstruction = `Call cafe_wait with threadId "${threadId}" and orderId "${orderId}"`;
    if (!status) {
      const progress = replies.some((reply) => reply.final && !reply.resultPending) ? "An answer arrived; this Order is still open."
        : replies.some((reply) => reply.resultPending) ? "A member has no result yet; this Order is still open."
        : evidencePartial ? "The Order is still open and some earlier replies could not be shown." : "Not answered yet.";
      lines.push("", `${progress} ${waitInstruction} to keep waiting, or cafe_cancel with the same IDs to give up.`);
    }
    else if (result?.resultPending) {
      lines.push("", `The member has no result yet and can report it later. ${waitInstruction} to check.`);
    }
    else if (awaitingReport()) {
      // v4-22 rev.3: the delegated work is finished; only the front door's report is missing.
      const progress = result?.taskStatus === "awaiting_report"
        ? "The delegated work finished, but its result report is not in yet."
        : "The work was delegated and is still running; its result report is not in yet.";
      lines.push("", `${progress} ${waitInstruction} to get it.`);
    }
    else if (status === "done") lines.push("", `Ask a follow-up with cafe_ask and threadId "${threadId}".`);
    return { text: lines.join("\n"), isError: !!status && status !== "done" };
  };

  const seconds = (v: unknown) => (typeof v === "number" && v >= 0 ? Math.min(v, maxWait) : maxWait);
  const str = (v: unknown, name: string, required = false): string | undefined => {
    if (v === undefined || v === null || v === "") {
      if (required) throw new ToolError(`${name} is required`);
      return undefined;
    }
    if (typeof v !== "string") throw new ToolError(`${name} must be a string`);
    return v;
  };

  const callTool = async (name: string, args: Record<string, unknown>): Promise<{ text: string; isError?: boolean }> => {
    switch (name) {
      case "cafe_agents": {
        const list = (await api<AgentRecord[]>("/api/agents")).filter((a) => a.role === "barista").sort((a, b) => a.address.localeCompare(b.address));
        const lines = list.map((a) => `- ${a.address} (${a.status})${a.description ? `: ${a.description}` : ""}${a.tags.length ? ` [${a.tags.join(", ")}]` : ""}`);
        return { text: lines.join("\n") || "No agents are registered on the cafe network." };
      }
      case "cafe_ask": {
        const body = str(args.question, "question", true)!;
        const to = str(args.to, "to");
        const channel = str(args.channel, "channel");
        // Protocol 2 (#319 v10 B1): MCP is HTTP-only, so it checks /api/health itself and refuses
        // a daemon on another protocol BEFORE creating an Order. The server outlives daemon
        // restarts, so the one check runs per ask (it replaced one health read per ask).
        const h = await api<{ host: string; version?: string; protocolVersion?: number }>("/api/health").catch(() => undefined);
        const mismatch = h && protocolMismatch(h);
        if (mismatch) throw new ToolError(mismatch);
        const files = Array.isArray(args.attachments) ? args.attachments.map((f) => str(f, "attachment", true)!) : [];
        const attachments: Attachment[] = [];
        for (const file of files) attachments.push(await upload(file));
        if (!opts.request && callerCredentialTransport(opts.base) === "remote-plaintext") throw new ToolError("remote orders require HTTPS");
        const res = await api<{ threadId: string; orderId: string; decision: { reason: string; targets: string[]; failure?: string; router?: string } }>("/api/orders", {
          method: "POST",
          headers: { "x-cafe-order-owner": ownerKey },
          redirect: "error",
          body: JSON.stringify({
            body,
            to,
            broadcast: args.broadcast === true || undefined,
            threadId: str(args.threadId, "threadId"),
            ...(str(args.parent_order_id, "parent_order_id") ? { parentOrderId: str(args.parent_order_id, "parent_order_id") } : {}),
            ...(str(args.parent_thread_id, "parent_thread_id") ? { parentThreadId: str(args.parent_thread_id, "parent_thread_id") } : {}),
            ...(args.escalate === true ? { escalate: true } : {}),
            ...(channel ? { channel } : {}),
            collect: args.collect === "any" || args.collect === "all" ? args.collect : undefined,
            as: customer ?? "mcp",
            origin: "agent",
            ...(process.env.CAFE_VIA ? { via: { address: process.env.CAFE_VIA } } : {}),
            ...(attachments.length ? { attachments } : {}),
          }),
        });
        if (res.decision?.targets?.length === 0) {
          // An immediate routing failure (offline parent, empty channel) is not "sent, replies will come".
          return { text: `Not delivered${res.decision.failure ? ` (${res.decision.failure})` : ""}: ${res.decision.reason}`, isError: true };
        }
        return waitOrder(res.threadId, res.orderId, seconds(args.wait_seconds));
      }
      case "cafe_wait": {
        const threadId = str(args.threadId, "threadId", true)!;
        const orderId = str(args.orderId, "orderId") ?? (await api<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(threadId)}`)).meta.orderId;
        return waitOrder(threadId, orderId, seconds(args.wait_seconds));
      }
      case "cafe_cancel": {
        const threadId = str(args.threadId, "threadId", true)!;
        if (callerCredentialTransport(opts.base) !== "loopback") {
          if (!opts.request) throw new ToolError("remote cancellation requires the pinned Root TLS endpoint");
          const health = await api<{ features?: string[] }>("/api/health");
          if (!health.features?.includes("caller-auth-v1")) throw new ToolError("the Root does not yet support authenticated remote cancellation");
        }
        const orderId = str(args.orderId, "orderId") ?? (await api<{ meta: ThreadMeta }>(`/api/threads/${encodeURIComponent(threadId)}`)).meta.orderId;
        const result = await api<CancelResult>(`/api/threads/${encodeURIComponent(threadId)}/orders/${encodeURIComponent(orderId)}/cancel`, {
          method: "POST",
          headers: { "x-cafe-order-owner": ownerKey },
          redirect: "error",
        });
        return { text: [`cancelled ${threadId}`, ...cancelWaitingLines(result ?? {})].join("\n") };
      }
      case "cafe_reply": {
        const text = str(args.text, "text", true)!;
        // #197: reportThreadId + reportOrderId write a human-owner result back to a closed human Order,
        // the MCP counterpart of the extension's cafe_reply(finalResult). It uses the CLI's order-owner
        // key so a Thread a person started from the CLI can be reported from here.
        const reportThreadId = str(args.reportThreadId, "reportThreadId");
        const reportOrderId = str(args.reportOrderId, "reportOrderId");
        if (reportThreadId || reportOrderId) {
          if (!reportThreadId || !reportOrderId) throw new ToolError("reportThreadId and reportOrderId must be given together");
          if (!opts.orderOwnerKey) throw new ToolError("reporting needs the local Order-owner key; run `cafe mcp` on the Order-owning Host");
          if (callerCredentialTransport(opts.base) !== "loopback") throw new ToolError("reports must run on the Order-owning Host");
          const res = await api<{ reported?: boolean }>(`/api/threads/${encodeURIComponent(reportThreadId)}/orders/${encodeURIComponent(reportOrderId)}/report`, {
            method: "POST",
            headers: { "x-cafe-order-owner": opts.orderOwnerKey },
            redirect: "error",
            body: JSON.stringify({ text }),
          });
          return { text: `result reported for Order ${reportOrderId}${res.reported === false ? " (already recorded)" : ""}` };
        }
        if (!opts.operatorKey) throw new ToolError("cafe_reply is disabled; restart `cafe mcp --operator` on the Order-owning Host");
        const threadId = str(args.threadId, "threadId", true)!;
        const agent = str(args.agent, "agent", true)!;
        if (callerCredentialTransport(opts.base) !== "loopback") throw new ToolError("operator replies must run on the Order-owning Host");
        const thread = encodeURIComponent(threadId);
        const orderId = str(args.orderId, "orderId") ?? (await api<{ meta: ThreadMeta }>(`/api/threads/${thread}`)).meta.orderId;
        if (!orderId) throw new ToolError("an exact Order ID is required");
        const files = Array.isArray(args.attachments) ? args.attachments.map((f) => str(f, "attachment", true)!) : [];
        const attachments: Attachment[] = [];
        for (const file of files) attachments.push(await upload(file));
        await api(`/api/threads/${thread}/orders/${encodeURIComponent(orderId)}/reply`, {
          method: "POST",
          body: JSON.stringify({ agent, text, final: args.final !== false, ...(attachments.length ? { attachments } : {}) }),
        });
        return { text: `operator override recorded for ${threadId}${attachments.length ? ` with ${attachments.length} attachment(s)` : ""}` };
      }
      default:
        throw new ToolError(`unknown tool ${name}`);
    }
  };

  const handle = async (msg: any) => {
    const reply = (result: unknown) => send({ jsonrpc: "2.0", id: msg.id, result });
    const fail = (code: number, message: string) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
    switch (msg.method) {
      case "initialize": {
        const client = String(msg.params?.clientInfo?.name ?? "").replace(/[^a-zA-Z0-9_.-]/g, "-").replace(/^-+|-+$/g, "");
        customer ??= client || "mcp";
        return reply({
          protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : LATEST_PROTOCOL,
          capabilities: { tools: {} },
          serverInfo: { name: "cafe", version: opts.version },
          instructions:
            "cafe routes questions to other agents on the user's machines. This MCP server acts as a Customer and has no registered Barista identity. " +
            "Use cafe_agents to see who is there, cafe_ask to ask, and cafe_wait when an answer takes longer than one call. " +
            "Exact parent Order IDs identify work but do not grant authority: link human-owned work only from its verified original owner, and use the registered Agent tools in Pi or OMP for Barista escalation.",
        });
      }
      case "ping":
        return reply({});
      case "tools/list":
        return reply({ tools: opts.operatorKey ? TOOLS : TOOLS.filter((tool) => tool.name !== "cafe_reply") });
      case "tools/call": {
        try {
          const r = await callTool(String(msg.params?.name), (msg.params?.arguments ?? {}) as Record<string, unknown>);
          return reply({ content: [{ type: "text", text: r.text }], ...(r.isError ? { isError: true } : {}) });
        } catch (err) {
          const text = err instanceof ToolError ? err.message : `cafe: ${(err as Error).message}`;
          return reply({ content: [{ type: "text", text }], isError: true });
        }
      }
      default:
        if (msg.id !== undefined) return fail(-32601, `method not found: ${msg.method}`);
    }
  };

  return new Promise((resolve) => {
    const rl = createInterface({ input });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      }
      // Requests run concurrently: a long cafe_ask must not block ping or tools/list.
      void handle(msg).catch((err) => msg.id !== undefined && send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: (err as Error).message } }));
    });
    rl.on("close", () => resolve());
  });
}

/** Commands that register `cafe mcp` with Claude Code / Codex (user scope). */
export function mcpInstallCommands(command: string[]): Record<"claude" | "codex", string[]> {
  return {
    claude: ["claude", "mcp", "add", "--scope", "user", "cafe", "--", ...command],
    codex: ["codex", "mcp", "add", "cafe", "--", ...command],
  };
}

/**
 * r53: re-running `cafe mcp install` (after a Node upgrade or a moved repo, as the README says) must
 * replace the entry. Claude Code refuses `mcp add` for an existing name, so remove ours first.
 */
export function mcpRemoveCommand(client: "claude" | "codex"): string[] | undefined {
  return client === "claude" ? ["claude", "mcp", "remove", "--scope", "user", "cafe"] : undefined;
}
/** How to read the existing entry before replacing it (only ours is replaced). */
export function mcpGetCommand(client: "claude" | "codex"): string[] | undefined {
  return client === "claude" ? ["claude", "mcp", "get", "cafe"] : undefined;
}

/** Runs one client's registration; an "already exists" refusal is retried once after removing the old entry. */
export function runMcpInstall(
  client: "claude" | "codex",
  cmd: string[],
  run: (argv: string[]) => { error?: Error; status: number | null; stdout?: string; stderr?: string },
): string {
  const tail = (r: { stdout?: string; stderr?: string }) => (r.stderr || r.stdout || "").trim().split("\n").at(-1) ?? "";
  const r = run(cmd);
  if (r.error) return `skipped: ${cmd[0]} not found`;
  if (r.status === 0) return "added";
  const remove = mcpRemoveCommand(client);
  const get = mcpGetCommand(client);
  if (!remove || !get || !/already exists/i.test(`${r.stderr ?? ""}${r.stdout ?? ""}`)) return `failed: ${tail(r)}`;
  // Replace only an entry cafe wrote (it runs cafe.js … mcp); a different server named cafe is the user's.
  const existing = run(get);
  const old = `${existing.stdout ?? ""}`;
  const command = old.match(/^\s*Command:\s*(.*)$/m)?.[1]?.trim();
  const args = old.match(/^\s*Args:\s*(.*)$/m)?.[1]?.trim();
  if (existing.status !== 0 || !/cafe(\.js)?\b.*\bmcp\b/.test(`${command ?? ""} ${args ?? ""}`)) {
    return "failed: an MCP server named cafe that cafe did not write already exists; remove it with `claude mcp remove --scope user cafe` if you want cafe's";
  }
  const removed = run(remove);
  if (removed.status !== 0) return `failed: ${tail(removed)}`;
  const again = run(cmd);
  if (again.status === 0) return "replaced";
  return `failed: ${tail(again)}; the previous entry was removed — restore it with: claude mcp add --scope user cafe -- ${command} ${args ?? ""}`.trimEnd();
}
