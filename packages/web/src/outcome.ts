import { projectWorkState, reportedTerminalWait } from "@cafe/protocol/work-state";
import type { AgentRecord, ThreadMeta, WaitingFor } from "@cafe/protocol";
import { clarificationProgress, holders, isAbortableOrderPrompt, isQueued, recordedAddresses, relayUnverified, workStartedAt } from "@cafe/protocol/thread-facts";
import { clockHM } from "./format.ts";
import { memberLabel } from "./display.ts";
import type { Dict } from "./i18n.ts";
import { isActive, nameOf, type LiveTurn } from "./store.ts";
import type { Tone } from "./ui/tone.ts";

/** A detail response may lag a newer Order already visible in the conversation. */
export function cancelledWaitingText(t: Dict, meta: Pick<ThreadMeta, "threadId" | "orderId" | "status">, latestOrderId: string | undefined, who: string, prompt: WaitingFor): string | undefined {
  if (meta.status !== "cancelled" || (latestOrderId && latestOrderId !== meta.orderId)) return undefined;
  return isAbortableOrderPrompt(prompt, meta.threadId, meta.orderId)
    ? t.waitingWho(who, prompt.title, clockHM(prompt.since))
    : t.waitingAfterCancel(who, prompt.title);
}

export type Bucket = "active" | "answered" | "unanswered" | "cancelled" | "notice" | "needs_report" | "expired" | "waiting_host";

/** Buckets a person has to act on; the Feed's "needs attention" segment. */
export const ATTENTION_BUCKETS: readonly Bucket[] = ["unanswered", "needs_report", "expired"];

/** Does a Thread belong under this Feed filter (segments + advanced statuses)? */
export function inFilter(t: ThreadMeta, filter: string): boolean {
  if (filter === "all") return true;
  const b = bucketOf(t);
  if (filter === "attention") return ATTENTION_BUCKETS.includes(b);
  return b === filter;
}

export function followupAnswer(meta: ThreadMeta): NonNullable<ThreadMeta["followupOutcome"]>["answer"] | undefined {
  const projection = meta.followupOutcome;
  if (meta.status !== "failed" || !projection || projection.orderId !== meta.orderId) return undefined;
  if (projection.answer.orderId === meta.orderId || projection.answer.turn >= meta.turns) return undefined;
  return projection.answer;
}

export function followupPreviewText(answer: NonNullable<ThreadMeta["followupOutcome"]>["answer"]): string {
  return `${answer.text}${answer.truncated ? "…" : ""}`;
}

export function followupSearchPreview(meta: ThreadMeta, hits: readonly { orderId: string; text: string; at: number; who: string }[]): boolean {
  const answer = followupAnswer(meta);
  return !!answer && !hits.some((hit) => hit.orderId === answer.orderId);
}

/**
 * #292: the result report that concludes this Thread's current Order, if any. A report on an older
 * turn, or one that arrived after its Order was cancelled (#294), is not the conclusion.
 */
export function currentReport(t: ThreadMeta): NonNullable<ThreadMeta["finalReport"]> | undefined {
  const r = t.finalReport;
  // A failed Order's report is not its conclusion either: the failure is.
  const unfinished = t.taskStatus === "working" || t.taskStatus === "awaiting_report" || t.taskStatus === "unknown";
  return r && !unfinished && !r.afterCancel && r.orderId === t.orderId && t.status !== "failed" ? r : undefined;
}

export function bucketOf(t: ThreadMeta): Bucket {
  // v4-20 (#154): a copy of another Host's Order whose owner has been silent for long (or that a
  // person set aside here) is not "in progress" on this machine; it waits in its own group.
  if (t.mirror) return "waiting_host";
  // #397: a linked question this person can answer now needs them before anything else.
  if (t.openQuestions) return "active";
  // #237: `awaiting_report` is "delegated work finished, the front door has not reported" — it is not
  // still running, so it must not sit in the active bucket or in the "in progress" count.
  // v4-22 rev.3: an Agent-asked task now waits for its report too, but the Agent is the one waiting,
  // not the person: it stays out of "needs attention" (it was "answered" before rev.3).
  if (t.taskStatus === "awaiting_report" && t.origin !== "agent") return "needs_report";
  const clarification = clarificationProgress(t);
  if (clarification === "expired") return t.clarification?.expiredReason === "parent_cancelled" ? "cancelled" : "expired";
  if (t.taskStatus === "working" || t.taskStatus === "unknown" || isActive(t.status) || clarification === "awaiting") return "active";
  if (t.status === "cancelled") return "cancelled";
  if (clarification === "accepted" && t.turns === 1 && t.status === "done") return "answered";
  // A notice is fire-and-forget: delivery is the outcome, so it is neither answered nor unanswered.
  if (t.kind === "notice") return "notice";
  if (followupAnswer(t)) return "answered";
  if (t.replies.length > 0 || currentReport(t)) return "answered";
  return "unanswered";
}

/** Display name of an agent id, preferring the live registry, then addresses carried in the meta. */
export function whoName(id: string, agents: Record<string, AgentRecord>, meta?: ThreadMeta): string {
  const a = agents[id];
  if (a) return a.member ?? a.displayName ?? a.name;
  // r56: target states record the address too, so a member removed from the roster keeps its name.
  const fromMeta = meta ? recordedAddresses(meta).get(id) : undefined;
  return fromMeta ? nameOf(fromMeta) : id.slice(-6);
}

const rosterLabels = new WeakMap<Record<string, AgentRecord>, Map<string, string | null>>();
function rosterLabelConflicts(label: string, agents: Record<string, AgentRecord>): boolean {
  let labels = rosterLabels.get(agents);
  if (!labels) {
    labels = new Map();
    for (const a of Object.values(agents)) {
      const key = memberLabel(a);
      if (!key) continue;
      const roster = `${a.host}/${a.teamChannel ?? ""}`;
      const previous = labels.get(key);
      labels.set(key, previous === undefined || previous === roster ? roster : null);
    }
    rosterLabels.set(agents, labels);
  }
  return labels.get(label) === null;
}

export function whoAddress(id: string, agents: Record<string, AgentRecord>, meta?: ThreadMeta): string {
  // A delivery Address is not a roster member's visible identity.
  const known = agents[id];
  if (known) {
    const member = memberLabel(known);
    if (member) return rosterLabelConflicts(member, agents)
      ? `${member} · ${known.host}${known.teamChannel ? ` #${known.teamChannel}` : ""}` : member;
    return known.address;
  }
  const recorded = meta ? recordedAddresses(meta).get(id) : undefined;
  return recorded ? withoutOrdinal(recorded) : id.slice(-6);
}

/** #126: an Agent no longer in the registry keeps its name and Host, without the `#n` instance. */
function withoutOrdinal(address: string): string {
  return address.replace(/#\d+@/, "@");
}

/**
 * #126: the one label for any party in a Thread (asker, relay, replier, clarification asker): the
 * Agent's label when the id or the address is a known Agent (a roster member reads `duty · team`),
 * else the address as recorded. Raw addresses belong in a tooltip, not in the text.
 */
export function partyLabel(party: { id?: string; address: string }, agents: Record<string, AgentRecord>, meta?: ThreadMeta): string {
  if (party.id && agents[party.id]) return whoAddress(party.id, agents, meta);
  const byAddress = Object.values(agents).find((a) => a.address === party.address);
  return byAddress ? whoAddress(byAddress.agentId, agents, meta) : withoutOrdinal(party.address);
}

/**
 * Who asked, in plain words: "you" for this web UI, or the relaying Agent's
 * label when an Agent asked on the person's behalf.
 */
export function askerOf(
  t: Dict,
  source: { from: { address: string; id?: string }; origin?: "human" | "agent"; via?: { address: string; id?: string }; provenanceVerified?: boolean; personSent?: true },
  followUp = false,
  agents: Record<string, AgentRecord> = {},
): { who: string; verb: string } {
  if (source.origin === "agent") return {
    who: partyLabel(source.via ?? source.from, agents),
    verb: relayUnverified(source) ? t.unverifiedRelayedVerb : t.relayedVerb,
  };
  if (source.from.address.startsWith("web@")) return { who: t.you, verb: followUp ? t.followUpLabel : t.askedVerb };
  return { who: partyLabel(source.from, agents), verb: followUp ? t.followUpLabel : t.askedVerb };
}

/** The names of the members, each once, in plain words. */
const namesOf = (t: Dict, agents: Record<string, AgentRecord>, meta: ThreadMeta) => (ids: string[]) => {
  const names = new Map<string, string[]>();
  for (const id of new Set(ids)) {
    const name = whoName(id, agents, meta);
    const same = names.get(name);
    if (same) same.push(id);
    else names.set(name, [id]);
  }
  return t.list([...names].flatMap(([name, same]) => same.length === 1 ? [name] : [...new Set(same.map((id) => whoAddress(id, agents, meta)))]));
};

/** Whether this member waits at a dialog in its terminal, so it is not at work on the latest Order. */
function atDialog(agent: AgentRecord | undefined, meta: ThreadMeta): boolean {
  if (!agent) return false;
  const prompt = reportedTerminalWait(agent);
  if (prompt?.threadId !== meta.threadId) return !!prompt;
  return projectWorkState(agent, { threadId: meta.threadId, orderId: meta.orderId, open: true }).kind === "waiting-input";
}

/**
 * Who has the latest, open Order and what they do with it: the one text for the list, the search
 * results and the conversation page. `now` absent leaves the time out, for a caller that ticks it.
 */
export function openOutcome(t: Dict, meta: ThreadMeta, agents: Record<string, AgentRecord>, live: Pick<LiveTurn, "startedAt" | "targets"> | undefined, now?: number): { tone: Tone; text: string } {
  const names = namesOf(t, agents, meta);
  const at = live?.targets ? { ...meta, targets: live.targets } : meta;
  if (meta.status === "routing" || at.targets.length === 0) return { tone: "info", text: t.routing };
  const who = holders(at);
  if (meta.status === "delivering") return { tone: "info", text: t.delivering(names(who)) };
  // r55 (v4-25): a member waiting at a dialog in its terminal is not working on this task, and one
  // that already answered or declined is not what this task waits on.
  const waiting = at.targets.filter((id) => atDialog(agents[id], meta) && !meta.replies.some((r) => r.agentId === id) && !meta.declines.some((d) => d.agentId === id));
  if (waiting.length) return { tone: "warn", text: t.waitingOutcome(names(waiting)) };
  if (isQueued(meta)) return { tone: "info", text: t.queuedAt(names(who)) };
  const since = openSince(meta, live);
  return { tone: "info", text: t.working(names(who), now !== undefined && since ? t.dur(now - since) : undefined) };
}

/** When the work on the latest, open Order began, or the Order itself while nobody has started. */
export function openSince(meta: ThreadMeta, live: Pick<LiveTurn, "startedAt"> | undefined): number | undefined {
  return workStartedAt(meta) ?? turnStart(meta, live);
}

function turnStart(meta: ThreadMeta, live: Pick<LiveTurn, "startedAt"> | undefined): number | undefined {
  return live?.startedAt ?? meta.turnStartedAt ?? (meta.turns <= 1 ? meta.createdAt : undefined);
}

/**
 * The one-line outcome of a Thread's latest turn, in plain language.
 * `live` supplies the turn start (for follow-ups) and the current targets. `now` absent leaves the
 * time of running work out. `mine`: a question here is this viewer's to answer (its inbox lists it),
 * so "your answer" is true.
 */
export function outcome(t: Dict, meta: ThreadMeta, agents: Record<string, AgentRecord>, live: Pick<LiveTurn, "startedAt" | "targets"> | undefined, now?: number, mine = false): { tone: Tone; text: string } {
  const question = meta.turns === 1 ? clarificationOutcome(t, meta, mine) : undefined;
  if (question) return question;
  if (meta.openQuestions) return { tone: "warn", text: mine ? t.needsHuman : t.waitingPerson };
  if (meta.taskStatus === "working") return { tone: "info", text: t.taskWorking };
  if (meta.status === "done" && meta.resultPending) return { tone: "warn", text: t.taskResultPending };
  if (meta.taskStatus === "awaiting_report") {
    // #237: say what is (and is not) still going on, so "needs a report" does not read as "running".
    const done = meta.pendingChildren === 0 || meta.pendingChildren === undefined;
    return { tone: "warn", text: done ? t.taskAwaitingReportDone : t.taskAwaitingReport };
  }
  if (meta.taskStatus === "unknown") return { tone: "warn", text: t.taskStatusUnknown };
  const startedAt = turnStart(meta, live);
  const names = namesOf(t, agents, meta);
  switch (bucketOf(meta)) {
    case "waiting_host": {
      const m = meta.mirror!;
      return m.state === "set_aside"
        ? { tone: "warn", text: t.mirrorSetAside }
        : { tone: "warn", text: t.mirrorWaiting(m.owner) };
    }
    case "active":
      return openOutcome(t, meta, agents, live, now);
    case "answered": {
      if (followupAnswer(meta)) return { tone: "warn", text: t.followupNotDelivered };
      const report = currentReport(meta);
      const who = names(report ? [report.agentId] : meta.replies.map((r) => r.agentId));
      const end = report?.at ?? meta.replies[0]?.at ?? meta.closedAt;
      const took = startedAt && end ? t.dur(end - startedAt) : undefined;
      const operatorReplyers = meta.replies.filter((reply) => reply.source === "operator").map((reply) => reply.agentId);
      if (operatorReplyers.length) return { tone: "warn", text: t.operatorOverride(names(operatorReplyers)) };
      return { tone: "ok", text: t.answeredBy(who, took) };
    }
    case "cancelled":
      return { tone: undefined, text: t.cancelled };
    case "notice":
      return { tone: "ok", text: t.noticeSent };
    case "needs_report":
      return { tone: "warn", text: t.taskAwaitingReportDone };
    case "expired":
      return { tone: "warn", text: t.clarificationExpired };
    case "unanswered": {
      if (meta.declines.length > 0 && meta.declines.every((d) => d.unavailable)) return { tone: "warn", text: unavailableText(t, meta.declines, names) };
      // `collect: all`: nobody spoke before the deadline, which is not a refusal (v4-11).
      const silent = (meta.targetStates ?? []).filter((s) => s.state === "skipped").length;
      if (!meta.declines.length && silent) return { tone: "info", text: t.skipped(silent) };
      return meta.declines.length > 0 ? { tone: "warn", text: t.nobody(meta.declines.length) } : { tone: "danger", text: t.noAnswer };
    }
  }
}

/** Plain-language "why this agent" from a routing decision. */
export function whyText(
  t: Dict,
  d: { router?: string; mode?: string; reason?: string; targets?: string[]; demoted?: string[]; llmError?: string; failure?: string; hubOffline?: true } | undefined,
  agents: Record<string, AgentRecord> = {},
  meta?: ThreadMeta,
): string | undefined {
  if (!d?.router) return undefined;
  // Round 160 (new-user walkthrough): nothing was chosen, so there is no "why this agent" — an empty
  // network used to read "broadcast to every agent, as requested". Say what to do instead.
  if (d.targets && !d.targets.length) return d.hubOffline ? t.whyHubOffline : d.failure === "no_online_barista" ? t.whyNoAgent : undefined;
  if (d.mode === "broadcast") return d.llmError ? `${t.whyLlmDown}${t.askEveryone}` : t.askEveryone;
  switch (d.router) {
    case "llm":
      return d.reason ? t.whyLlm(d.reason) : t.router.llm;
    case "rules": {
      const base = d.llmError ? `${t.whyLlmDown}${t.whyRules}` : t.whyRules;
      const target = d.targets?.[0];
      if (!d.demoted?.length || !target) return base;
      const name = (id: string) => whoName(id, agents, meta);
      return `${base}${t.whyDemoted(t.list(d.demoted.map(name)), name(target))}`;
    }
    case "explicit":
      return t.whyExplicit;
    case "followup":
      return t.whyFollowup;
    default:
      return d.reason;
  }
}

/**
 * Use the current answer state even when rendering the original question's historical turn.
 * `mine`: this viewer can answer it (spec 2026-12-19 one person §4.3), so "your answer" is true.
 */
export function clarificationOutcome(t: Dict, meta: ThreadMeta, mine = false): { tone: Tone; text: string } | undefined {
  const q = meta.clarification;
  if (!q) return undefined;
  switch (clarificationProgress(meta)) {
    case "expired": return { tone: "warn", text: expiredText(t, q) };
    case "awaiting": return { tone: "warn", text: mine ? t.needsHuman : t.waitingPerson };
    case "accepted":
      if (q.acknowledged) return { tone: "ok", text: t.clarificationReceived };
      if (meta.status === "failed") return { tone: "warn", text: t.clarificationFailed };
      return { tone: "info", text: t.clarificationAccepted };
  }
}

/** #294: why a clarification can no longer be answered, in plain words. */
export function expiredText(t: Dict, clarification: NonNullable<ThreadMeta["clarification"]>): string {
  if (clarification.expiredReason === "parent_cancelled") return t.clarificationWithdrawn;
  if (clarification.expiredReason === "parent_deleted") return t.clarificationParentDeleted;
  return t.clarificationExpired;
}

type UnavailableDecline = { agentId: string; unavailable?: boolean; started?: boolean };

/**
 * v4-30: every decline is operational. "Nothing done" only when every one says so (safe to resend);
 * "stopped partway" when any began (it may have changed files); otherwise unknown (older members).
 */
export function unavailableText(t: Dict, declines: UnavailableDecline[], names: (ids: string[]) => string): string {
  const who = names(declines.map((d) => d.agentId));
  if (declines.some((d) => d.started === true)) return t.nobodyStopped(names(declines.filter((d) => d.started === true).map((d) => d.agentId)));
  if (declines.every((d) => d.started === false)) return t.nobodyNotStarted(who);
  return t.nobodyUnavailable(who);
}

/** v4-30: the label of one decline in the reply area. */
export function declineKind(t: Dict, d: UnavailableDecline): string {
  if (!d.unavailable) return t.kDecline;
  return d.started === true ? t.kDeclineStopped : d.started === false ? t.kDeclineNotStarted : t.kDeclineUnavailable;
}

/** v4-30: the step line of one decline event. */
export function declineStep(t: Dict, d: UnavailableDecline & { skipped?: boolean }, name: string): string {
  if (d.skipped) return t.stepSkipped(name);
  if (!d.unavailable) return t.stepDeclined(name);
  return d.started === true ? t.stepDeclinedStopped(name) : d.started === false ? t.stepDeclinedNotStarted(name) : t.stepDeclinedUnavailable(name);
}

/**
 * Spec 2026-12-19 one person §4.3/§4.6: why this viewer is not offered Answer/Cancel/Stop here, so the
 * page says what to do instead of failing after the person acts. A linked browser is the person, who
 * may cancel and stop all work that began on this Home, so it needs no reason there.
 */
export type ViewerReason = "https" | "elsewhere" | "link";
export function viewerReason(meta: ThreadMeta, host: string, opts: { keyless: boolean; linked?: boolean; taskHost?: string }): ViewerReason | undefined {
  if (opts.keyless) return "https";
  // `taskHost`: the task this conversation belongs to began on another Host (stop it there).
  if (meta.from.host !== host || (opts.taskHost && opts.taskHost !== host)) return "elsewhere";
  return opts.linked ? undefined : "link";
}
