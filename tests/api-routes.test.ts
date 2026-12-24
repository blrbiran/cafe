import { describe, expect, it } from "vitest";
import { apiRouteFor, apiRouteList } from "../packages/daemon/src/server.ts";

/**
 * Round 92 (#319 v9 D): `api()` became a route table. The expected list below was parsed from the
 * if-chain it replaced, in that order — a route added, dropped or re-ordered shows up here.
 */
const BEFORE: string[] = [
  "GET /api/health",
  "GET /api/metrics",
  "GET /api/router/models",
  "POST /api/router",
  "POST /api/router/settings",
  "GET /api/events/history",
  "GET /api/events",
  "GET /api/snapshot",
  "POST /api/tls/renew",
  "GET /api/tls",
  "POST /api/host/join-command",
  "POST /api/host/invites",
  "POST /api/tls/challenge",
  "POST /api/tls/leaf",
  "GET /api/agents",
  "POST /api/host",
  "POST /api/hosts/rename",
  "POST /api/hosts/address",
  "POST /api/hosts/forget",
  "GET /api/hosts/removed",
  "POST /api/hosts/test",
  "POST /api/hosts/reconnect",
  "POST /api/agents/rename",
  "GET /api/routing/hints",
  "GET /api/routing/stats",
  "GET /api/daemons",
  "GET /api/connectors",
  "GET /api/settings",
  "GET /api/config",
  "GET /api/update",
  "POST /api/config",
  "GET /api/doctor",
  "POST /api/artifacts/preflight",
  "POST /api/artifacts",
  "GET /api/artifacts/orphans",
  "DELETE /api/artifacts/orphans",
  "GET ^\\/api\\/artifacts\\/([^/]+)$",
  "POST /api/owner/pair-codes",
  "POST /api/owner/pair",
  "DELETE /api/owner/pair",
  "POST /api/owner/unlink-all",
  "GET /api/owner",
  "GET /api/inbox",
  "GET /api/threads",
  "GET /api/search",
  "POST /api/prune",
  "GET /api/channels",
  "POST ^\\/api\\/channels\\/([^/]+)\\/hidden$",
  "GET ^\\/api\\/channels\\/([^/]+)\\/threads$",
  "GET ^\\/api\\/threads\\/([^/]+)$",
  "POST ^\\/api\\/threads\\/([^/]+)\\/abandon-copy$",
  "POST /api/mirrors/abandon",
  "DELETE ^\\/api\\/threads\\/([^/]+)$",
  "GET ^\\/api\\/threads\\/([^/]+)\\/result$",
  "GET ^\\/api\\/threads\\/([^/]+)\\/stream$",
  "POST /api/orders",
  "POST ^\\/api\\/threads\\/([^/]+)\\/clarifications\\/([^/]+)\\/answer$",
  "POST /api/operator/rotate",
  "POST ^\\/api\\/threads\\/([^/]+)\\/orders\\/([^/]+)\\/report$",
  "POST ^\\/api\\/threads\\/([^/]+)(?:\\/orders\\/([^/]+))?\\/cancel$",
  "GET ^\\/api\\/threads\\/([^/]+)\\/orders\\/([^/]+)\\/stop$",
  "POST ^\\/api\\/threads\\/([^/]+)\\/orders\\/([^/]+)\\/stop$",
  "POST ^\\/api\\/threads\\/([^/]+)(?:\\/orders\\/([^/]+))?\\/reply$",
  "DELETE ^\\/api\\/agents\\/([^/]+)$",
  "POST /api/team-relocate",
  "DELETE ^\\/api\\/team-paths\\/([a-zA-Z0-9-]+)$",
  "DELETE ^\\/api\\/team-tui-reservations\\/([a-zA-Z0-9-]+)$",
  "GET /api/team-tui-reservations",
  "GET /api/team-paths",
  "POST /api/team-paths",
  "POST /api/team-sync",
  "POST /api/team-start",
  "POST /api/team-stop",
  "GET /api/leftovers",
  "GET /api/teams",
  "GET /api/team-rosters",
  "DELETE /api/teams",
  "POST /api/teams/prune",
  "* /api/baristas",
  "GET /api/baristas/stopped",
  "POST /api/codex-session",
  "POST /api/root",
  "POST /api/root/settings",
  "POST /api/reload",
  "POST /api/shutdown",
  "POST /api/update/follow",
  "POST /api/update/apply",
  "POST /api/update/rollback",
  "POST /api/drain"
];

/** A representative path for a route: an exact path as-is, a pattern with each group filled in. */
function sample(path: string): string {
  if (!path.startsWith("^")) return path;
  return path.slice(1, -1)
    .replace(/\\\//g, "/")
    .replace("(?:/orders/([^/]+))?", "/orders/o1")
    .replace(/\(\[[^\]]+\]\+\)/g, "x1");
}

describe("the API route table (#319 v9 D)", () => {
  it("declares exactly the routes the if-chain had, in the same order", () => {
    expect(apiRouteList()).toEqual(BEFORE);
  });

  it("answers a method a `*` route does not serve with the if-chain's final 404 (review M7)", async () => {
    const { startDaemon } = await import("./helpers.ts");
    const d = await startDaemon("routes-404", { mode: "root" });
    // A present supervisor, so the request gets past "supervisor disabled" to the method checks.
    (d.daemon as unknown as { supervisor: unknown }).supervisor = { list: () => [], shutdown: async () => {} };
    try {
      const res = await fetch(`http://${d.addr}/api/baristas`, { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(404);
    } finally {
      await d.stop();
    }
  });

  it("resolves every route the way the if-chain's first match did", () => {
    for (const entry of BEFORE) {
      const space = entry.indexOf(" ");
      const method = entry.slice(0, space);
      const path = sample(entry.slice(space + 1));
      expect(path, entry).not.toMatch(/[\^$()\\]/);
      for (const m of method === "*" ? ["GET", "POST", "DELETE"] : [method]) {
        // The old chain: the first declared route whose method and path match.
        const first = BEFORE.find((candidate) => {
          const at = candidate.indexOf(" ");
          const cm = candidate.slice(0, at);
          const cp = candidate.slice(at + 1);
          if (cm !== m && cm !== "*") return false;
          return cp.startsWith("^") ? new RegExp(cp).test(path) : cp === path;
        });
        expect(apiRouteFor(m, path), `${m} ${path}`).toBe(first);
      }
    }
  });
});
