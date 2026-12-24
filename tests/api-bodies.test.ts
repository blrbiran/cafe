import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Body } from "../packages/daemon/src/api/bodies.ts";
import { apiRouteFor, apiRouteList } from "../packages/daemon/src/server.ts";
import { startDaemon, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

/** Writes that read no JSON body: their input is the path, the query, a header or an upload stream. */
const NO_BODY = [
  "POST /api/artifacts",
  "POST /api/owner/unlink-all",
  "POST /api/threads/x1/abandon-copy",
  "POST /api/operator/rotate",
  "POST /api/threads/x1/orders/x1/cancel",
  "POST /api/threads/x1/orders/x1/stop",
  "POST /api/shutdown",
  "POST /api/update/follow",
  "POST /api/update/rollback",
];

/** Each other write: the body it takes and one field with a wrong value. */
const WITH_BODY: Array<[path: string, schema: keyof typeof Body, wrong: Record<string, unknown>]> = [
  ["/api/router", "router", { model: 1 }],
  ["/api/router/settings", "routerSettings", { key: 1 }],
  ["/api/tls/renew", "tlsRenew", { sans: "x" }],
  ["/api/host/join-command", "joinCommand", { name: 1 }],
  ["/api/host/invites", "hostInvite", { name: 1 }],
  ["/api/tls/challenge", "tlsChallenge", { hostId: 1 }],
  ["/api/tls/leaf", "tlsLeaf", { settled: "yes" }],
  ["/api/host", "host", { aliases: "x" }],
  ["/api/hosts/rename", "hostRename", { host: 1 }],
  ["/api/hosts/address", "hostAddress", { url: " " }],
  ["/api/hosts/forget", "hostAction", { host: "" }],
  ["/api/hosts/test", "hostAction", { host: 1 }],
  ["/api/hosts/reconnect", "hostAction", { host: 1 }],
  ["/api/agents/rename", "agentRename", { address: 1 }],
  ["/api/config", "config", { retentionDays: 0 }],
  ["/api/artifacts/preflight", "artifactPreflight", { sizes: [-1] }],
  ["/api/owner/pair-codes", "pairCode", { remote: "yes" }],
  ["/api/owner/pair", "pair", { code: 1 }],
  ["/api/prune", "prune", { olderThanDays: 1.5 }],
  ["/api/prune", "prune", { dryRun: "no" }],
  ["/api/channels/x1/hidden", "channelHidden", { hidden: "yes" }],
  ["/api/mirrors/abandon", "abandonCopies", { yes: "yes" }],
  ["/api/orders", "order", { threadId: " " }],
  ["/api/orders", "order", { via: { address: "" } }],
  ["/api/threads/x1/clarifications/x1/answer", "clarificationAnswer", { text: 1 }],
  ["/api/threads/x1/orders/x1/report", "report", { text: 1 }],
  ["/api/threads/x1/cancel", "cancel", { orderId: 1 }],
  ["/api/threads/x1/orders/x1/reply", "reply", { final: "yes" }],
  ["/api/team-relocate", "teamRelocate", { oldRosterDir: 1 }],
  ["/api/team-paths", "teamPath", { path: "" }],
  ["/api/team-sync", "teamSync", { dryRun: "yes" }],
  ["/api/team-start", "teamStart", { members: [] }],
  ["/api/team-stop", "teamStop", { members: [] }],
  ["/api/teams/prune", "teamsPrune", { dryRun: "yes" }],
  ["/api/baristas", "barista", { agent: "sh" }],
  ["/api/codex-session", "codexSession", { dir: "relative" }],
  ["/api/root", "root", { root: "" }],
  ["/api/root/settings", "rootSettings", { root: 1 }],
  ["/api/reload", "reload", { key: 1 }],
  ["/api/update/apply", "updateApply", { sha256: "x" }],
  ["/api/drain", "drain", { timeoutMs: -1 }],
];

function sample(route: string): string {
  const [method, path] = route.split(" ") as [string, string];
  const url = path.startsWith("^") ? path.slice(1, -1).replace(/\\\//g, "/").replace("(?:/orders/([^/]+))?", "/orders/x1").replace(/\(\[[^\]]+\]\+\)/g, "x1") : path;
  return `${method === "*" ? "POST" : method} ${url}`;
}

describe("API request bodies (Round 186)", () => {
  it("every write either names its body or is listed as reading none", () => {
    const writes = apiRouteList().map(sample).filter((route) => route.startsWith("POST "));
    const listed = new Set([...NO_BODY, ...WITH_BODY.map(([path]) => `POST ${path}`), "POST /api/threads/x1/orders/x1/cancel"]);
    expect(writes.filter((route) => !listed.has(route))).toEqual([]);
    expect([...new Set(WITH_BODY.map(([, schema]) => schema))].sort()).toEqual(Object.keys(Body).sort());
    for (const [path] of WITH_BODY) expect(apiRouteFor("POST", path), path).toBeTruthy();
  });

  it("refuses an unknown field and a wrong value on every route, naming the field", async () => {
    const d = await startDaemon("api-bodies", { mode: "root", bind: "127.0.0.1", config: { security: { mode: "tls", tls: { port: 0 } } } });
    cleanup.push(d.stop);
    const daemon = d.daemon as unknown as { supervisor: unknown };
    daemon.supervisor = { list: () => [], remembered: () => undefined, shutdown: async () => {} };
    const headers = {
      "content-type": "application/json", "x-cafe-order-owner": "a".repeat(64),
      "x-cafe-operator-key": readFileSync(join(d.home, "operator.key"), "utf8"),
    };
    const before = JSON.stringify(d.daemon.runtimeConfig());
    for (const [path, , wrong] of WITH_BODY) {
      // These two answer only on the Root's verified TLS port; `tls-` tests cover the route itself.
      if (path === "/api/tls/challenge" || path === "/api/tls/leaf") continue;
      const field = Object.keys(wrong)[0]!;
      const res = await fetch(`http://${d.addr}${path}`, { method: "POST", headers, body: JSON.stringify({ ...wrong, surprise: 1 }) });
      const body = await res.json() as { error: string; message: string; issues: Array<{ path: string; message: string }> };
      expect({ status: res.status, error: body.error }, `${path}: ${JSON.stringify(body)}`).toEqual({ status: 400, error: "bad_request" });
      expect(body.issues, path).toContainEqual(expect.objectContaining({ path: "surprise", message: expect.stringMatching(/^unknown field/) }));
      expect(body.issues.some((issue) => issue.path.split(".")[0] === field), `${path}: ${JSON.stringify(body.issues)}`).toBe(true);
    }
    expect(JSON.stringify(d.daemon.runtimeConfig())).toBe(before);
    expect(d.daemon.isDraining).toBe(false);
    expect(d.daemon.store.threads.list(1)).toEqual([]);
  });

  it("the enrolment bodies refuse the same way", () => {
    for (const [path, schema, wrong] of WITH_BODY.filter(([p]) => p.startsWith("/api/tls/"))) {
      expect(Body[schema].safeParse({ ...wrong, surprise: 1 }).success, path).toBe(false);
    }
  });

  it("suggests the field a misspelt one is close to", async () => {
    const d = await startDaemon("api-bodies-typo", { mode: "root", bind: "127.0.0.1" });
    cleanup.push(d.stop);
    const res = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": "a".repeat(64) }, body: JSON.stringify({ body: "x", thredId: "t" }),
    });
    expect(res.status).toBe(400);
    expect((await res.json() as { message: string }).message).toMatch(/^thredId: unknown field.*threadId/);
  });

  it("reads a channel with or without its #, over HTTP and agent RPC alike", () => {
    expect(Body.order.parse({ body: "x", channel: "#ops" }).channel).toBe("ops");
    expect(Body.order.safeParse({ body: "x", channel: "##ops" }).success).toBe(false);
  });

  it("refuses an unknown field inside an attachment", () => {
    const file = { id: "i", name: "n", size: 1, sha256: "s" };
    expect(Body.order.safeParse({ body: "x", attachments: [file] }).success).toBe(true);
    expect(Body.order.safeParse({ body: "x", attachments: [{ ...file, mimee: "text/plain" }] }).success).toBe(false);
    expect(Body.reply.safeParse({ agent: "a", text: "x", attachments: [{ ...file, mimee: "text/plain" }] }).success).toBe(false);
  });
});
