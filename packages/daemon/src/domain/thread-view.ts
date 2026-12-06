import type { ThreadEnvelope, ThreadMeta } from "@cafe/protocol";

// The journal retains the complete report; the row and the list have independent preview limits.
const REPORT_META_CHARS = 4000;

export function reportPreview(env: Pick<ThreadEnvelope, "orderId" | "at">, ev: { agentId: string; text: string }, afterCancel: boolean, address?: string): NonNullable<ThreadMeta["finalReport"]> {
  const text = ev.text.length > REPORT_META_CHARS ? ev.text.slice(0, REPORT_META_CHARS) : ev.text;
  return {
    orderId: env.orderId, agentId: ev.agentId, at: env.at, text,
    ...(address ? { address } : {}),
    ...(text.length < ev.text.length ? { truncated: true, length: ev.text.length } : {}),
    ...(afterCancel ? { afterCancel: true } : {}),
  };
}

export function currentFinalReport(meta: ThreadMeta): meta is ThreadMeta & { finalReport: NonNullable<ThreadMeta["finalReport"]> } {
  return !!meta.finalReport && meta.finalReport.orderId === meta.orderId;
}

export function clipThreadSummary(meta: ThreadMeta): ThreadMeta {
  const all = meta.replies ?? [];
  const kept = all.slice(-3);
  const clipped = kept.some((r) => String(r.text ?? "").length > 160);
  // r55 (#292): a report of an earlier turn is not this turn's conclusion; the list omits it.
  const { finalReport: _stored, ...state } = meta;
  return {
    ...state,
    replies: kept.map((r) => {
      const text = String(r.text ?? "");
      return { ...r, text: text.length > 160 ? `${text.slice(0, 159)}…` : text };
    }),
    // #212: say when the list view is not the whole story, so a clipped reply is not read as final.
    ...(clipped ? { repliesTruncated: true } : {}),
    ...(all.length > kept.length ? { repliesOmitted: all.length - kept.length } : {}),
    declines: (meta.declines ?? []).slice(-3).map((d) => {
      const reason = String(d.reason ?? "");
      return { ...d, reason: reason.length > 160 ? `${reason.slice(0, 159)}…` : reason };
    }),
    // #292: the list keeps the conclusion visible, clipped like a reply but with its full length.
    ...(currentFinalReport(meta) ? { finalReport: meta.finalReport.text.length > 600
      ? { ...meta.finalReport, text: `${meta.finalReport.text.slice(0, 599)}…`, truncated: true, length: meta.finalReport.length ?? meta.finalReport.text.length }
      : meta.finalReport } : {}),
  };
}
