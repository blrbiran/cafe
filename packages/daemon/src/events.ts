import { ThreadEvent, type ThreadEnvelope } from "@cafe/protocol";
import { RpcError } from "@cafe/protocol/peer";

/** #420: every event type a Thread journal can hold, from the protocol's own union. */
export const EVENT_TYPES: readonly string[] = [...ThreadEvent.optionsMap.keys()].map(String).sort();

/** Filters for the global event stream (`GET /api/events`, `cafe tail`). */
interface EventFilter {
  /** Origin host (`env.host`), not the host that relayed it. */
  host?: string;
  /** Event types to include; undefined = all. */
  types?: string[];
  thread?: string;
  /** Heartbeats are hidden unless explicitly requested. */
  includeHeartbeat?: boolean;
}

/** Events in the ring that came after `lastId`; empty when the id is unknown (too old). */
export function replayAfter(recent: ThreadEnvelope[], lastId?: string): ThreadEnvelope[] {
  if (!lastId) return [];
  const at = recent.findIndex((e) => e.eventId === lastId);
  return at >= 0 ? recent.slice(at + 1) : [];
}

/**
 * #420: a filter that can never match is an error before the stream opens, not a silent wait: an
 * unknown event type, a Thread this Home does not hold, a machine this network does not know.
 */
export function checkEventFilter(filter: EventFilter, known: { hosts: () => readonly string[]; hasThread: (threadId: string) => boolean }): void {
  const unknownTypes = filter.types?.filter((t) => !EVENT_TYPES.includes(t)) ?? [];
  if (unknownTypes.length) throw new RpcError("bad_request", `unknown event type ${unknownTypes.join(", ")}; known types: ${EVENT_TYPES.join(", ")}`);
  if (filter.thread && !known.hasThread(filter.thread)) throw new RpcError("not_found", `no Thread ${filter.thread} here (unknown ID, or not on this Host)`);
  if (filter.host) {
    const hosts = known.hosts();
    if (!hosts.includes(filter.host)) throw new RpcError("bad_request", `no machine '${filter.host}' on this network; known: ${hosts.join(", ")}`);
  }
}

export function parseEventFilter(url: URL): EventFilter {
  const types = (url.searchParams.get("type") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const verbose = url.searchParams.get("verbose") === "1" || url.searchParams.get("heartbeat") === "1";
  return {
    ...(url.searchParams.get("host") ? { host: url.searchParams.get("host")! } : {}),
    ...(types.length ? { types } : {}),
    ...(url.searchParams.get("thread") ? { thread: url.searchParams.get("thread")! } : {}),
    includeHeartbeat: verbose,
  };
}

export function eventMatches(env: ThreadEnvelope, filter: EventFilter): boolean {
  if (!filter.includeHeartbeat && env.event.type === "order.heartbeat") return false;
  if (filter.host && env.host !== filter.host) return false;
  if (filter.thread && env.threadId !== filter.thread) return false;
  if (filter.types && !filter.types.includes(env.event.type)) return false;
  return true;
}