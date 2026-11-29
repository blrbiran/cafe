import type { AgentRecord, ThreadMeta } from "@cafe/protocol";

/** The clock label for a list row (`cafe threads`). */
const when = (t: Pick<ThreadMeta, "createdAt" | "closedAt">, time: (at: number) => string): string =>
  t.closedAt === undefined ? `created ${time(t.createdAt)}` : `closed ${time(t.closedAt)}`;

/**
 * One `cafe threads` row (#143). A Notice is fire-and-forget: delivery is the outcome, so it is
 * labelled as a notice rather than left to read like an unanswered question.
 */
export function formatThreadRow(
  t: Pick<ThreadMeta, "threadId" | "status" | "kind" | "createdAt" | "closedAt" | "channel" | "from" | "targets" | "summary">,
  agents: Map<string, AgentRecord>,
  time: (at: number) => string = defaultTime,
): string {
  const channel = (t.channel ?? "default") === "default" ? "" : `#${t.channel} `;
  const targets = t.targets.map((id) => agents.get(id)?.address ?? id).join(",") || "-";
  const kind = t.kind === "notice" ? "notice " : "";
  return `${kind}${t.status.padEnd(9)} ${t.threadId}  ${when(t, time)}  ${channel}${t.from.address} → ${targets}  ${t.summary.replace(/\s+/g, " ").slice(0, 60)}`;
}

function defaultTime(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}