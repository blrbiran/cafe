import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ChannelInfo } from "../api.ts";
import { ago, useT } from "../i18n.ts";
import { chooseChannel, refreshStore } from "../store.ts";
import { useDismiss } from "./useDismiss.ts";

/** Levenshtein distance, capped: only "is it within 2 edits" matters. */
function near(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 2) return false;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]! <= 2;
}

/**
 * #119: a small, busier channel that is a couple of letters from a bigger one (or one a team uses)
 * is probably a typo. Only a hint next to the Hide button; nothing is merged or renamed.
 */
export function typoOf(c: ChannelInfo, all: ChannelInfo[]): string | undefined {
  if (c.name === "default" || c.teams.length || c.name.length < 4) return undefined;
  return all.find((o) => o.name !== c.name && !o.hidden && (o.teams.length > 0 || o.threads > c.threads) && near(c.name, o.name))?.name;
}

/**
 * #119 (prototype docs/prototypes/web-channel-hide-2026-12-01.html): pick a channel and hide or show
 * one again. Same meaning as `cafe channel hide|unhide`: a marker only — no rename, merge or delete;
 * new content or a team using it lists it again; `default` and a team's channel cannot be hidden.
 * `mode="sheet"` is the phone bottom sheet (also picks the channel); `mode="panel"` is the desktop
 * popover next to the sidebar channel selector.
 */
export function ChannelManager({ mode, current, onClose, trigger }: { mode: "panel" | "sheet"; current: string; onClose: () => void; trigger?: React.RefObject<HTMLElement | null> }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [list, setList] = useState<ChannelInfo[]>();
  const [err, setErr] = useState<string>();
  const [confirm, setConfirm] = useState<ChannelInfo>();
  const [busy, setBusy] = useState(false);
  const close = useCallback(() => onClose(), [onClose]);
  useDismiss(ref, true, close, trigger);
  const load = useCallback(() => {
    api.allChannels().then(setList, (e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);

  const setHidden = async (c: ChannelInfo, hidden: boolean) => {
    setBusy(true);
    setErr(undefined);
    try {
      await api.setChannelHidden(c.name, hidden);
      setConfirm(undefined);
      load();
      // The rail selector and the Feed read the store's channel list.
      void refreshStore();
      if (hidden && c.name === current) chooseChannel("default");
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const now = Date.now();
  const visible = (list ?? []).filter((c) => !c.hidden).sort((a, b) => (a.name === "default" ? -1 : b.name === "default" ? 1 : a.name.localeCompare(b.name)));
  const hidden = (list ?? []).filter((c) => c.hidden);
  const row = (c: ChannelInfo) => {
    const typo = typoOf(c, list ?? []);
    const blocked = c.name === "default" ? t.channelCannotHideDefault : c.teams.length ? t.channelCannotHideTeam : undefined;
    const pick = mode === "sheet" ? () => { chooseChannel(c.name); onClose(); } : undefined;
    return (
      <div key={c.name} className="flex items-center justify-between gap-2 border-t border-line py-2">
        <div className="flex min-w-0 flex-col">
          <div className="flex flex-wrap items-center gap-1.5">
            {pick ? (
              <button type="button" className="linkbtn font-semibold text-fg-strong" onClick={pick}>#{c.name}{c.name === current ? " ✓" : ""}</button>
            ) : (
              <span className="font-semibold text-fg-strong">#{c.name}</span>
            )}
            {c.name === "default" && <span className="kind-tag">{t.channelDefaultTag}</span>}
            {c.teams.map((x) => <span key={`${x.host}/${x.team}`} className="kind-tag">{t.channelTeamTag(x.team)}</span>)}
            {typo && <span className="kind-tag text-warn">{t.channelTypo(typo)}</span>}
          </div>
          <div className="hint">
            {t.channelThreadsCount(c.threads)}
            {c.lastActivityAt ? ` · ${ago(t, c.lastActivityAt, now)}` : ""}
          </div>
        </div>
        <button type="button" className="btn-sm flex-none" disabled={!!blocked || busy} title={blocked} onClick={() => setConfirm(c)}>
          {t.channelHide}
        </button>
      </div>
    );
  };

  const box = mode === "sheet"
    ? "fixed inset-x-0 bottom-0 z-40 max-h-[80dvh] overflow-y-auto rounded-t-2xl border-t border-line bg-card px-4 pb-5 pt-3 shadow-lg"
    // Fixed, not absolute: the rail scrolls (overflow) and would clip a popover anchored inside it.
    : "card fixed top-40 z-40 max-h-[70dvh] w-[420px] max-w-[calc(100vw-2rem)] overflow-y-auto px-4 py-3 shadow-lg";
  return (
    <div ref={ref} className={box} style={mode === "panel" ? { left: "calc(var(--nav-width, 280px) + 8px)" } : undefined} role="dialog" aria-label={mode === "sheet" ? t.chooseChannel : t.manageTitle}>
      {mode === "sheet" && <div className="mx-auto mb-2 h-1 w-10 rounded bg-line" aria-hidden="true" />}
      <div className="font-semibold text-fg-strong">{mode === "sheet" ? t.chooseChannel : t.manageTitle}</div>
      {mode === "panel" && <div className="hint mb-1">{t.manageHint}</div>}
      {err && <div role="alert" className="hint text-danger">{err}</div>}
      {!list && !err && <div className="hint">…</div>}
      {visible.map(row)}
      {hidden.length > 0 && (
        <details className="border-t border-line pt-1">
          <summary className="hint cursor-pointer py-1">{t.channelHiddenSection(hidden.length)}</summary>
          {hidden.map((c) => (
            <div key={c.name} className="flex items-center justify-between gap-2 py-1.5">
              <div className="flex min-w-0 flex-col">
                <span className="font-semibold text-fg-strong">#{c.name}</span>
                <span className="hint">{t.channelThreadsCount(c.threads)}{c.hiddenAt ? ` · ${t.channelHiddenOn(new Date(c.hiddenAt).toLocaleDateString())}` : ""}</span>
              </div>
              <button type="button" className="btn-sm flex-none" disabled={busy} onClick={() => void setHidden(c, false)}>{t.channelUnhide}</button>
            </div>
          ))}
        </details>
      )}
      {confirm && (
        <div className="well mt-2 flex flex-col gap-2" role="alertdialog" aria-label={t.channelHideTitle(confirm.name)}>
          <strong className="text-fg-strong">{t.channelHideTitle(confirm.name)}</strong>
          <div className="hint">{t.channelHideBody(confirm.name, confirm.threads)}</div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-sm" onClick={() => setConfirm(undefined)}>{t.cancel}</button>
            <button type="button" className="btn-sm btn-primary" disabled={busy} onClick={() => void setHidden(confirm, true)}>{t.channelHide}</button>
          </div>
        </div>
      )}
    </div>
  );
}
