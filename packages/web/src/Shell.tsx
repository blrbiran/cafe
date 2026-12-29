import { useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { AgentRecord, DaemonRecord } from "@cafe/protocol";
import { agentKey, workChannel } from "@cafe/protocol/names";
import { api } from "./api.ts";
import { chooseChannel, hubLinkOf, refreshStore, useStore } from "./store.ts";
import { bucketOf } from "./outcome.ts";
import { ChannelManager } from "./ui/ChannelManager.tsx";
import { teamsIn } from "./teams.ts";
import { groupAgents, inAgentRail } from "./agents.ts";
import { agentLabel, hostLabel, memberLabel } from "./display.ts";
import { hashFor, withChannel, channelOfRoute, type Route } from "./route.ts";
import { setLang, useLang, useT } from "./i18n.ts";
import { applyTheme, readTheme, type Theme } from "./theme.ts";
import { Dot, KindTag, Pill } from "./ui/bits.tsx";
import { SettingsDrawer } from "./ui/SettingsDrawer.tsx";
import { useDismiss } from "./ui/useDismiss.ts";
import { ConnectorSidebar } from "./ui/ConnectorStatusPanel.tsx";

function CafeIcon() {
  return (
    <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4 9h12v5a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5V9z" />
      <path d="M16 10h1.5a2.5 2.5 0 0 1 0 5H16" />
      <path d="M8 3c0 1.5 1 1.5 1 3M12 3c0 1.5 1 1.5 1 3" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 .6 1.7 1.7 0 0 0-.4 1.1V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-.44-1.16 1.7 1.7 0 0 0-1.87-.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-.6-1 1.7 1.7 0 0 0-1.1-.4H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.16-.44 1.7 1.7 0 0 0 .34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-.6 1.7 1.7 0 0 0 .4-1.1V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 .44 1.16 1.7 1.7 0 0 0 1.87.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.25.37.63.63 1.06.72H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5.88z" />
    </svg>
  );
}

const AGENTS_OPEN_KEY = "cafe.nav.agentsOpen";

/**
 * Sidebar width (#62). `--nav-width` is the single source of truth: the nav's own width and the
 * wide-screen drawer geometry (`calc(100vw - var(--nav-width) - 680px)`) both read it, so they can
 * never disagree. The person can drag the divider; the value is remembered per browser.
 */
const NAV_WIDTH_KEY = "cafe.nav.width";
const NAV_WIDTH_DEFAULT = 300;
const NAV_WIDTH_MIN = 240;
const NAV_WIDTH_MAX = 420;

const clampNavWidth = (px: number) => Math.round(Math.min(NAV_WIDTH_MAX, Math.max(NAV_WIDTH_MIN, px)));

function readNavWidth(): number {
  try {
    const saved = Number(localStorage.getItem(NAV_WIDTH_KEY));
    if (Number.isFinite(saved) && saved > 0) return clampNavWidth(saved);
  } catch {
    // private mode / storage disabled: the default still applies
  }
  return NAV_WIDTH_DEFAULT;
}

function saveNavWidth(px: number): void {
  try {
    localStorage.setItem(NAV_WIDTH_KEY, String(px));
  } catch {
    // the drag still works for this visit
  }
}

function readAgentsOpen(): boolean {
  try {
    const saved = localStorage.getItem(AGENTS_OPEN_KEY);
    if (saved !== null) return saved === "1";
  } catch {
    // ignore
  }
  return typeof window === "undefined" || !window.matchMedia("(max-width: 760px)").matches;
}

/** #126: one rail row for a whole roster — the team name, its channel and how many members are up. */
function NavTeam({ group, daemons, t }: { group: Extract<ReturnType<typeof groupAgents>[number], { kind: "team" }>; daemons: DaemonRecord[]; t: ReturnType<typeof useT> }) {
  const online = group.members.filter((m) => m.status !== "offline").length;
  const duties = group.duties.join(" · ");
  const running = group.members.find((m) => m.currentThread);
  return (
    <a className="nav-subagent" href={hashFor({ page: "feed", filter: "all", channel: group.channel })} title={`${group.team} · ${hostLabel(group.host, daemons)}`}>
      <Dot tone={online > 0 ? "ok" : undefined} />
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-semibold text-fg-strong">{group.team}</span>
          <span className="kind-tag">#{group.channel}</span>
        </div>
        <div className="truncate text-[10px] text-muted">{duties || `${group.total}`}</div>
      </div>
      <span className={`text-[10px] ${group.launchFailed ? "text-warn" : online > 0 ? "text-ok" : "text-muted"}`}>
        {group.backgroundStopped ? t.teamBackgroundStopped : group.launchFailed ? t.teamLaunchFailed : running ? t.busy : `${online}/${group.total}`}
      </span>
    </a>
  );
}

/**
 * One Agent in the nav sublist, with the same actions as its card on the Agents page (#45).
 * The menu opens on right-click (or the keyboard context-menu keys); a visible ⋯ button
 * would land on a second grid row and clutter the compact list.
 */
function NavAgent({ a, daemons }: { a: AgentRecord; daemons: DaemonRecord[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string>();
  const menuRef = useRef<HTMLDivElement>(null);
  useDismiss(menuRef, open, () => setOpen(false));
  const act = async (fn: () => Promise<unknown>) => {
    setErr(undefined);
    try {
      await fn();
      await refreshStore();
      setOpen(false);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const rename = () => {
    setOpen(false);
    const v = prompt(t.settingsNewName, a.displayName ?? a.name);
    if (v?.trim()) void act(() => api.renameAgent(a.address, v.trim()));
  };
  const addAlias = () => {
    setOpen(false);
    const v = prompt(t.settingsAliasPh);
    if (v?.trim()) void act(() => api.aliasAgent(a.address, v.trim()));
  };
  // #259, #564, #569: the row opens this Agent's conversations where it works, not in the channel that
  // happens to be open (there it often has none). The ⋯ trigger inside stops propagation so the menu is not a link
  // click. Right-click / Shift+F10 still opens the same menu.
  const href = hashFor({ page: "feed", filter: "all", channel: workChannel(a), agent: agentKey(a.address) });
  const label = agentLabel(a, daemons);
  return (
    <a
      className="nav-subagent relative"
      href={href}
      aria-label={t.navAgentConversations(label)}
      title={a.address}
      onContextMenu={(e) => {
        e.preventDefault();
        setOpen(true);
      }}
      onKeyDown={(e) => {
        if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
          e.preventDefault();
          setOpen(true);
        }
      }}
      onClick={() => setOpen(false)}
    >
      <Dot tone={a.status === "offline" ? undefined : a.status === "busy" ? "info" : "ok"} />
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-sm font-semibold text-fg-strong">{agentLabel(a, daemons)}</span>
          <KindTag a={a} />
        </div>
        <div className="flex items-baseline gap-1.5 text-[10px] text-muted">
          <span className="truncate" title={a.address}>{memberLabel(a) ?? a.name}</span>
          <span className={`shrink-0 ${a.status === "offline" ? "text-muted" : a.status === "busy" ? "text-info" : "text-ok"}`}>
            {a.status === "offline" ? t.offline : a.status === "busy" ? t.busy : t.idle}
          </span>
        </div>
      </div>
      {/* #253: the row itself is not clickable, so give the menu a real, visible affordance. */}
      <button
        type="button"
        className="nav-agent-more"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`${t.agentActions}: ${agentLabel(a, daemons)}`}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        ⋯
      </button>
      {open && (
        <div ref={menuRef} className="well absolute right-1 top-full z-20 flex min-w-32 flex-col gap-1 p-1 text-xs shadow-lg">
          <button type="button" className="btn-sm text-left" onClick={rename}>
            {t.rename}
          </button>
          <button type="button" className="btn-sm text-left" onClick={addAlias}>
            {t.addAlias}
          </button>
          <button type="button" className="btn-sm text-left" onClick={() => void navigator.clipboard?.writeText(a.address).catch(() => {})}>
            {t.copyAddress}
          </button>
          {/* #255/#253: the row itself stays a menu trigger, but a person can now jump to this
              Agent's conversations from it. */}
          {/* Not an <a>: the row is already the link, and a link inside a link is invalid HTML. */}
          <button type="button" className="btn-sm text-left" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setOpen(false); location.hash = href.slice(href.indexOf("#") + 1); }}>
            {t.showConversations}
          </button>
        </div>
      )}
      {err && <div className="absolute right-1 top-full z-20 mt-24 w-48 rounded bg-danger/10 p-1 text-[10px] text-danger">{err}</div>}
    </a>
  );
}

export function Shell({
  route,
  children,
  detail,
  detailOpen,
  settingsOpen,
  settingsClosing,
  onOpenSettings,
  onCloseSettings,
  onBlankClick,
  onScrim,
}: {
  route: Route;
  children: ReactNode;
  detail?: ReactNode;
  detailOpen: boolean;
  settingsOpen: boolean;
  settingsClosing: boolean;
  onOpenSettings: () => void;
  onCloseSettings: () => void;
  onBlankClick: (e: ReactMouseEvent<HTMLElement>) => void;
  onScrim: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const host = useStore((s) => s.host);
  const displayName = useStore((s) => s.displayName);
  const webStale = useStore((s) => s.webStale);
  const pageStale = useStore((s) => s.pageStale);
  const isRoot = useStore((s) => s.isRoot);
  const hub = useStore((s) => hubLinkOf(s).kind);
  const connected = useStore((s) => s.connected);
  const agents = useStore((s) => s.agents);
  const threads = useStore((s) => s.threads);
  const daemons = useStore((s) => s.daemons);
  const [theme, setTheme] = useState<Theme>(readTheme);
  const [navWidth, setNavWidth] = useState<number>(readNavWidth);
  const navWidthRef = useRef(navWidth);
  navWidthRef.current = navWidth;
  /** Drag the divider (#62): pointer moves resize; pointerup persists once, not per frame. */
  const startNavResize = (e: React.PointerEvent<HTMLElement>) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = navWidthRef.current;
    const move = (ev: PointerEvent) => {
      const next = clampNavWidth(startWidth + ev.clientX - startX);
      navWidthRef.current = next;
      setNavWidth(next);
    };
    const end = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", end);
      window.removeEventListener("pointercancel", end);
      document.body.style.removeProperty("cursor");
      document.body.style.removeProperty("user-select");
      saveNavWidth(navWidthRef.current);
    };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", end);
    window.addEventListener("pointercancel", end);
  };
  const resetNavWidth = () => {
    navWidthRef.current = NAV_WIDTH_DEFAULT;
    setNavWidth(NAV_WIDTH_DEFAULT);
    saveNavWidth(NAV_WIDTH_DEFAULT);
  };
  // Open by default on desktop so the registered Baristas are visible at a glance;
  // on a narrow screen it would cover the page, so it starts collapsed there.
  const [agentsOpen, setAgentsOpen] = useState(readAgentsOpen);
  const [manageOpen, setManageOpen] = useState(false);
  const manageBtn = useRef<HTMLButtonElement>(null);
  const toggleAgents = () =>
    setAgentsOpen((v) => {
      const next = !v;
      try {
        localStorage.setItem(AGENTS_OPEN_KEY, next ? "1" : "0");
      } catch {
        // private mode / storage disabled: the toggle still works for this visit
      }
      return next;
    });

  // v4-20: a copy waiting on an offline machine is not in progress here.
  const active = threads.filter((x) => bucketOf(x) === "active").length;
  const agentList = useMemo(() => Object.values(agents), [agents]);
  const baristas = useMemo(() => agentList.filter((a) => a.role === "barista"), [agentList]);
  // An offline team still has a rail row unless this Home explicitly stopped its background members.
  const rosters = useStore((s) => s.teamNavigation ?? s.teams);
  const rail = useMemo(() => groupAgents(baristas, rosters).filter((group) => inAgentRail(group, host)), [baristas, rosters, host]);
  // #119: the channel is workspace-wide; a page without one reads it from the URL prefix.
  const navChannel = channelOfRoute(window.location.hash);
  const channels = useStore((s) => s.channels);
  const myQuestions = useStore((s) => (s.inbox && !s.inbox.keyless ? s.inbox.questions.length + (s.inbox.questionsOmitted ?? 0) : 0));
  const teamCount = useMemo(() => teamsIn(agentList, rosters).length, [agentList, rosters]);
  const nav: { page: Route["page"]; label: string; count: number; live?: boolean; route: Route }[] = [
    { page: "feed", label: t.navFeed, count: active, live: active > 0, route: { page: "feed", filter: "all", channel: navChannel } },
    // Spec 2026-12-19 one person §4.4: the count is the questions waiting for this viewer.
    { page: "mine", label: t.navMine, count: myQuestions, route: { page: "mine" } },
    { page: "teams", label: t.navTeams, count: teamCount, route: { page: "teams" } },
    { page: "network", label: t.navNetwork, count: daemons.filter((d) => d.online).length, route: { page: "network" } },
    { page: "live", label: t.navLive, count: 0, route: { page: "live" } },
  ];
  const current = route.page === "thread" ? "feed" : route.page;
  // One classification for the hub (shared with the CLI and doctors); a refusal is not "unreachable".
  const liveText = !connected ? t.reconnecting : {
    self: t.liveLocalHub, online: t.liveHubOnline, refused: t.liveHubRefused, offline: t.liveHubOffline, local: t.liveLocalOnly, unknown: t.live,
  }[hub];
  const liveTone = !connected || hub === "refused" ? "danger" : hub === "offline" ? "warn" : "ok";

  return (
    <div
      className={`app relative flex h-dvh overflow-hidden max-md:block max-md:h-auto max-md:overflow-visible ${detailOpen ? "detail-open" : ""} ${settingsOpen ? "settings-open" : ""}`}
      style={{ "--nav-width": `${navWidth}px` } as CSSProperties}
    >
      <nav
        aria-label="cafe"
        className="app-nav box-border flex h-full w-[var(--nav-width)] shrink-0 flex-col gap-4 overflow-y-auto border-r border-line bg-card px-3.5 py-5 max-md:sticky max-md:top-0 max-md:z-20 max-md:h-auto max-md:w-auto max-md:flex-row max-md:items-center max-md:gap-2 max-md:overflow-x-auto max-md:overflow-y-hidden max-md:border-b max-md:border-r-0 max-md:px-3 max-md:py-2"
      >
        <div className="flex flex-col gap-2.5 px-1 max-md:shrink-0 max-md:px-0">
          <div className="flex items-center gap-2 text-fg-strong">
            <CafeIcon />
            <span className="text-lg font-bold">cafe</span>
          </div>
          <div className="well flex flex-col gap-1.5 max-md:hidden">
            <div className="cap">{t.thisMachine}</div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="mono text-sm text-fg-strong">{host ? hostLabel(host, daemons) : displayName || "…"}</span>
              {displayName && displayName !== host && <span className="mono text-[11px] text-muted">{host}</span>}
              {isRoot && (
                <Pill tone="info" dot={false}>
                  {t.hub}
                </Pill>
              )}
            </div>
            <div role="status" className="flex items-center gap-1.5 text-xs text-muted">
              <Dot tone={liveTone} />
              {liveText}
            </div>
          </div>
        </div>

        {channels.length > 0 && (
          <div className="well relative flex flex-col gap-1.5 max-md:hidden">
            <div className="flex items-center justify-between">
              <label className="cap" htmlFor="cafe-rail-channel">{t.channelLabel}</label>
              {/* #119: hide a mistyped or finished channel (a marker; nothing is deleted). */}
              <button ref={manageBtn} type="button" className="linkbtn text-xs" aria-haspopup="dialog" aria-expanded={manageOpen} onClick={() => setManageOpen((v) => !v)}>
                {t.manageChannels}
              </button>
            </div>
            <select id="cafe-rail-channel" className="field" value={navChannel} onChange={(e) => chooseChannel(e.target.value)} aria-label={t.channelLabel}>
              {["default", ...channels.map((c) => c.name).filter((n) => n !== "default")].map((name) => (
                <option key={name} value={name}>#{name}</option>
              ))}
            </select>
            {manageOpen && <ChannelManager mode="panel" current={navChannel} trigger={manageBtn} onClose={() => setManageOpen(false)} />}
          </div>
        )}
        <div className="flex flex-col gap-1 max-md:flex-row">
          {nav.slice(0, 1).map((n) => (
            <a
              key={n.page}
              href={withChannel(n.route, navChannel)}
              aria-current={current === n.page ? "page" : undefined}
              className={`navitem ${current === n.page ? "is-current" : ""}`}
            >
              <span>{n.label}</span>
              <span className="nav-count" data-live={n.live ? "true" : undefined}>
                {n.count}
              </span>
            </a>
          ))}

          <div className="flex flex-col gap-1 max-md:relative max-md:flex-row">
            <button type="button" className="navitem" aria-expanded={agentsOpen} aria-controls="agents-sub" onClick={toggleAgents}>
              <span>{t.navAgents}</span>
              <span className="flex items-center gap-1.5">
                <span className="nav-count">{baristas.length}</span>
                <span className={`chev ${agentsOpen ? "open" : ""}`} aria-hidden="true">
                  ▸
                </span>
              </span>
            </button>
            <div id="agents-sub" className="nav-sublist" hidden={!agentsOpen}>
              {rail.length === 0 && <div className="hint px-2 py-1">{t.agentsEmpty}</div>}
              {rail.map((g) => g.kind === "team"
                ? <NavTeam key={g.key} group={g} daemons={daemons} t={t} />
                : <NavAgent key={g.members[0].agentId} a={g.members[0]} daemons={daemons} />)}
              <a className="nav-sublink" href={withChannel({ page: "agents" }, navChannel)} aria-current={current === "agents" ? "page" : undefined}>
                <span>{t.agentsAll}</span>
                <span aria-hidden="true">→</span>
              </a>
              <ConnectorSidebar />
            </div>
          </div>

          {nav.slice(1).map((n) => (
            <a
              key={n.page}
              href={withChannel(n.route, navChannel)}
              aria-current={current === n.page ? "page" : undefined}
              className={`navitem ${current === n.page ? "is-current" : ""}`}
            >
              <span>{n.label}</span>
              {n.page === "live" ? <span className="nav-live" aria-hidden="true" /> : <span className="nav-count">{n.count}</span>}
            </a>
          ))}
        </div>

        <div className="grow max-md:hidden" />

        <button type="button" className="navitem max-md:shrink-0" onClick={onOpenSettings}>
          <span className="flex items-center gap-2">
            <GearIcon />
            {t.settingsTitle}
          </span>
        </button>

        <div className="flex flex-col gap-2.5 px-1 max-md:hidden">
          <div className="flex items-center justify-between gap-2">
            <span className="cap">{t.language}</span>
            <div className="seg" role="group" aria-label={t.language}>
              <button type="button" aria-pressed={lang === "zh"} onClick={() => setLang("zh")}>
                中文
              </button>
              <button type="button" aria-pressed={lang === "en"} onClick={() => setLang("en")}>
                EN
              </button>
            </div>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="cap">{t.theme}</span>
            <div className="seg" role="group" aria-label={t.theme}>
              {(
                [
                  ["dark", t.themeDark],
                  ["light", t.themeLight],
                  ["system", t.themeSystem],
                ] as [Theme, string][]
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  aria-pressed={theme === k}
                  onClick={() => {
                    setTheme(k);
                    applyTheme(k);
                  }}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        </div>
      </nav>
      {/* The divider is the only resize affordance (#62). It sits over the nav's border, is hidden on
          narrow screens (the nav is a horizontal strip there), and double-click restores the default. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t.navResize}
        aria-valuenow={navWidth}
        aria-valuemin={NAV_WIDTH_MIN}
        aria-valuemax={NAV_WIDTH_MAX}
        title={`${t.navResize} · ${t.navResizeReset}`}
        tabIndex={0}
        className="absolute inset-y-0 z-30 hidden w-1.5 cursor-col-resize hover:bg-accent-subtle focus-visible:bg-accent-subtle max-md:!hidden md:block"
        style={{ left: `calc(${navWidth}px - 3px)` }}
        onPointerDown={startNavResize}
        onDoubleClick={resetNavWidth}
        onKeyDown={(e) => {
          // Keyboard parity for the drag: arrows move 16px, Home restores the default.
          if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
            e.preventDefault();
            const next = clampNavWidth(navWidth + (e.key === "ArrowRight" ? 16 : -16));
            navWidthRef.current = next;
            setNavWidth(next);
            saveNavWidth(next);
          } else if (e.key === "Home") {
            e.preventDefault();
            resetNavWidth();
          }
        }}
      />

      <main onClick={onBlankClick} className="box-border min-w-0 flex-1 overflow-y-auto px-8 pt-7 pb-12 max-md:overflow-visible max-md:px-4 max-md:pb-16">
        <div className="mx-auto flex max-w-[1180px] flex-col gap-5 min-[1600px]:max-w-[1360px] min-[2000px]:max-w-[1560px]">
          {webStale && (
            <div role="status" className="well text-sm" data-tone="warn">
              {t.webStaleHint}
            </div>
          )}
          {pageStale && (
            // #266: this tab runs an older bundle than the daemon serves (distinct from webStale,
            // where the daemon itself is behind the disk). The build names stay in the tooltip.
            <div role="status" className="well flex items-center justify-between gap-3 text-sm" data-tone="warn" title={`${pageStale.loaded} → ${pageStale.served}`}>
              <span>{t.pageStaleHint}</span>
              <button type="button" className="btn-sm shrink-0" onClick={() => location.reload()}>{t.pageStaleReload}</button>
            </div>
          )}
          {children}
        </div>
      </main>

      {detail}
      {settingsOpen && <SettingsDrawer closing={settingsClosing} onClose={onCloseSettings} />}
      <div className="scrim" onClick={onScrim} aria-hidden="true" />
    </div>
  );
}