import { useT } from "../i18n.ts";
import { hostLabel } from "../display.ts";
import { confirmPair, dismissPairNotice, useStore } from "../store.ts";

/**
 * Spec 2026-12-19 one person §4.2: a page opened from `cafe web` carries a one-use pair code. It is
 * used only when the person clicks Link here, so a link someone else sent cannot link this browser
 * on its own; then one line says how it went.
 */
export function PairPrompt() {
  const t = useT();
  const pending = useStore((s) => s.pendingPair);
  const notice = useStore((s) => s.pairNotice);
  const host = useStore((s) => s.host);
  const daemons = useStore((s) => s.daemons);
  if (pending) {
    return (
      <div role="dialog" aria-labelledby="cafe-pair-title" className="well flex flex-col gap-2 px-4 py-3 text-sm" data-tone="warn">
        <b id="cafe-pair-title">{t.pairTitle(host ? hostLabel(host, daemons) : "…")}</b>
        <span className="text-muted">{t.pairExplain}</span>
        <div className="flex gap-2">
          <button type="button" className="btn-sm btn-primary" onClick={() => void confirmPair(true)}>{t.pairAccept}</button>
          <button type="button" className="btn-sm" onClick={() => void confirmPair(false)}>{t.pairDecline}</button>
        </div>
      </div>
    );
  }
  if (!notice) return null;
  const text = notice.text === "linked" ? t.pairLinked : notice.text === "unlinked" ? t.pairUnlinked : notice.text;
  return (
    <div role="status" className="well flex items-center justify-between gap-3 px-4 py-2 text-sm" data-tone={notice.tone}>
      <span>{text}</span>
      <button type="button" className="btn-sm" onClick={dismissPairNotice}>{t.settingsClose}</button>
    </div>
  );
}
