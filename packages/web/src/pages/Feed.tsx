import { projectWorkState } from "@cafe/protocol/work-state";
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ThreadMeta } from "@cafe/protocol";
import { isOrchestratorDuty, isQueued, shownTurns, workStartedAt, threadParticipants } from "@cafe/protocol/thread-facts";
import { api } from "../api.ts";
import { ago, useT } from "../i18n.ts";
import { cardTime, useNow } from "../format.ts";
import { ATTENTION_BUCKETS, bucketOf, currentReport, inFilter, outcome, askerOf, followupAnswer, followupPreviewText, followupSearchPreview, partyLabel, whoAddress, whyText } from "../outcome.ts";
import { agentAddressFormatter, agentLabel, memberLabel } from "../display.ts";
import { hashFor, navigate, type Filter } from "../route.ts";
import { closeComposer, ensureLive, loadOlder, loadOlderParticipant, mineOf, openComposer, SEARCH_LIMIT, setSearch, useStore, type SearchResult } from "../store.ts";
import { Empty, PageHeader, Pill, type Tone } from "../ui/bits.tsx";
import { ChannelManager } from "../ui/ChannelManager.tsx";

// The base `label` is a column (styles.css, unlayered); the filter row needs it inline.
const INLINE_LABEL = { flexDirection: "row", alignItems: "center" } as const;

export function FeedPage({ filter, channel, agent }: { filter: Filter; channel: string; agent?: string }) {
  const t = useT();
  const threads = useStore((s) => s.threads);
  const composer = useStore((s) => s.composer);
  const older = useStore((s) => s.older);
  const search = useStore((s) => s.search);
  const searching = search.q.trim() !== "";

  // #255: an Agent's conversations are filtered server-side by the participant index; the Web only
  // sees the window it loaded, so it says so instead of implying the filter covers all history.
  const agents = useStore((s) => s.agents);
  const participant = agent ? agents[agent] : undefined;
  const filterByAgent = (list: ThreadMeta[]) => (agent ? list.filter((x) => threadParticipants(x).includes(agent)) : list);
  const { active, waiting, done, attention } = useMemo(() => {
    const scope = filterByAgent(threads);
    const active = scope.filter((x) => bucketOf(x) === "active");
    // v4-20: copies waiting on an offline machine are not in progress here; their own group.
    const waiting = scope.filter((x) => bucketOf(x) === "waiting_host");
    const rest = scope
      .filter((x) => bucketOf(x) !== "active" && bucketOf(x) !== "waiting_host")
      .sort((a, b) => (b.lastActivityAt ?? b.createdAt) - (a.lastActivityAt ?? a.createdAt));
    const attention = scope.filter((x) => ATTENTION_BUCKETS.includes(bucketOf(x))).length;
    return { active, waiting, done: rest.filter((x) => inFilter(x, filter)), attention };
  }, [threads, filter, agent]);
  const showActive = (filter === "all" || filter === "active") && active.length > 0;
  const showWaiting = (filter === "all" || filter === "active") && waiting.length > 0;
  const showDone = filter !== "active";

  // #119 (prototype docs/prototypes/web-feed-filter-mirror-2026-12-01.html): three segments a person
  // uses every day; the finer statuses and the participant live behind "Filter".
  const segments: [Filter, string][] = [
    ["all", t.fAll],
    ["active", t.fActive],
    ["attention", t.fAttention],
  ];
  const statuses: [Filter, string][] = [
    ["answered", t.fAnswered],
    ["unanswered", t.fUnanswered],
    ["needs_report", t.fNeedsReport],
    ["expired", t.fExpired],
  ];
  const advancedStatus = statuses.find(([k]) => k === filter);
  const advancedCount = (advancedStatus ? 1 : 0) + (agent ? 1 : 0);
  const go = (next: { filter?: Filter; agent?: string | null }) => {
    const nextAgent = next.agent === null ? undefined : next.agent ?? agent;
    navigate({ page: "feed", filter: next.filter ?? filter, channel: channel, ...(nextAgent ? { agent: nextAgent } : {}) });
  };
  const [filterOpen, setFilterOpen] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  // Spec 2026-12-19 one person §4.4: questions waiting for this viewer lead to the Mine page.
  const myQuestions = useStore((s) => (s.inbox && !s.inbox.keyless ? s.inbox.questions.length + (s.inbox.questionsOmitted ?? 0) : 0));
  const participants = useMemo(() => Object.values(agents).filter((a) => a.role === "barista").sort((a, b) => (memberLabel(a) ?? a.address).localeCompare(memberLabel(b) ?? b.address)), [agents]);

  return (
    <>
      <PageHeader
        title={t.feedTitle}
        sub={t.feedSub}
        actions={
          <button type="button" className="btn-primary min-h-9 px-3.5" onClick={() => openComposer()}>
            {t.ask}
          </button>
        }
      />
      {composer && <Composer initialTo={composer.to} channel={channel} />}
      {myQuestions > 0 && (
        <a className="well px-4 py-2.5 text-sm text-warn" data-tone="warn" href={hashFor({ page: "mine" })}>{t.mineBanner(myQuestions)}</a>
      )}
      <div className="flex flex-col gap-2">
        <div className="relative flex flex-wrap items-center gap-2">
          {/* The channel is chosen in the rail; a phone has no rail, so it gets the same picker here. */}
          <button type="button" className="chip md:hidden" aria-haspopup="dialog" aria-expanded={sheetOpen} onClick={() => setSheetOpen(true)}>
            #{channel} ▾
          </button>
          <div role="group" aria-label="filter" className="flex flex-wrap gap-2">
            {segments.map(([k, label]) => (
              <button key={k} type="button" className="chip" aria-pressed={filter === k} onClick={() => go({ filter: k })}>
                {label}
                {k === "attention" && attention > 0 && <span className="ml-1 text-warn">{attention}</span>}
              </button>
            ))}
          </div>
          <input
            id="cafe-search"
            type="search"
            className="field min-h-8 min-w-0 flex-[1_1_180px] py-1"
            style={{ width: "auto" }}
            aria-label={t.searchLabel}
            placeholder={t.searchPlaceholder}
            value={search.q}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setSearch("");
            }}
          />
          <button type="button" className="chip" aria-controls="cafe-filter-row" aria-expanded={filterOpen} onClick={() => setFilterOpen((v) => !v)}>
            {t.filterBtn}
            {advancedCount > 0 && <span className="nav-count ml-1.5" data-live="true">{advancedCount}</span>}
            <span aria-hidden="true" className="ml-1">{filterOpen ? "▴" : "▾"}</span>
          </button>
        </div>
        {/* r47 (owner): the finer filters open as a row under the bar, not a popover over the cards.
            Every choice applies at once, so there is no "Done" button. */}
        {filterOpen && (
          <div id="cafe-filter-row" role="group" aria-label={t.filterBtn} className="card flex flex-wrap items-center gap-x-2 gap-y-1.5 px-3 py-2">
            <span className="cap">{t.filterStatus}</span>
            <button type="button" className="chip" aria-pressed={!advancedStatus} onClick={() => go({ filter: "all" })}>{t.filterAnyStatus}</button>
            {statuses.map(([k, label]) => (
              <button key={k} type="button" className="chip" aria-pressed={filter === k} onClick={() => go({ filter: k })}>{label}</button>
            ))}
            <span aria-hidden="true" className="mx-1 hidden h-4 w-px sm:inline-block" style={{ background: "var(--border)" }} />
            <label className="cap" htmlFor="cafe-participant" style={INLINE_LABEL}>{t.filterParticipant}</label>
            <select id="cafe-participant" className="field min-h-8 w-auto max-w-full py-1" value={agent ?? ""} onChange={(e) => go({ agent: e.target.value || null })}>
              <option value="">{t.filterAnyone}</option>
              {participants.map((a) => (
                <option key={a.agentId} value={a.agentId}>{memberLabel(a) ?? agentLabel(a, [])}</option>
              ))}
            </select>
            {advancedCount > 0 && (
              <button type="button" className="btn-sm ml-auto" onClick={() => go({ filter: "all", agent: null })}>{t.filterClear}</button>
            )}
          </div>
        )}
        {!filterOpen && (advancedStatus || agent) && (
          <div className="flex flex-wrap gap-2">
            {advancedStatus && (
              <button type="button" className="chip" aria-pressed title={t.removeFilter} onClick={() => go({ filter: "all" })}>
                {t.statusChip(advancedStatus[1])} ✕
              </button>
            )}
            {agent && (
              <button type="button" className="chip" aria-pressed title={t.removeParticipantFilter} onClick={() => go({ agent: null })}>
                {t.participantFilter(participant ? memberLabel(participant) ?? agentLabel(participant, []) : agent)} ✕
              </button>
            )}
          </div>
        )}
      </div>
      {sheetOpen && <ChannelManager mode="sheet" current={channel} onClose={() => setSheetOpen(false)} />}
      {searching ? <SearchResults filter={filter} /> : <>
      {agent && <div className="hint">{t.participantWindow(threads.length)}</div>}
      {threads.length === 0 && <Empty>{t.emptyFeed}</Empty>}
      {showActive && (
        <section className="flex flex-col gap-2.5">
          <h2 className="section-cap">{t.inProgress}</h2>
          <div className="feed-grid flex flex-col gap-2.5">
            {active.map((m) => (
              <ThreadCard key={m.threadId} meta={m} filter={filter} />
            ))}
          </div>
        </section>
      )}
      {showWaiting && (
        <section className="flex flex-col gap-2.5">
          <h2 className="section-cap">{t.waitingHost} · {waiting.length}</h2>
          <div className="hint -mt-1">{t.waitingHostHint}</div>
          <div className="feed-grid flex flex-col gap-2.5">
            {waiting.map((m) => (
              <ThreadCard key={m.threadId} meta={m} filter={filter} />
            ))}
          </div>
        </section>
      )}
      {showDone && threads.length > 0 && (
        <section className="flex flex-col gap-2.5">
          <h2 className="section-cap">{t.recent}</h2>
          <div className="feed-grid flex flex-col gap-2.5">
            {done.length === 0 ? <Empty>{t.emptyFilter}</Empty> : done.map((m) => <ThreadCard key={m.threadId} meta={m} filter={filter} />)}
          </div>
          {!older.done ? (
            <div className="flex justify-center pt-1">
              <button type="button" onClick={() => void (agent ? loadOlderParticipant(agent) : loadOlder())} disabled={older.loading} aria-busy={older.loading}>
                {older.loading ? t.loadingOlder : t.loadOlder}
              </button>
            </div>
          ) : (
            older.loaded && <div className="hint text-center">{t.noOlder}</div>
          )}
        </section>
      )}
      {filter === "active" && active.length === 0 && threads.length > 0 && <Empty>{t.emptyFilter}</Empty>}
      </>}
    </>
  );
}

function SearchResults({ filter }: { filter: Filter }) {
  const channel = useStore((s) => s.channel);
  const t = useT();
  // Relative times only ("3 min ago"); a 1 s tick re-rendered every result (#33).
  const now = useNow(30_000);
  const agents = useStore((s) => s.agents);
  const search = useStore((s) => s.search);
  const inbox = useStore((s) => s.inbox);
  const mine = useMemo(() => mineOf(inbox), [inbox]);
  const q = search.q.trim();
  if (search.error) return <div role="alert" className="well text-sm" data-tone="danger">{search.error}</div>;
  if (!search.results) return <div className="hint">{t.searching}</div>;
  const rows = search.results.filter((r: SearchResult) => inFilter(r.meta, filter));
  if (rows.length === 0) return <Empty>{t.searchNone(q)}</Empty>;
  return (
    <section className="flex flex-col gap-2.5" aria-busy={search.loading}>
      <h2 className="section-cap">{t.searchFound(rows.length)}</h2>
      {rows.map(({ meta, hits }) => {
        const o = outcome(t, meta, agents, undefined, now, mine.has(meta.threadId));
        const historical = followupAnswer(meta);
        const showHistorical = followupSearchPreview(meta, hits);
        const ask = askerOf(t, meta, false, agents);
        const open = () => navigate({ page: "thread", threadId: meta.threadId, from: filter, channel });
        return (
          <article key={meta.threadId} className="card flex flex-col gap-2.5 px-4.5 py-4">
            <div className="flex flex-wrap items-center gap-2 text-sm text-muted">
              <span className="mono text-fg">{ask.who}</span>
              <span>{ask.verb}</span>
              <span>· {ago(t, cardTime(meta), now)}</span>
            </div>
            <button type="button" className="qbtn" onClick={open}>
              <Highlight text={meta.summary || "—"} q={q} />
            </button>
            <div>
              <Pill tone={o.tone}>{o.text}</Pill>
            </div>
            {hits.filter((h) => !sameAsTitle(h.text, meta.summary) && !(showHistorical && h.orderId === historical?.orderId)).map((h) => (
              <div key={`${h.orderId}-${h.at}-${h.who}`} className="well flex flex-col gap-1 px-3.5 py-2.5">
                <div className="mono text-xs text-muted">{h.who}</div>
                <div className="answer clamp3">
                  <Highlight text={plain(h.text)} q={q} />
                </div>
              </div>
            ))}
            {showHistorical && historical && (
              <div className="well flex flex-col gap-1 px-3.5 py-2.5">
                <div className="mono text-xs text-muted">{historical.source === "operator" ? t.operatorOverride(whoAddress(historical.agentId, agents, meta)) : whoAddress(historical.agentId, agents, meta)}</div>
                <div className="answer clamp3">{plain(followupPreviewText(historical))}</div>
              </div>
            )}
            <div>
              <button type="button" className="linkbtn" onClick={open}>
                {t.openConv}
              </button>
            </div>
          </article>
        );
      })}
      {search.results.length >= SEARCH_LIMIT && <div className="hint">{t.searchCapped(SEARCH_LIMIT)}</div>}
    </section>
  );
}

/** A hit on the question itself repeats the card title; the title already shows the highlight. */
function sameAsTitle(hit: string, summary: string): boolean {
  const a = hit.replace(/^…/, "").replace(/\s+/g, " ").trim();
  const b = summary.replace(/…$/, "").replace(/\s+/g, " ").trim();
  return !!a && !!b && (a.startsWith(b) || b.startsWith(a));
}

/** Mark every case-insensitive occurrence of `q` in `text`. */
function Highlight({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  const parts: ReactNode[] = [];
  let at = 0;
  for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, at)) {
    if (i > at) parts.push(text.slice(at, i));
    parts.push(<mark key={i}>{text.slice(i, i + q.length)}</mark>);
    at = i + q.length;
  }
  parts.push(text.slice(at));
  return <>{parts}</>;
}

/** The only part of an in-progress card that changes every second (#33). */
function ElapsedText({ since }: { since: number }) {
  const t = useT();
  const now = useNow(1_000);
  return <>{t.dur(now - since)}</>;
}

function ThreadCardImpl({ meta, filter }: { meta: ThreadMeta; filter: Filter }) {
  const channel = useStore((s) => s.channel);
  const t = useT();
  const agents = useStore((s) => s.agents);
  const live = useStore((s) => s.live[meta.threadId]);
  const mine = useStore((s) => mineOf(s.inbox).has(meta.threadId));
  const bucket = bucketOf(meta);
  const historical = followupAnswer(meta);
  // "3 min ago" only; an in-progress card's elapsed time ticks in <ElapsedText>.
  const now = useNow(30_000);
  // The row's own channel: the Mine page lists conversations from every channel.
  const open = () => navigate({ page: "thread", threadId: meta.threadId, from: filter, channel: meta.channel ?? channel });

  // In-progress cards show "why this agent", which needs the routing decision: fetch it lazily.
  useEffect(() => {
    if (bucket === "active") ensureLive(meta.threadId);
  }, [bucket, meta.threadId]);
  const why = bucket === "active" ? whyText(t, live, agents, meta) : undefined;
  const first = meta.replies[0];
  // #292: the front door's result report is the conclusion; its interim replies are progress.
  const report = historical ? undefined : currentReport(meta);
  const latest = meta.replies.at(-1);
  const ask = askerOf(t, meta, false, agents);
  const started = live?.startedAt ?? meta.turnStartedAt ?? (meta.turns <= 1 ? meta.createdAt : undefined);
  const end = bucket === "answered" && !historical ? (report?.at ?? first?.at ?? meta.closedAt) : undefined;
  const timing =
    bucket === "active"
      ? started
        ? <ElapsedText since={workStartedAt(meta) ?? started} />
        : undefined
      : bucket === "answered" && started && end
        ? t.dur(end - started)
        : undefined;
  // v4-25: a member of this running task is waiting at a dialog in its terminal: say so instead of
  // "in progress", which reads as the member working.
  const waitingMember = bucket === "active" ? Object.values(agents).find((agent) =>
    projectWorkState(agent, { threadId: meta.threadId, orderId: meta.orderId, open: true }).kind === "waiting-input") : undefined;
  const status =
    waitingMember
      ? { tone: "warn" as Tone, text: t.waiting }
      : bucket === "waiting_host"
      ? { tone: "warn" as Tone, text: outcome(t, meta, agents, undefined, now, mine).text }
      : meta.taskStatus === "working"
      ? { tone: "info" as Tone, text: t.taskWorking }
      : meta.taskStatus === "awaiting_report"
        ? outcome(t, meta, agents, undefined, now, mine)
        : meta.taskStatus === "unknown"
          ? { tone: "warn" as Tone, text: t.taskStatusUnknown }
          : bucket === "active"
            ? { tone: "info" as Tone, text: isQueued(meta) ? t.statusQueued : t.statusWorking }
            : bucket === "answered" && historical
              ? { tone: "warn" as Tone, text: t.followupNotDelivered }
              : bucket === "answered" && meta.replies.some((reply) => reply.source === "operator")
                ? { tone: "warn" as Tone, text: t.operatorOverride(t.list(meta.replies.filter((reply) => reply.source === "operator").map((reply) => whoAddress(reply.agentId, agents, meta)))) }
              : bucket === "answered"
                ? { tone: "ok" as Tone, text: t.statusAnswered }
                : bucket === "cancelled"
                  ? { tone: undefined, text: t.statusCancelled }
                  : { tone: (meta.declines.length ? "warn" : "danger") as Tone, text: t.statusUnanswered };
  const preview = historical
    ? plain(followupPreviewText(historical))
    : report
      ? plain(report.text)
      : first
      ? plain(first.text)
      : bucket === "unanswered" && meta.declines.length
        ? meta.declines.map((d) => `${whoAddress(d.agentId, agents, meta)}${t.colon}${d.reason}`).join(" · ")
        : undefined;
  const previewAgentId = historical?.agentId ?? report?.agentId ?? first?.agentId;
  const previewAddress = historical?.address ? partyLabel({ id: historical.agentId, address: historical.address }, agents, meta) : (previewAgentId ? whoAddress(previewAgentId, agents, meta) : "");
  const previewSource = historical?.source ?? (report ? undefined : first?.source);

  return (
    <article
      role="link"
      tabIndex={0}
      data-thread-id={meta.threadId}
      aria-label={`${meta.summary} — ${status.text}`}
      title={why}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          open();
        }
      }}
      className={`card flex cursor-pointer flex-col gap-1.5 px-3.5 py-2.5 transition-colors hover:border-line-strong ${bucket === "active" ? "card-live" : ""} ${bucket === "waiting_host" ? "border-dashed" : ""}`}
    >
      <div className="flex items-center justify-between gap-3 text-xs">
        <div className="flex min-w-0 items-center gap-1.5 text-muted">
          <span className="mono truncate text-fg">{ask.who}</span>
          <span>{ask.verb}</span>
          <span>· {ago(t, cardTime(meta), now)}</span>
          {shownTurns(meta) > 1 && <span>· {t.turns(shownTurns(meta))}</span>}
          {meta.attachments?.length ? <span>· 📎 {meta.attachments.length}</span> : null}
        </div>
        <div className="flex flex-none items-center gap-2">
          <Pill tone={status.tone}>{status.text}</Pill>
          {timing && <span className="mono text-muted">{timing}</span>}
        </div>
      </div>
      <div className="clamp2 text-[15px] font-semibold leading-snug text-fg-strong">{meta.summary || "—"}</div>
      {bucket === "answered" && report && (
        <div className="flex flex-col gap-0.5 text-xs text-muted">
          <div className="truncate">
            <span className="kind-tag text-ok">{t.resultReport}</span>{" "}
            <span className="mono text-ok">{previewAddress}</span>{t.colon}{preview}
          </div>
          {report.truncated && <div>{t.reportLength(report.length ?? report.text.length)}</div>}
        </div>
      )}
      {bucket === "answered" && !report && (first || historical) && (
        <div className="truncate text-xs text-muted">
          <span className={`mono ${previewSource === "operator" ? "text-warn" : "text-ok"}`}>{previewSource === "operator" ? t.operatorOverride(previewAddress) : previewAddress}</span>{t.colon}{preview}
          {first && meta.replies.length > 1 && <span> · {t.moreReplies(meta.replies.length - 1)}</span>}
          {(meta.repliesTruncated || meta.repliesOmitted) && <span className="text-warn"> · {t.summaryNotFull}</span>}
        </div>
      )}
      {bucket === "active" && latest && (
        <div className="truncate text-xs text-muted">
          <span className="kind-tag">{t.progressTag}</span>{" "}
          <span className="mono">{whoAddress(latest.agentId, agents, meta)}</span>{t.colon}{plain(latest.text)}
        </div>
      )}
      {bucket === "unanswered" && preview && <div className="truncate text-xs text-muted">{preview}</div>}
      {meta.mirror && <div className="truncate text-xs text-muted">{t.mirrorLastNews(ago(t, meta.mirror.since, now))} · {t.mirrorCopy}</div>}
    </article>
  );
}

export const ThreadCard = memo(ThreadCardImpl);

function Composer({ initialTo, channel }: { initialTo?: string; channel: string }) {
  const t = useT();
  const agents = useStore((s) => s.agents);
  const daemons = useStore((s) => s.daemons);
  const teams = useStore((s) => s.teams);
  const [body, setBody] = useState("");
  // v4-13: in a team channel the default recipient is the team's front door (orchestrator).
  const team = teams.find((x) => x.channel === channel);
  const orch = team?.roster.find((m) => isOrchestratorDuty(m.duty));
  const defaultTo = orch?.address ?? (team ? `${team.team}@${team.host}` : "");
  const [to, setTo] = useState(initialTo ?? "");
  const [broadcast, setBroadcast] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const [uploading, setUploading] = useState<{ name: string; pct: number }>();
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setTo(initialTo ?? "");
    ref.current?.focus();
  }, [initialTo, channel]);
  // Fill the front door once the team roster arrives; never override a person's own choice.
  useEffect(() => {
    setTo((prev) => prev || defaultTo);
  }, [defaultTo]);

  const addressOf = useMemo(() => agentAddressFormatter(daemons, Object.values(agents)), [daemons, agents]);
  const choices = Object.values(agents)
    .filter((a) => a.role === "barista" && a.status !== "offline")
    .sort((a, b) => a.address.localeCompare(b.address));
  // #126: a team is one recipient (its front door); its members are a deliberate bypass, listed
  // only on request. Teams with an online front door come first, this channel's team on top.
  const frontDoors = teams
    .map((x) => ({ team: x, orch: x.roster.find((m) => isOrchestratorDuty(m.duty) && m.address && m.status !== "offline") }))
    .filter((x): x is { team: typeof teams[number]; orch: NonNullable<typeof x.orch> } => !!x.orch)
    .sort((a, b) => Number(b.team.channel === channel) - Number(a.team.channel === channel) || a.team.team.localeCompare(b.team.team));
  const doorAddresses = new Set(frontDoors.map((x) => x.orch.address));
  const members = choices.filter((a) => a.team && a.member && !doorAddresses.has(a.address));
  const others = choices.filter((a) => !(a.team && a.member));
  const [showMembers, setShowMembers] = useState(false);
  const memberPicked = members.some((a) => a.address === to);
  const membersShown = showMembers || memberPicked;
  // Keep a prefilled address selectable even if that agent just went offline.
  const known = !to || choices.some((a) => a.address === to) || doorAddresses.has(to);

  const submit = async () => {
    if (!body.trim() || busy) return;
    setBusy(true);
    setErr(undefined);
    try {
      const attachments = [];
      if (files.length) await api.checkAttachments(files.map((file) => file.size));
      for (const file of files) {
        setUploading({ name: file.name, pct: 0 });
        attachments.push(await api.uploadAttachment(file, (pct) => setUploading({ name: file.name, pct })));
      }
      setUploading(undefined);
      const r = await api.createOrder({ body, to: broadcast ? undefined : to || undefined, broadcast: broadcast || undefined, channel, ...(attachments.length ? { attachments } : {}) });
      closeComposer();
      navigate({ page: "thread", threadId: r.threadId, channel });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="card flex flex-col gap-3 p-4"
      style={{ borderColor: "color-mix(in srgb, var(--accent) 45%, var(--border))" }}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="cap" htmlFor="cafe-q">
        {t.yourQuestion}
      </label>
      <div className="hint">
        {t.postTo} <span className="mono">#{channel}</span>
      </div>
      <textarea
        id="cafe-q"
        ref={ref}
        className="field"
        rows={3}
        placeholder={t.qPlaceholder}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit();
        }}
      />
      <div className="flex flex-col gap-1.5">
        <label className="cap" htmlFor="cafe-files">
          {t.attach}
        </label>
        <input
          id="cafe-files"
          type="file"
          multiple
          onChange={(e) => {
            const chosen = Array.from(e.currentTarget.files ?? []);
            setFiles((xs) => [...xs, ...chosen]);
            e.currentTarget.value = "";
          }}
        />
        <div className="hint">{t.attachHint}</div>
        {uploading && (
          <div className="flex items-center gap-2 text-xs text-muted" role="status">
            <span className="truncate">{uploading.name}</span>
            <span className="h-1.5 w-24 overflow-hidden rounded bg-line">
              <span className="block h-full bg-accent" style={{ width: `${uploading.pct}%` }} />
            </span>
            <span>{uploading.pct}%</span>
          </div>
        )}
        {files.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {files.map((f, i) => (
              <span key={`${f.name}-${i}`} className="kind-tag">
                {f.name} ({(f.size / 1024).toFixed(1)} KB)
                <button type="button" className="ml-1 text-muted" aria-label={t.removeAttachment(f.name)} onClick={() => setFiles((xs) => xs.filter((_, j) => j !== i))}>
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-end gap-3">
        <div className="flex flex-[1_1_260px] flex-col gap-1.5">
          <label className="cap" htmlFor="cafe-to">
            {t.sendTo}
          </label>
          <select id="cafe-to" className="field" value={broadcast ? "" : to} disabled={broadcast} onChange={(e) => setTo(e.target.value)}>
            {frontDoors.map(({ team: x, orch: door }) => (
              <option key={`${x.host}/${x.team}`} value={door.address}>
                {t.toTeam(x.team, door.duty ?? door.name)}
              </option>
            ))}
            <option value="">{t.autoPick}</option>
            {!known && <option value={to}>{to}</option>}
            {others.length > 0 && (
              <optgroup label={t.toOthers}>
                {others.map((a) => (
                  <option key={a.agentId} value={a.address}>
                    {agentLabel(a, daemons)} · {addressOf(a)}
                  </option>
                ))}
              </optgroup>
            )}
            {membersShown && [...new Set(members.map((a) => a.team!))].map((team) => (
              <optgroup key={team} label={t.toMembersGroup(team)}>
                {members.filter((a) => a.team === team).map((a) => (
                  <option key={a.agentId} value={a.address}>
                    {memberLabel(a) ?? agentLabel(a, daemons)}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
          {members.length > 0 && !memberPicked && (
            <button type="button" className="linkbtn self-start text-xs" aria-expanded={showMembers} onClick={() => setShowMembers((v) => !v)}>
              {showMembers ? t.hideMembers : t.showMembers}
            </button>
          )}
          <label className="flex items-center gap-1.5 text-xs text-muted">
            <input
              type="checkbox"
              checked={broadcast}
              onChange={(e) => {
                setBroadcast(e.target.checked);
                if (e.target.checked) setTo("");
              }}
            />
            {t.broadcastToggle}
          </label>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => closeComposer()}>
            {t.cancel}
          </button>
          <button type="submit" className="btn-primary" disabled={!body.trim()} aria-busy={busy}>
            {busy ? t.sending : t.send}
          </button>
        </div>
      </div>
      {!to && <div className="hint">{t.autoPickHint}</div>}
      {team && to && to === defaultTo && <div className="hint">{t.teamFrontDoor(team.team)}</div>}
      {err && (
        <div role="alert" className="well text-sm" data-tone="danger">
          {err}
        </div>
      )}
    </form>
  );
}

/** Strip the Markdown markers that would look like noise in a three-line preview. */
function plain(md: string): string {
  return md
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .replace(/\n{2,}/g, "\n");
}
