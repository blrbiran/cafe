import { useSyncExternalStore } from "react";

export type Filter = "all" | "active" | "attention" | "answered" | "unanswered" | "needs_report" | "expired";

export type Route =
  | { page: "feed"; filter: Filter; channel: string; agent?: string }
  | { page: "thread"; threadId: string; from?: Filter; channel?: string }
  | { page: "agents" }
  | { page: "network" }
  | { page: "live" }
  | { page: "mine" }
  | { page: "teams"; team?: TeamRef };

/** #309: one team's drawer on the Teams page; a team is named by its Host, name and channel. */
export type TeamRef = { host: string; team: string; channel: string };

const FILTERS: Filter[] = ["all", "active", "attention", "answered", "unanswered", "needs_report", "expired"];

function filterOf(value: string | null): Filter | undefined {
  return value && FILTERS.includes(value as Filter) ? (value as Filter) : undefined;
}

function channelOf(value: string | null): string {
  return value && /^[a-z0-9_-]{1,64}$/.test(value) ? value : "default";
}

/** #255: an Agent ID (ULID-shaped) or nothing; anything else is ignored rather than echoed. */
function agentOf(value: string | null): string | undefined {
  return value && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined;
}

/** #309: `?host=…&team=…&channel=…` selects a team; any part missing or malformed means no selection. */
function teamOf(q: URLSearchParams): TeamRef | undefined {
  const host = q.get("host");
  const team = q.get("team");
  const channel = q.get("channel");
  const ok = (v: string | null): v is string => !!v && v.length <= 128 && !/[\u0000-\u001f]/.test(v);
  return ok(host) && ok(team) && ok(channel) && /^[a-z0-9_-]{1,64}$/.test(channel) ? { host, team, channel } : undefined;
}

function teamsRoute(q: URLSearchParams): Route {
  const team = teamOf(q);
  return team ? { page: "teams", team } : { page: "teams" };
}

export function parseRoute(hash: string): Route {
  const [path, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const parts = (path ?? "").split("/").filter(Boolean);
  const q = new URLSearchParams(query);
  // #119: `#/channel/<name>/<page>` carries the workspace channel into a page that has no channel
  // of its own (agents, teams, network, live), so switching pages does not fall back to #default.
  if (parts[0] === "channel" && parts[1] && parts[2]) {
    const page = parts[2];
    if (page === "teams") return teamsRoute(q);
    if (page === "agents" || page === "network" || page === "live" || page === "mine") return { page };
  }
  switch (parts[0]) {
    case "agents":
      return { page: "agents" };
    case "network":
      return { page: "network" };
    case "live":
      return { page: "live" };
    case "mine":
      return { page: "mine" };
    case "teams":
      return teamsRoute(q);
    case "feed":
      // #167: `#/feed/channel/<name>` is a shareable deep link; the path segment is the channel.
      if (parts[1] === "channel" && parts[2]) return { page: "feed", filter: filterOf(q.get("filter")) ?? "all", channel: channelOf(decodeURIComponent(parts[2])), ...(agentOf(q.get("agent")) ? { agent: agentOf(q.get("agent")) } : {}) };
      break;
    case "threads":
      if (parts[1]) return { page: "thread", threadId: decodeURIComponent(parts[1]), from: filterOf(q.get("filter")), channel: channelOf(q.get("channel")) };
      break;
  }
  return { page: "feed", filter: filterOf(q.get("filter")) ?? "all", channel: channelOf(q.get("channel")), ...(agentOf(q.get("agent")) ? { agent: agentOf(q.get("agent")) } : {}) };
}

/** The workspace channel of any route (#119): feed/thread carry it directly; other pages use a prefix. */
export function channelOfRoute(hash: string): string {
  const [path, query = ""] = hash.replace(/^#\/?/, "").split("?");
  const parts = (path ?? "").split("/").filter(Boolean);
  if (parts[0] === "channel" && parts[1]) return channelOf(decodeURIComponent(parts[1]));
  if (parts[0] === "feed" && parts[1] === "channel" && parts[2]) return channelOf(decodeURIComponent(parts[2]));
  // #309: on the Teams page `channel=` is the selected team's channel, not the workspace channel.
  if (parts[0] === "teams") return "default";
  return channelOf(new URLSearchParams(query).get("channel"));
}

/** Point a route at a channel: feed/thread carry it in their own query, other pages use a prefix. */
export function withChannel(r: Route, channel: string): string {
  if (r.page === "feed" || r.page === "thread") return hashFor({ ...r, channel });
  const base = hashFor(r);
  // `#/teams?…` becomes `#/channel/<name>/teams?…`: the prefix keeps the page's own query (#309).
  return channel === "default" ? base : `#/channel/${encodeURIComponent(channel)}/${base.replace(/^#\//, "")}`;
}

export function hashFor(r: Route): string {
  switch (r.page) {
    case "agents":
      return "#/agents";
    case "network":
      return "#/network";
    case "live":
      return "#/live";
    case "mine":
      return "#/mine";
    case "teams": {
      if (!r.team) return "#/teams";
      const q = new URLSearchParams({ host: r.team.host, team: r.team.team, channel: r.team.channel });
      return `#/teams?${q.toString()}`;
    }
    case "thread": {
      const q = new URLSearchParams();
      if (r.from && r.from !== "all") q.set("filter", r.from);
      if (r.channel && r.channel !== "default") q.set("channel", r.channel);
      const s = q.toString();
      return `#/threads/${encodeURIComponent(r.threadId)}${s ? `?${s}` : ""}`;
    }
    case "feed": {
      const q = new URLSearchParams();
      if (r.filter !== "all") q.set("filter", r.filter);
      if (r.channel !== "default") q.set("channel", r.channel);
      if (r.agent) q.set("agent", r.agent);
      const s = q.toString();
      return `#/${s ? `?${s}` : ""}`;
    }
  }
}

function subscribe(l: () => void): () => void {
  window.addEventListener("hashchange", l);
  return () => window.removeEventListener("hashchange", l);
}

/**
 * #255: give the landing page a real URL. An empty hash used to render the Feed without a route, so
 * refresh/share/back could not express the current view. Replace (not push) so the first entry is
 * canonical without adding a history step.
 */
export function canonicalizeRoute(): void {
  if (location.hash && location.hash !== "#") return;
  try {
    history.replaceState(null, "", `${location.pathname}${location.search}#/`);
  } catch {
    location.hash = "#/";
  }
}

export function useRoute(): Route {
  const hash = useSyncExternalStore(subscribe, () => location.hash);
  return parseRoute(hash);
}

export function navigate(r: Route): void {
  location.hash = hashFor(r);
}