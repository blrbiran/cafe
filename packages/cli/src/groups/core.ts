import { linkedTaskEvidenceLines, type LinkedTaskEvidence } from "@cafe/protocol/order-wait";
import { clock } from "../clock.ts";
import { projectWorkState, reportedTerminalWait } from "@cafe/protocol/work-state";
import { agentAddressFormatter, channelWithoutHash, isAddressLabel, isChannelName } from "@cafe/protocol/names";
import { delegationLine } from "../delegation.ts";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startAgentNext } from "../start-next.ts";
import { Command } from "commander";
import { afterCancelEventIds, hubLink, START_AGENT_NEXT, type HubLinkInput, waitingText, cancelWaitingLines, isOpenStatus, addressOn, SUBTHREAD_REPLY_CHARS, type AgentRecord, type DaemonRecord, type OrderFailurePreview, type RoutingHint, type ThreadEnvelope, type ThreadMeta } from "@cafe/protocol";
import { CafeSseDecoder } from "@cafe/protocol/sse";
import type { InboxView } from "@cafe/protocol/views";
import { cafeHome, isNetworkToken, isTokenPlaceholder, loadConfig, patchConfig, TOKEN_REQUIREMENT } from "../../../daemon/src/config.ts";
import { makeDirectory } from "../../../daemon/src/path-errors.ts";
import { formatRoutingStats, type RoutingStats } from "../../../daemon/src/routing-stats.ts";
import { hasPreEnrollmentHistory } from "../../../daemon/src/store/hosts.ts";
import { acquireWriterLease } from "../../../daemon/src/writer-lease.ts";
import { fingerprintOf, generateHostKeyPair, hostIdFromCertificate, issuedBy, keyFingerprintOf, keyFingerprintOfPublicKey, localAddresses, sanList } from "../../../daemon/src/tls/certs.ts";
import { ensureCaAsync, readLeaf, tlsPaths, writeLeaf } from "../../../daemon/src/tls/store.ts";
import { normalizeFingerprint, parseCaFingerprint } from "../../../daemon/src/tls/trust.ts";
import { discoverTls, enrollHostFromRoot, tlsAddressOf } from "../../../daemon/src/tls/bootstrap.ts";
import { parseSavedRootAddress, ROOT_ADDRESS_REQUIREMENT, TLS_INVITE_NEXT } from "../../../daemon/src/net/addresses.ts";
import { clarificationAnswerHint, clarificationLabel, formatThreadRow, mirrorText, openQuestionsLine, stampLine, taskStopLines } from "../thread-row.ts";
import { apiErrorFields, CliError, PlainCliError, cancelLinkedWorkLines } from "../errors.ts";
import { orderCloseNote } from "../order-close-note.ts";
import { integerOption } from "../numeric-options.ts";

import { failureGapNote } from "../order-failures.ts";
import { AFTER_CANCEL, api, cancelOrder, stopTask, daemonRequest, describe, ensureDaemon, jsonOut, localOperatorKey, orderOwnerKey, out, ownDaemonRunning, rootLine, stoppedAgents, time } from "../context.ts";


/** Inspect existing local authority under the caller's lease without opening a writable Store. */
function requireFreshJoinHome(home: string): void {
  const path = join(home, "cafe.db");
  if (!existsSync(path)) return;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    if (hasPreEnrollmentHistory(db)) throw new CliError("join_requires_local_transition", "this Home already has a local identity or history; no join settings or active credentials were changed\nnext: continue using Cafe locally; keep this Home and its history intact");
  } finally { db.close(); }
}

function firstJoinLease(home: string): () => void {
  const release = acquireWriterLease(home);
  if (!release) throw new CliError("join_requires_local_transition", "this Home is still running; its active settings were not changed\nnext: finish current work, stop this Home, then retry the same invitation");
  return release;
}

/** #413: an event line of `cafe thread` with its time: a reply heading gets it at the end, a line in front. */
function pendingResultNote(threadId: string, orderId: string): string {
  return `… no result yet for Order ${orderId}; the member can report it later\nnext: cafe wait ${threadId} --order ${orderId}`;
}

function orderWaitingLines(agents: Iterable<AgentRecord>, threadId: string, orderId: string, status: ThreadMeta["status"] | undefined): string[] {
  if (!status || !isOpenStatus(status)) return [];
  const lines: string[] = [];
  for (const agent of agents) {
    const state = projectWorkState(agent, { threadId, orderId, open: true });
    if (state.kind === "waiting-input") lines.push(`Last reported: ${waitingText(agent.address, { since: state.waiting.since })}`);
  }
  return lines;
}

/** Round 92 (#319 v9 E2): the `core` commands, registered by main.ts in their original order. */
export function registerCore(program: Command): void {

const operator = program.command("operator").description("manage this Host's local operator credential");
operator
  .command("rotate")
  .description("replace the local operator key; the previous key stops working immediately")
  .option("--reset", "recover when the current key is lost; abandons the old operator authority")
  .option("-y, --yes", "confirm the reset")
  .action(async (o: { reset?: boolean; yes?: boolean }) => {
    if (o.reset && !o.yes) throw new Error("--reset abandons the current operator authority; rerun with --yes");
    await ensureDaemon();
    const headers: Record<string, string> = { "x-cafe-operator-reset": o.reset ? "1" : "0" };
    if (!o.reset) headers["x-cafe-operator-key"] = localOperatorKey();
    await api("/api/operator/rotate", { method: "POST", headers, body: JSON.stringify({}) });
    out(o.reset ? "operator key reset; the previous key no longer works" : "operator key rotated; the previous key no longer works", { rotated: true, reset: !!o.reset });
  });

program
  .command("tail")
  .description("follow routed / delivered / acked / replied / closed events across the network")
  .option("--host <host>", "only events originating on this Host")
  .option("--type <types>", "comma-separated event types, e.g. order.created,order.replied (a route known at creation is part of order.created)")
  .option("--thread <threadId>", "only this Thread")
  .option("--verbose", "include heartbeats")
  .action(async (o) => {
    await ensureDaemon();
    const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a]));
    const params = new URLSearchParams();
    if (o.host) params.set("host", o.host);
    if (o.type) params.set("type", o.type);
    if (o.thread) params.set("thread", o.thread);
    if (o.verbose) params.set("verbose", "1");
    let lastId: string | undefined;
    for (;;) {
      const headers: Record<string, string> = {};
      if (process.env.CAFE_TOKEN) headers.authorization = `Bearer ${process.env.CAFE_TOKEN}`;
      // Ask the daemon to replay what we missed after a dropped connection.
      if (lastId) headers["last-event-id"] = lastId;
      let res: Response;
      try {
        res = await daemonRequest(`/api/events?${params}`, { headers });
      } catch {
        await new Promise((r) => setTimeout(r, 800));
        continue;
      }
      if (!res.ok || !res.body) {
        // #420: only a daemon that is briefly unavailable is retried; a refusal says why and stops.
        if (res.status < 500) {
          const body = await res.json().catch(() => ({})) as { error?: string; message?: string };
          throw new Error(`cannot stream events: ${body.message ?? body.error ?? `HTTP ${res.status}`}`);
        }
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      const decoder = new CafeSseDecoder();
      for await (const chunk of res.body as any as AsyncIterable<Uint8Array>) {
        for (const { id, data, event: named } of decoder.push(chunk)) {
          if (id !== undefined) lastId = id;
          // A named frame (`gap`) is a control notice, not a Thread envelope.
          if (named !== undefined || data === undefined) continue;
          const env = JSON.parse(data) as ThreadEnvelope;
          if (jsonOut()) {
            console.log(JSON.stringify(env));
            continue;
          }
          const line = describe(env, agents);
          if (line) console.log(stampLine(line, `${time(env.at)} ${env.threadId.slice(-6)}`, " "));
        }
      }
      // The stream ended (daemon restart or network drop): reconnect with the last id.
      await new Promise((r) => setTimeout(r, 400));
    }
  });

program
  .command("cancel")
  .description("cancel an active thread you started")
  .argument("<threadId>")
  .option("--order <orderId>", "cancel this exact Order")
  .option("--operator", "cancel as the local operator (requires --order)")
  .action(async (id: string, flags: { order?: string; operator?: boolean }) => {
    if (flags.operator && !flags.order) throw new Error("--operator requires --order <orderId>");
    const result = await cancelOrder(id, flags.order, flags.operator);
    if (jsonOut()) return out("", result);
    const advice = cancelLinkedWorkLines(result.linkedWork);
    const residual = advice.length || result.notInThisDaemon?.length || result.partial;
    out([residual ? `cancelled the selected Order in ${id}; other linked work may still run` : `cancelled ${id}`,
      ...(result.cascaded ?? []).map((child) => `  cancelled linked task ${child.threadId} (${child.orderId})`),
      ...(result.notInThisDaemon ?? []).map((child) => `  linked task ${child.threadId} (${child.orderId}) runs on ${child.host}; cancel it there`),
      ...(result.partial ? ["  note: this Host could not enumerate every linked task"] : []),
      ...advice,
      ...cancelWaitingLines(result).map((line) => `  ${line}`),
    ].join("\n"), result);
  });


program
  .command("stop")
  .description("stop a whole task you started: its delegated work and anything it would start next")
  .argument("<threadId>")
  .option("--order <orderId>", "the task's Order (default: the Thread's current Order)")
  .option("--operator", "stop as the local operator")
  .action(async (id: string, flags: { order?: string; operator?: boolean }) => {
    const view = await stopTask(id, flags.order, flags.operator);
    if (jsonOut()) return out("", view);
    out(taskStopLines(id, view).join("\n"), view);
  });

program
  .command("agents")
  .description("list registered agents")
  .action(async () => {
    await ensureDaemon();
    const [list, snap, health] = await Promise.all([
      api<Array<AgentRecord & { currentThread?: string }>>("/api/agents"), api<{ daemons: DaemonRecord[] }>("/api/snapshot"), api<HubLinkInput>("/api/health"),
    ]);
    const addressOf = agentAddressFormatter(snap.daemons, list);
    const lines = list
      .sort((a, b) => a.address.localeCompare(b.address))
      // #207: show the Thread an agent is on, the same projection the Teams page uses.
      .map((a) => {
        const waiting = reportedTerminalWait(a);
        return `${a.status.padEnd(7)} ${a.role.padEnd(8)} ${runsAs(a).padEnd(12)} ${addressOf(a).padEnd(28)} ${a.description}${a.scope.length ? ` [${a.scope.join(", ")}]` : ""}${a.currentThread ? `  ▶ ${a.currentThread}` : ""}${waiting ? `\n        ⏸ ${waitingText(a.address, waiting)}` : ""}`;
      });
    // Round 164: other machines' agents come through the Root; without it, an empty list is not "no agents".
    const link = hubLink(health);
    const hub = link.kind === "offline" || link.kind === "refused"
      ? `agents on other machines are not listed: the Root is unreachable: ${rootLine(health).split("\n")[0]}\nnext: cafe root test`
      : undefined;
    if (!lines.length) {
      if (hub) return out(hub, list);
      // Round 165: right after the daemon starts, the agents it runs are still coming up; that is not "no agents".
      const workers = await api<Array<{ member?: string; dir: string; state: string; lastError?: string }>>("/api/baristas").catch(() => []);
      const coming = workers.filter((w) => w.state !== "failed");
      if (coming.length) return out(`no agent is online yet: ${coming.map((w) => w.member ?? basename(w.dir)).join(", ")} ${coming.length === 1 ? "is" : "are"} running but not registered yet\nnext: run cafe agents again in a few seconds (cafe barista list shows how they are doing)`, list);
      if (workers.length) return out(`no agents: the ${workers.length === 1 ? "agent" : `${workers.length} agents`} this daemon runs failed to start\nnext: cafe barista list`, list);
      return out(`no agents yet\nnext: ${(await startAgentNext(stoppedAgents))?.next ?? START_AGENT_NEXT}`, list);
    }
    out([...lines, ...(hub ? [hub] : [])].join("\n"), list);
  });

/** Short "what runs it" column for `cafe agents`: the agent kind (pi, omp, codex, claude, command), `·tui` when
 * someone is using it in a terminal (`·bg` when that session runs in the background with no terminal),
 * `·ro` / `·rw` for Bridges. Falls back to the mode for agents that do not report a kind. */
function runsAs(a: Pick<AgentRecord, "mode" | "agent" | "access" | "background">): string {
  if (!a.agent) return a.mode;
  return [a.agent, a.mode === "tui" ? (a.background ? "bg" : "tui") : undefined, a.access === "read-only" ? "ro" : a.access === "write" ? "rw" : undefined].filter(Boolean).join("·");
}

const printThreads = (list: ThreadMeta[], agents: Map<string, AgentRecord>, full = false) =>
  list.map((t) => {
    const row = formatThreadRow(t, agents, time);
    if (!full || !t.repliesFull) return row;
    // #123: the whole latest answer, indented under its row, so one Pull answers "what was said".
    const reply = t.replies[0];
    const withReply = reply ? `${row}\n    ↳ ${agents.get(reply.agentId)?.address ?? reply.agentId}: ${reply.text.replace(/\n/g, "\n      ")}` : row;
    // #292: the result report is the conclusion; show it apart from the last reply.
    const report = t.finalReport && t.finalReport.orderId === t.orderId ? t.finalReport : undefined;
    return report ? `${withReply}\n    ↳ ${report.address ?? agents.get(report.agentId)?.address ?? report.agentId} (result report)${report.afterCancel ? AFTER_CANCEL : ""}: ${report.text.replace(/\n/g, "\n      ")}${report.truncated ? `\n      … ${report.length} chars in all: cafe thread ${t.threadId}` : ""}` : withReply;
  }).join("\n") || "(no threads)";

program
  .command("channel")
  .description("channel-scoped views")
  .addCommand(
    new Command("list")
      .description("list channels with Thread counts and teams")
      .option("--all", "include channels hidden with `cafe channel hide`")
      .action(async (o: { all?: boolean }) => {
        await ensureDaemon();
        const list = await api<{ name: string; threads: number; teams: { team: string; host: string }[]; conflict?: boolean; hidden?: boolean }[]>(`/api/channels${o.all ? "?all=1" : ""}`);
        out(
          list
            .map(
              (c) =>
                `#${c.name.padEnd(24)} ${String(c.threads).padStart(4)} thread(s)${c.teams.length ? `  teams: ${c.teams.map((t) => `${t.team}@${t.host}`).join(", ")}` : ""}${c.conflict ? "  ⚠ more than one team uses this channel; a message without to: is ambiguous" : ""}${c.hidden ? "  (hidden)" : ""}`,
            )
            .join("\n") || "(no channels)",
          list,
        );
      }),
  )
  // #119: a mistyped channel can be hidden from the lists; nothing is renamed or deleted, and the
  // channel comes back by itself when it is used again or a team uses it.
  .addCommand(
    new Command("hide")
      .argument("<name>")
      .description("hide a channel from channel lists (its Threads stay; using it again brings it back)")
      .action(async (name: string) => {
        await ensureDaemon();
        const res = await api<{ name: string; hidden: boolean }>(`/api/channels/${encodeURIComponent(name)}/hidden`, { method: "POST", body: JSON.stringify({ hidden: true }) });
        out(`#${res.name} is hidden from channel lists. Its Threads are kept; new activity or a team using it shows it again. Undo: cafe channel unhide ${res.name}`, res);
      }),
  )
  .addCommand(
    new Command("unhide")
      .argument("<name>")
      .description("show a hidden channel in channel lists again")
      .action(async (name: string) => {
        await ensureDaemon();
        const res = await api<{ name: string; hidden: boolean }>(`/api/channels/${encodeURIComponent(name)}/hidden`, { method: "POST", body: JSON.stringify({ hidden: false }) });
        out(`#${res.name} is listed again.`, res);
      }),
  )
  .addCommand(
    new Command("threads")
      .argument("<name>")
      .option("--after <ms>", "only Threads with activity after this timestamp", integerOption(0))
      .option("--before <ms>", "only Threads with activity before this timestamp", integerOption(0))
      .option("--cursor <cursor>", "continue from the previous page's nextCursor")
      .option("--limit <n>", "Threads per page", integerOption(1), 30)
      .option("--full", "include each Thread's latest full reply (an observer's digest only previews it)")
      .action(async (name: string, o) => {
        await ensureDaemon();
        const q = new URLSearchParams({ limit: String(o.limit) });
        if (o.full) q.set("full", "1");
        if (o.after !== undefined) q.set("after", String(o.after));
        if (o.before !== undefined) q.set("before", String(o.before));
        if (o.cursor) q.set("cursor", o.cursor);
        const res = await api<{ threads: ThreadMeta[]; hasMore: boolean; exists: boolean; nextCursor?: string; channel?: string }>(`/api/channels/${encodeURIComponent(name)}/threads?${q}`);
        // #415: the daemon reads the name (`#` or not) and says which channel it was.
        if (!res.exists) return out(`channel #${res.channel ?? name}: no Threads and no team uses it`, res);
        const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a]));
        const more = res.nextCursor ? `\nOlder Threads remain. Keep your filters and add --cursor ${res.nextCursor}.`
          : res.hasMore ? "\nOlder Threads remain. Use --before to narrow the time range." : "";
        out(printThreads(res.threads, agents, !!o.full) + more, res);
      }),
  );

program
  .command("stats")
  .description("how each barista did in the last 7 days (used as a weak routing hint)")
  .action(async () => {
    await ensureDaemon();
    const { learn, hints } = await api<{ learn: boolean; hints: Record<string, RoutingHint> }>("/api/routing/hints");
    const routing = await api<RoutingStats>("/api/routing/stats");
    const rows = Object.values(hints).sort((a, b) => b.answered + b.declined - (a.answered + a.declined) || a.identity.localeCompare(b.identity));
    const lines = rows.map((h) => {
      const topics = Object.keys(h.declinedTopics).slice(0, 6).join(", ");
      return `${h.identity.padEnd(28)} answered ${String(h.answered).padStart(3)}  declined ${String(h.declined).padStart(3)}  undelivered ${String(h.failed).padStart(3)}${topics ? `  declined topics: ${topics}` : ""}`;
    });
    const footer = learn ? "" : "\n(router.learn is off: routing ignores this history)";
    out((lines.join("\n") || "(no answers or declines in the last 7 days)") + footer + `\n\n${formatRoutingStats(routing)}`, { learn, hints, routing });
  });

program
  .command("search")
  .description("find past questions and answers containing some text")
  .argument("<text...>")
  .option("--limit <n>", "max threads", integerOption(1), 20)
  .option("--channel <name>", "only search this channel")
  .action(async (words: string[], o: { limit: string; channel?: string }) => {
    const q = words.join(" ");
    const channel = o.channel ? channelWithoutHash(o.channel) : undefined;
    if (channel !== undefined && !isChannelName(channel)) {
      throw new PlainCliError("bad_request", `invalid channel '${o.channel}': channel names use a-z, 0-9, _ and -, at most 64 chars\nnext: cafe search --help`);
    }
    await ensureDaemon();
    const found = await api<{ meta: ThreadMeta; hits: { who: string; text: string; at: number }[] }[]>(`/api/search?${new URLSearchParams({ q, limit: String(o.limit), ...(channel ? { channel } : {}) })}`);
    const lines = found.flatMap((f) => [
      `${f.meta.threadId}  ${time(f.meta.createdAt)}  ${f.meta.summary.replace(/\s+/g, " ").slice(0, 70)}`,
      ...f.hits.slice(0, 3).map((h) => `    ${h.who}: ${h.text.replace(/\s+/g, " ")}`),
    ]);
    out(lines.join("\n") || `(nothing matches "${q}")`, found);
  });

program
  .command("prune")
  .description("delete finished threads and stats older than N days (shows what would go unless --yes)")
  .requiredOption("--older-than <days>", "age in days", integerOption(1))
  .option("--yes", "really delete")
  .action(async (o) => {
    await ensureDaemon();
    const r = await api<{ dryRun: boolean; threads: number; bytes: number; agentEvents: number; oldest?: number }>("/api/prune", {
      method: "POST",
      body: JSON.stringify({ olderThanDays: o.olderThan, dryRun: !o.yes }),
    });
    const what = `${r.threads} finished thread(s) (${(r.bytes / 1024).toFixed(1)} KiB${r.oldest ? `, oldest ${new Date(r.oldest).toLocaleDateString()}` : ""}) and ${r.agentEvents} stat row(s) older than ${o.olderThan} day(s)`;
    out(r.dryRun ? `would delete ${what}\nrun again with --yes to delete` : `deleted ${what}`, r);
  });

program
  .command("threads")
  .description("list recent threads")
  .option("--status <status>")
  .option("--channel <name>", "only this channel")
  .option("--limit <n>", "", integerOption(1), 30)
  .action(async (o) => {
    await ensureDaemon();
    const q = new URLSearchParams({ limit: String(o.limit), ...(o.status ? { status: o.status } : {}), ...(o.channel ? { channel: o.channel } : {}) });
    const list = await api<ThreadMeta[]>(`/api/threads?${q}`);
    const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a]));
    out(printThreads(list, agents), list);
  });

program
  .command("inbox")
  .description("questions waiting for your answer, then the conversations this client started")
  .option("--as <name>", "only conversations asked under this customer name")
  .option("--limit <n>", "conversations per page", integerOption(1), 30)
  .option("--cursor <cursor>", "continue from the previous page's nextCursor")
  .action(async (o: { as?: string; limit: number; cursor?: string }) => {
    await ensureDaemon();
    const q = new URLSearchParams({ limit: String(o.limit) });
    if (o.cursor) q.set("cursor", o.cursor);
    if (o.as) q.set("as", o.as);
    // #397: "mine" is this client's owner credential (what `cafe cancel`/`stop`/`answer` prove),
    // selected by the daemon; --as only narrows by the customer name shown to others.
    const res = await api<InboxView>(`/api/inbox?${q}`, { headers: { "x-cafe-order-owner": orderOwnerKey() } }).catch((err: unknown) => {
      if ((err as { code?: string }).code === "not_found") throw new Error("the running daemon is older than this cafe and has no inbox; run cafe daemon restart");
      throw err;
    });
    const { questions, threads } = res;
    const agents = new Map((await api<AgentRecord[]>("/api/agents").catch(() => [] as AgentRecord[])).map((a) => [a.agentId, a]));
    const asked = questions.map(({ parent, question }) =>
      `  ${time(question.createdAt)}  ${question.from.address} asks: ${question.clarification?.question ?? question.summary}\n    about: ${parent.summary} (${parent.threadId})\n    answer: ${clarificationAnswerHint(question) ?? `cafe answer ${parent.threadId} ${question.threadId} '<answer>'`}`);
    const omitted = res.questionsOmitted ? `\n  … ${res.questionsOmitted} more` : "";
    const more = res.nextCursor
      ? `\n${res.partial ? "searched the newest part of the history; " : ""}more: cafe inbox --cursor ${res.nextCursor}${o.as ? ` --as ${o.as}` : ""}`
      : "";
    out(
      [
        ...(questions.length ? [`needs your answer (${questions.length + (res.questionsOmitted ?? 0)})`, ...asked, ...(omitted ? [omitted.slice(1)] : []), ""] : []),
        "your conversations",
        printThreads(threads, agents) + more,
      ].join("\n"),
      res,
    );
  });

program
  .command("thread")
  .description("show a page of a thread's event log, or download an attachment")
  .argument("<threadId>")
  .option("--before <eventId>", "show events older than this event")
  .option("--limit <n>", "events per page", integerOption(1))
  .option("--download <attachmentId>", "download this attachment")
  .option("--children", "include linked tasks and a preview of their latest results (open a task for its full text)")
  .option("--children-cursor <threadId>", "with --children: fetch the next page of linked tasks")
  .option("--order <orderId>", "show this exact Order's replies and task result")
  .option("--out <dir>", "download directory; an existing file is never replaced", ".")
  .option("--heartbeat", "include old persisted heartbeat events (hidden by default)")
  .action(async (id: string, o) => {
    if (o.order && (o.download || o.children || o.before || o.limit !== undefined || o.heartbeat)) {
      throw new Error("--order cannot be combined with --download, --children, --before, --limit, or --heartbeat");
    }
    if (o.download) {
      const headers: Record<string, string> = {};
      if (process.env.CAFE_TOKEN) headers.authorization = `Bearer ${process.env.CAFE_TOKEN}`;
      const res = await daemonRequest(`/api/artifacts/${encodeURIComponent(o.download)}`, { headers });
      if (!res.ok) {
        const body = await res.json().catch(() => undefined);
        const { code, message } = apiErrorFields(body, "download_failed");
        throw new PlainCliError(code, `download failed: ${message || `HTTP ${res.status}`}`);
      }
      const bytes = Buffer.from(await res.arrayBuffer());
      const sha = res.headers.get("x-cafe-sha256");
      if (sha && createHash("sha256").update(bytes).digest("hex") !== sha) throw new Error("downloaded file failed its sha256 check");
      const cd = res.headers.get("content-disposition") ?? "";
      const name = (/filename="([^"]+)"/.exec(cd)?.[1] ?? `${o.download}.bin`).replace(/[/\\]/g, "_");
      const dir = resolve(o.out);
      makeDirectory(dir);
      const path = join(dir, basename(name));
      // Round 160: a download creates a file; it never replaces one (spec §3.3).
      try {
        writeFileSync(path, bytes, { flag: "wx" });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new CliError("file_exists", `file exists: ${path}; it was not replaced. Choose another --out`);
        throw err;
      }
      out(`downloaded ${path} (${bytes.length} bytes${sha ? `, sha256 ${sha}` : ""})`, { path, size: bytes.length, sha256: sha });
      return;
    }
    if (o.order) {
      const result = await api<{
        status?: ThreadMeta["status"];
        taskStatus?: ThreadMeta["taskStatus"];
        taskStop?: ThreadMeta["taskStop"];
        resultPending?: true;
        evidencePartial?: true;
        linkedOpen?: number;
        finalReplyAt?: number;
        replies?: Array<{ agentId: string; address?: string; eventId?: string; text: string; at: number; final: true; source?: string }>;
        reports?: Array<{ agentId: string; text: string }>;
        order?: { from: string; body: string };
      } & LinkedTaskEvidence & OrderFailurePreview>(`/api/threads/${encodeURIComponent(id)}/result?orderId=${encodeURIComponent(o.order)}`);
      const replies = result.replies ?? [];
      const reports = result.reports ?? [];
      const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((agent) => [agent.agentId, agent]));
      const taskStatus = result.taskStatus ?? null;
      // #336: a close-time count is historical evidence about this Order, not today's progress.
      const closeNote = orderCloseNote(result.linkedOpen);
      const failureNote = failureGapNote(result.failuresPartial);
      const lines = [
        `Order ${o.order}`,
        // r55 (#291): what was asked, whole, above its answers.
        ...(result.order ? [`${result.order.from}: ${result.order.body}`] : []),
        ...(result.status ? [`order status: ${result.status}`] : []),
        ...(result.taskStop ? taskStopLines(result.taskStop.threadId, result.taskStop) : [`task status: ${taskStatus ?? "none"}`]),
        ...orderWaitingLines(agents.values(), id, o.order, result.status),
        ...(closeNote ? [closeNote] : []),
        ...linkedTaskEvidenceLines(result),
        ...(result.failures ?? []).map((event) => describe({ event }, agents)),
        ...(failureNote ? [failureNote] : []),
        ...(result.evidencePartial ? ["Some answer evidence is unavailable on this Host."] : []),
        ...(result.finalReplyAt !== undefined ? [`final reply: ${new Date(result.finalReplyAt).toISOString()}`] : []),
        ...replies.flatMap((reply) => ["", `## ${reply.address ?? reply.agentId}${reply.source === "operator" ? " (operator override)" : ""}${reply.eventId ? ` [reply ${reply.eventId}]` : ""}`, reply.text]),
        ...reports.flatMap((report) => ["", `## ${agents.get(report.agentId)?.address ?? report.agentId} (result report)`, report.text]),
        ...(result.resultPending ? [pendingResultNote(id, o.order)] : []),
      ];
      return out(lines.join("\n"), {
        threadId: id,
        orderId: o.order,
        ...(result.status ? { status: result.status } : {}),
        taskStatus,
        ...(result.taskStop ? { taskStop: result.taskStop } : {}),
        ...(result.resultPending ? { resultPending: true } : {}),
        ...(result.linkedOpen !== undefined ? { linkedOpen: result.linkedOpen } : {}),
        ...(result.order ? { order: result.order } : {}),
        ...(result.children ? { children: result.children } : {}),
        ...(result.childrenPartial ? { childrenPartial: true } : {}),
        ...(result.finalReplyAt !== undefined ? { finalReplyAt: result.finalReplyAt } : {}),
        ...(result.failures?.length ? { failures: result.failures } : {}),
        ...(result.failuresPartial ? { failuresPartial: true } : {}),
        ...(result.evidencePartial ? { evidencePartial: true } : {}),
        replies,
        reports,
      });
    }
    const query = new URLSearchParams();
    if (o.before) query.set("before", o.before);
    if (o.limit !== undefined) query.set("limit", String(o.limit));
    if (o.heartbeat) query.set("heartbeat", "1");
    const t = await api<{ meta: ThreadMeta; events: ThreadEnvelope[]; hasMore?: boolean; hiddenHeartbeats?: number; openingBody?: string }>(`/api/threads/${encodeURIComponent(id)}${query.size ? `?${query}` : ""}`);
    const agents = new Map((await api<AgentRecord[]>("/api/agents")).map((a) => [a.agentId, a]));
    const address = addressOn(t.meta, (agentId) => agents.get(agentId)?.address);
    const att = t.meta.attachments?.map((a) => `📎 ${a.name} (${a.size} bytes, id ${a.id})`) ?? [];
    // v4-13 (#111): `collect: all` is only useful when the silent member is visible.
    const targets = t.meta.targetStates?.length
      ? `targets: ${t.meta.targetStates.map((s) => `${address(s.agentId) ?? s.agentId} ${s.state}`).join(", ")}`
      : undefined;
    // #414: the children are what was asked for, so a refusal (an unknown cursor) is an error,
    // never an empty page. Only decorations (names, health) may fall back quietly.
    const childPage = o.children || o.childrenCursor
      ? await api<{ children: ThreadMeta[]; hasMore?: boolean; nextCursor?: string }>(
        `/api/threads?parent=${encodeURIComponent(id)}&limit=200&view=1${o.childrenCursor ? `&beforeId=${encodeURIComponent(o.childrenCursor)}` : ""}`,
      )
      : undefined;
    // #134: a cursor is only offered when the daemon reports more.
    const childList = childPage?.children ?? [];
    const childCursor = childPage?.hasMore ? childPage.nextCursor : undefined;
    const children = childPage
      ? childList.filter((child) => child.parentThreadId === id)
      : undefined;
    const childView = children ? await api<{ isRoot?: boolean }>("/api/health").catch(() => undefined) : undefined;
    // #291: the summary is a ~200-char title. When this page holds the first Order, print its whole
    // body — the person reading a Thread needs the instructions the member actually received.
    const opening = t.events.find((e) => e.event.type === "order.created" && e.event.order.turn === 1);
    const openingBody = opening?.event.type === "order.created" ? opening.event.order.body : t.openingBody;
    const { taskStatus, delegatedChildren, status, resultPending, orderId } = t.meta;
    const pending = status === "done" && resultPending && t.meta.reportedOrderId !== orderId;
    const delegation = pending && t.meta.delegationTarget === "self" ? undefined : delegationLine(t.meta);
    // #336: current Thread task status can include work delegated in earlier turns. An ordinary
    // failed or cancelled Order may also get a matching task status from the projection.
    const repeatsOrderStatus = delegatedChildren === 0 && taskStatus === status && (status === "failed" || status === "cancelled");
    const lateIds = afterCancelEventIds(t.events, status === "cancelled" && t.meta.closedAt ? { orderId, at: t.meta.closedAt } : undefined);
    const history = t.events.map((event) => {
      const line = describe(event, agents, lateIds.has(event.eventId), address);
      return line && stampLine(pending && event.orderId === orderId && event.event.type === "order.closed" ? `${line} — result pending` : line, clock(event.at));
    }).filter(Boolean);
    const clarification = clarificationLabel(t.meta);
    const answerHint = clarificationAnswerHint(t.meta);
    const questions = children ? undefined : openQuestionsLine(t.meta);
    const lines = [
      `${t.meta.from.address}: ${openingBody ?? t.meta.summary}`,
      ...(clarification ? [`clarification: ${clarification}`] : []),
      ...(answerHint ? [`  ${answerHint}`] : []),
      ...(questions ? [questions] : []),
      ...((t.meta.channel ?? "default") !== "default" ? [`channel: #${t.meta.channel}`] : []),
      ...(t.meta.mirror ? [`copy: ${mirrorText(t.meta.mirror)}${t.meta.mirror.state === "waiting" ? ` — set it aside: cafe abandon-copy ${id}` : ""}`] : []),
      ...(targets ? [targets] : []),
      ...(delegation ? [delegation.replace("<id>", id)] : []),
      // #483: the stop is for the task; the Order retains the outcome it already recorded.
      ...(t.meta.taskStop ? [`order status: ${status}`, ...taskStopLines(t.meta.taskStop.threadId, t.meta.taskStop)] : taskStatus && !repeatsOrderStatus ? [`task status: ${taskStatus}`] : []),
      ...orderWaitingLines(agents.values(), id, orderId, status),
      ...att,
      ...history,
      ...(t.hasMore && t.events.length ? [`Older events remain. Run:\n  cafe thread ${id} --before ${t.events[0]!.eventId}`] : []),
      ...(t.hiddenHeartbeats ? [`${t.hiddenHeartbeats} older heartbeat events hidden (add --heartbeat to show them).`] : []),
      ...(children ? ["", "Linked tasks:", ...(childView?.isRoot === false ? ["  This Host's view may omit tasks on other Hosts. Check the Root for the network view."] : []), ...(children.length ? children.flatMap((child) => {
        const hint = clarificationAnswerHint(child);
        return [
          child.clarification
            ? `  ${child.threadId} [${clarificationLabel(child)}] ${child.from.address}: ${child.clarification.question}`
            : `  ${child.threadId} [${child.status}] ${child.summary}`,
          ...(hint ? [`    ${hint}`] : []),
          ...child.replies.map((reply) => `    ${agents.get(reply.agentId)?.address ?? reply.agentId}: ${reply.text}`),
          // #274: replies in a Thread summary are previews; say where the whole text is.
          ...(child.replies.some((reply) => reply.text.length >= SUBTHREAD_REPLY_CHARS) ? [`    … preview only — full result: cafe thread ${child.threadId}`] : []),
        ];
      }) : ["  (none)"]), ...(childCursor ? [`  More linked tasks exist. Run:\n    cafe thread ${id} --children --children-cursor ${childCursor}`] : [])] : []),
      ...(pending ? [pendingResultNote(id, orderId)] : []),
    ];
    out(lines.join("\n"), children ? { ...t, children } : t);
  });

program
  .command("delete")
  .description("delete a finished Thread, or a copy you set aside (and its search index, sessions, artifacts)")
  .argument("<threadId>")
  .action(async (id: string) => {
    await ensureDaemon();
    const res = await api<{ threadId: string; bytes: number }>(`/api/threads/${encodeURIComponent(id)}`, { method: "DELETE" });
    out(`deleted thread ${res.threadId} (${res.bytes} bytes)`, res);
  });

program
  .command("abandon-copy")
  .description("set aside this Host's copy of another Host's open Order whose owner has been away (local only; never cancels it there)")
  .argument("[threadId]", "one copy")
  .option("--owned-by <host>", "instead: every copy of this Host's open Orders that waits on it (dry run unless --yes)")
  .option("--yes", "with --owned-by: apply")
  .action(async (id: string | undefined, o: { ownedBy?: string; yes?: boolean }) => {
    if (!id === !o.ownedBy) throw new Error("give a <threadId>, or --owned-by <host>");
    if (o.yes && !o.ownedBy) throw new Error("--yes goes with --owned-by");
    await ensureDaemon();
    if (id) {
      const r = await api<{ threadId: string; owner: string; at: number }>(`/api/threads/${encodeURIComponent(id)}/abandon-copy`, { method: "POST", body: "{}" });
      return out(`set aside this copy of ${r.owner}'s Order (thread ${r.threadId}); it no longer counts as in progress here. Nothing was cancelled on ${r.owner}; if it reports again, the copy shows its real state. Delete it with: cafe delete ${r.threadId}`, r);
    }
    // v4-20: a retired machine's open Orders stay open here forever; set the copies aside.
    const r = await api<{ host: string; threads: string[]; applied: boolean }>("/api/mirrors/abandon", { method: "POST", body: JSON.stringify({ host: o.ownedBy, yes: !!o.yes }) });
    const head = r.threads.length === 0
      ? `no copies here wait on ${r.host} (a copy qualifies once its owner has been away for a day, or was removed)`
      : r.applied
        ? `set aside ${r.threads.length} cop${r.threads.length === 1 ? "y" : "ies"} of ${r.host}'s open Orders on this Host (nothing was cancelled on ${r.host}; they come back if it reports again)`
        : `would set aside ${r.threads.length} cop${r.threads.length === 1 ? "y" : "ies"} of ${r.host}'s open Orders (dry run; add --yes)`;
    out([head, ...r.threads.map((t) => `  ${t}`)].join("\n"), r);
  });

program
  .command("connect")
  .argument("<host:port>")
  .description("join another machine's Root: saves mode, root and token")
  .option("--token <token>", "the Root's token (cafe config get token on the Root)")
  .option("--ca-fingerprint <sha256>", "the Root's CA fingerprint (`cafe root show` on the Root); pins the trust anchor")
  .option("--invite <code>", "one-use invitation from `cafe host invite` on the Root")
  .action(async (addr: string, o: { token?: string; caFingerprint?: string; invite?: string }) => {
    // The config is saved by then: a daemon of another Home on this port must not turn that into an error.
    const applyNext = async () => (await ownDaemonRunning().catch(() => false))
      ? "next: cafe daemon restart (the running daemon picks up the new network on restart)"
      : "next: cafe daemon start";
    const token = o.token;
    if (!token) throw new Error("--token is required (cafe config get token on the Root)");
    // #247: Web join commands spell credentials as placeholders. A literal paste must fail before
    // any write, or the Host records a token that can never authenticate.
    if (isTokenPlaceholder(token)) {
      throw new Error("--token still contains the placeholder (TOKEN); run `cafe config get token` on the Root and pass the real value");
    }
    if (!isNetworkToken(token)) throw new CliError("bad_request", TOKEN_REQUIREMENT);
    const clean = parseSavedRootAddress(addr);
    if (!clean) throw new CliError("bad_request", `${ROOT_ADDRESS_REQUIREMENT}\nnext: cafe connect --help`);
    // #256: a Root must never be made into a child of itself (or of anyone). Checked before any
    // write so the config cannot drift into "mode: daemon pointing at this machine".
    const pre = loadConfig(cafeHome());
    if (pre.mode === "root") {
      throw new Error("this machine is a Root (config mode: root); cafe connect would demote it to a daemon pointed at another Root. To join another Root, change mode first (cafe config set mode daemon) on a machine that is not the Root.");
    }
    // Validate the pin before writing anything: a bad pin must not leave a half-configured Host.
    let pin: string | undefined;
    if (o.caFingerprint !== undefined) {
      pin = parseCaFingerprint(o.caFingerprint);
      if (!pin) {
        throw new Error("--ca-fingerprint must be a SHA-256 fingerprint (64 hex digits, e.g. from `cafe root show` on the Root)");
      }
    }
    const saveJoin = (home: string, cert?: { host: string; hostId: string; rootHostId: string; fingerprint: string; publish: () => void }, expectedRoot?: string) => patchConfig(home, (raw) => {
      if (raw.mode === "root") throw new CliError("bad_config", "this Home is now configured as a Root; no join settings were saved");
      const existingRoot = raw.security?.tls?.rootHostId;
      if ((cert || expectedRoot) && existingRoot !== expectedRoot) {
        throw new CliError("bad_config", "this Home's Root binding changed while preparing the join; no join settings were saved");
      }
      if (cert && !existingRoot) {
        requireFreshJoinHome(home);
        const oldHost = raw.host ?? pre.host;
        if (typeof oldHost !== "string" || !isAddressLabel(oldHost)) throw new CliError("bad_config", "this Home's Host name is invalid; no join settings were saved");
        for (const host of new Set([oldHost, cert.host])) {
          const leaf = readLeaf(home, host);
          if (leaf && hostIdFromCertificate(leaf.cert) !== cert.hostId) {
            throw new CliError("join_requires_local_transition", "this Home already has a different local certificate; no join settings or active credentials were changed\nnext: continue using Cafe locally; keep this Home and its history intact");
          }
        }
      }
      cert?.publish(); // hold the same config lock across admission and publishing credentials
      const fingerprint = cert?.fingerprint ?? pin;
      return [
        [["mode"], "daemon"], [["root"], clean], [["token"], token],
        ...(fingerprint ? [[["security", "tls", "caFingerprint"], fingerprint]] as const : []),
        ...(cert ? [[["host"], cert.host], [["security", "mode"], "tls"], [["security", "tls", "rootHostId"], cert.rootHostId]] as const : []),
      ];
    });
    let enrolledHostId: string | undefined;
    let enrolledRootId: string | undefined;
    if (o.invite) {
      const home = cafeHome();
      const config = loadConfig(home);
      const enrolledRoot = config.security.tls.rootHostId;
      // #247 review: a supplied pin must agree with the CA this Host already trusts. Writing a
      // mismatched pin would "succeed" here and then fail every daemon restart (bootstrapCa).
      if (pin && enrolledRoot) {
        const localCa = await ensureCaAsync(home, { create: false, ...(config.security.tls.ca ? { caPath: config.security.tls.ca } : {}) });
        if (localCa && normalizeFingerprint(localCa.fingerprint256) !== normalizeFingerprint(pin)) {
          throw new Error(`CA fingerprint mismatch: this Host already trusts CA ${localCa.fingerprint256}, but --ca-fingerprint names ${pin}`);
        }
      }
      // #247/#427: whether this machine may (re)join is the Root's decision, so a real code is always
      // redeemed (a replay of the same code is idempotent at the Root). Only a code that cannot be
      // redeemed — the Web template's placeholder, or one the Root no longer knows — falls back to
      // re-pointing an already-enrolled machine.
      const repoint = async (reason: string) => {
        saveJoin(home, undefined, enrolledRoot);
        out(`${reason}; this machine already belongs to the Root at ${clean}; saved that address and the new token\n${await applyNext()}`,
          { mode: "daemon", root: clean, restartRequired: true, alreadyEnrolled: true, rootHostId: enrolledRoot, ...(pin ? { caFingerprint: pin } : {}) });
      };
      const placeholder = /^<[^>]*>$/.test(o.invite.trim()) || /^(TOKEN|CODE)$/i.test(o.invite.trim());
      if (placeholder && enrolledRoot && config.mode === "daemon" && config.root === clean) return repoint("the invitation is still the placeholder (CODE)");
      if (placeholder) throw new Error("--invite still contains the placeholder (CODE); run `cafe host invite` on the Root and pass the real code");
      if (!/^[0-9a-f]{64}$/.test(o.invite)) throw new Error("--invite must be the 64-hex code printed by `cafe host invite`");
      if (!enrolledRoot) {
        const release = firstJoinLease(home);
        try { requireFreshJoinHome(home); }
        finally { release(); }
      }
      const discovered = await discoverTls(clean, { timeoutMs: 10_000 });
      if (discovered.plaintext) throw new CliError("tls_required", `the Root at ${clean} uses plaintext; Host invitations require TLS\nnext: ${TLS_INVITE_NEXT}`);
      if (!discovered.ca || !discovered.rootHostId) throw new CliError("enrollment_unavailable", `the server at ${clean} did not provide the Root's TLS enrollment identity\nnext: check cafe doctor on the Root, then request a new invitation`);
      const rootCa = discovered.ca;
      const fingerprint = fingerprintOf(rootCa);
      if (enrolledRoot && enrolledRoot !== discovered.rootHostId) {
        throw new Error("this Host is configured for a different Root Host identity");
      }
      const previousPin = pin ?? (config.mode === "daemon" && config.root ? config.security.tls.caFingerprint : undefined);
      if (previousPin && fingerprint !== normalizeFingerprint(previousPin)) throw new Error(`CA fingerprint mismatch: expected ${previousPin}, got ${fingerprint}`);
      if (config.mode === "daemon" && config.root && config.security.tls.rootHostId && config.security.tls.rootHostId !== discovered.rootHostId) {
        throw new Error("this Host is configured for a different Root Host identity");
      }
      const rootTls = await tlsAddressOf(clean, { ca: rootCa });
      const dir = join(home, "tls");
      mkdirSync(dir, { recursive: true });
      // An exact retry must use the same key and SANs, including when the first response was lost.
      const pending = join(dir, `enroll-${createHash("sha256").update(o.invite).digest("hex")}.json`);
      const readPending = () => JSON.parse(readFileSync(pending, "utf8")) as {
        requestId: string; publicKey: string; privateKey: string; sans: string[]; fingerprint: string; rootHostId: string;
      };
      if (!existsSync(pending)) {
        const keys = await generateHostKeyPair();
        const sans = sanList({ host: config.host, advertise: config.advertise, lan: localAddresses(), extra: config.security.tls.sans });
        try {
          writeFileSync(pending, JSON.stringify({ ...keys, sans, requestId: randomBytes(32).toString("hex"), fingerprint, rootHostId: discovered.rootHostId }), { mode: 0o600, flag: "wx", flush: true });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        }
      }
      const saved = readPending();
      if (saved.fingerprint !== fingerprint || saved.rootHostId !== discovered.rootHostId) throw new Error("the previous enrollment attempt pinned a different Root");
      let enrolled: Awaited<ReturnType<typeof enrollHostFromRoot>>;
      try {
        enrolled = await enrollHostFromRoot(rootTls, rootCa, token, {
          rootHostId: saved.rootHostId, inviteCode: o.invite, requestId: saved.requestId, publicKey: saved.publicKey, sans: saved.sans,
        });
      } catch (err) {
        if ((err as { code?: string }).code === "invite_not_found" && enrolledRoot === discovered.rootHostId && readLeaf(home, config.host)) {
          return repoint("the Root no longer knows this invitation (used up or expired)");
        }
        throw err;
      }
      if (!isAddressLabel(enrolled.host) || enrolled.host.length > 64 || !enrolled.cert || !enrolled.hostId ||
          hostIdFromCertificate(enrolled.cert) !== enrolled.hostId || !issuedBy(rootCa, enrolled.cert) ||
          keyFingerprintOf(enrolled.cert) !== keyFingerprintOfPublicKey(saved.publicKey)) {
        throw new Error("the Root returned a certificate without the matching Host identity or public key");
      }
      // Walkthrough P3-7/P2-3: running the same command again is answered with the same certificate.
      // Then this machine already belongs to that network and nothing is written: rewriting config.yml
      // would put back the address typed here over the one the hub has since announced.
      if (enrolledRoot === saved.rootHostId && config.mode === "daemon" && config.host === enrolled.host && config.token === token &&
          config.security.tls.caFingerprint === fingerprint && readLeaf(home, config.host)?.cert === enrolled.cert) {
        const running = await ownDaemonRunning().catch(() => false);
        out(`this machine already belongs to that network as ${config.host}; nothing to change${running ? "" : "\nnext: cafe daemon start"}`,
          { mode: "daemon", root: config.root ?? clean, alreadyEnrolled: true, unchanged: true, hostId: enrolled.hostId, rootHostId: saved.rootHostId });
        return;
      }
      const release = !enrolledRoot ? firstJoinLease(home) : undefined;
      try {
        saveJoin(home, { host: enrolled.host, hostId: enrolled.hostId, rootHostId: saved.rootHostId, fingerprint, publish: () => {
          writeLeaf(home, enrolled.host, { cert: enrolled.cert, key: saved.privateKey });
          const caFile = loadConfig(home).security.tls.ca ?? tlsPaths(home, enrolled.host).caPath;
          writeFileSync(caFile, rootCa, { mode: 0o644 });
        } }, enrolledRoot);
      } finally { release?.(); }
      pin = fingerprint;
      enrolledHostId = enrolled.hostId;
      enrolledRootId = saved.rootHostId;
    } else {
      // #256: without an invitation we cannot enrol, so this branch is "an already-enrolled machine
      // points at a new address/token". Writing mode/root/token for a machine that has no leaf or
      // rootHostId would leave a config that looks configured but can never connect (no cert, no CA).
      const home = cafeHome();
      const config = loadConfig(home);
      const enrolledRoot = config.security.tls.rootHostId;
      // A leaf proves a prior enrolment even when an older config predates `rootHostId`.
      const leaf = enrolledRoot ? readLeaf(home, config.host) : undefined;
      if (!enrolledRoot || !leaf) {
        throw new Error("this machine has not joined a Root yet: run `cafe host invite` on the Root, then re-run cafe connect with --invite <code>. Without an invitation there is no certificate to connect with, so nothing was written.");
      }
      saveJoin(home, undefined, enrolledRoot);
    }
    // Plain words for the person (the Host and Root IDs stay in --json); the next step depends on
    // whether this Home's daemon is running, so a fresh machine is not told to "restart" (Round 164).
    const next = await applyNext();
    out(
      enrolledHostId
        // Round 171 (#27): joining a hub means running its release; say so once, where it is chosen.
        ? `joined the network as ${loadConfig().host} through the Root at ${clean}\nthis machine runs its hub's cafe release and follows it by itself when the hub moves to a newer one (cafe update follow does it at once)\n${next}`
        : `saved root ${clean}${pin ? ` with CA pin ${pin}` : ""}\n${next}`,
      { mode: "daemon", root: clean, restartRequired: true, ...(pin ? { caFingerprint: pin } : {}), ...(enrolledHostId ? { hostId: enrolledHostId, rootHostId: enrolledRootId } : {}) },
    );
  });
}
