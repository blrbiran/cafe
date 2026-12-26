import type { ReactNode } from "react";
import type { AgentRecord } from "@cafe/protocol";
import { useT } from "../i18n.ts";
import { clockHM, useNow } from "../format.ts";
import type { Tone } from "./tone.ts";
export type { Tone } from "./tone.ts";


export function Dot({ tone }: { tone?: Tone }) {
  return <span className="dot" data-dot={tone} aria-hidden="true" />;
}

/** Time since `since`. Only this re-renders each second, not the card or page around it (#33). */
export function ElapsedText({ since }: { since: number }) {
  const t = useT();
  const now = useNow(1_000);
  return <>{t.dur(now - since)}</>;
}

/** A status pill: dot + plain-language text, coloured by tone. */
export function Pill({ tone, children, dot = true }: { tone?: Tone; children: ReactNode; dot?: boolean }) {
  return (
    <span className="pill" data-tone={tone}>
      {dot && <Dot tone={tone} />}
      {children}
    </span>
  );
}

/**
 * The observer marker (#122): an observer receives digests and never takes an Order. A single-colour
 * line icon in the same language as the sidebar icons, with a readable name instead of a colour emoji.
 */
export function ObserverBadge({ title }: { title?: string }) {
  const t = useT();
  return (
    <span className="observer-badge" title={title ?? t.observerHint} aria-label={t.observer}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z" />
        <circle cx="12" cy="12" r="3" />
      </svg>
      <span>{t.observer}</span>
    </span>
  );
}

export function PageHeader({ title, sub, actions }: { title: string; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        <h1 className="m-0 text-2xl text-fg-strong">{title}</h1>
        {sub && <div className="text-base text-muted">{sub}</div>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

/** A collapsed section with a "▸ / ▾" toggle (delivery log, debug details). */
export function Disclosure({ show, hide, open, onToggle, children }: { show: string; hide: string; open: boolean; onToggle: () => void; children: ReactNode }) {
  return (
    <section className="card flex flex-col gap-2 px-4.5 py-3">
      <button type="button" className="linkbtn text-muted" aria-expanded={open} onClick={onToggle}>
        {open ? hide : show}
      </button>
      {open && <div className="pb-1.5">{children}</div>}
    </section>
  );
}

/** Small key/value grid used on agent and machine cards. */
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <div className="grid grid-cols-[72px_1fr] gap-x-2.5 gap-y-1 text-xs">
      {rows.map(([k, v]) => (
        <FactRow key={k} k={k} v={v} />
      ))}
    </div>
  );
}

function FactRow({ k, v }: { k: string; v: ReactNode }) {
  return (
    <>
      <span className="text-muted">{k}</span>
      <span className="min-w-0 overflow-hidden text-ellipsis text-fg">{v}</span>
    </>
  );
}

/** Which agent runs this Barista (pi, oh-my-pi, Codex, Claude Code, a command). Nothing for agents that do not say. */
export function KindTag({ a }: { a?: Pick<AgentRecord, "agent"> }) {
  const t = useT();
  if (!a?.agent) return null;
  return <span className="kind-tag">{t.agentKind[a.agent] ?? a.agent}</span>;
}

/**
 * v4-25: one member waiting at a dialog in its own terminal. `who` is set when the line names the
 * member (conversation page); `hint` explains what it means for the person. The title is untrusted
 * model text: React renders it as text, never as markup.
 */
export function WaitLine({ waitingFor, who, hint }: { waitingFor: NonNullable<AgentRecord["waitingFor"]>; who?: string; hint?: ReactNode }) {
  const t = useT();
  const since = clockHM(waitingFor.since);
  return (
    <div className="well flex flex-col gap-0.5 px-3 py-2 text-sm" data-tone="warn" role="status">
      <span className="text-fg-strong">{who ? t.waitingWho(who, waitingFor.title, since) : t.waitingLine(waitingFor.title, since)}</span>
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </div>
  );
}
