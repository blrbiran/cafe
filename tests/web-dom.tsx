// Shared setup for the Web UI render tests (tests/web-*.test.tsx, happy-dom environment).
// The components talk to the daemon only through `fetch` (packages/web/src/api.ts), so a test
// answers those requests here and drives the real store with `refreshStore()`.
import type { AgentRecord, ThreadMeta } from "@cafe/protocol";
import { vi } from "vitest";
import type { Snapshot } from "../packages/web/src/api.ts";

export interface ApiCall {
  method: string;
  url: URL;
  headers: Headers;
}

type Answer = unknown | ((url: URL, init: RequestInit | undefined) => unknown);

/**
 * Stub `fetch` with answers keyed by path (`/api/teams`). A function answer sees the URL; a
 * `Response` is passed through. Unknown paths answer 404 so a component's error path runs.
 */
export function stubApi(routes: Record<string, Answer>) {
  const calls: ApiCall[] = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input), location.href);
    calls.push({ method: init?.method ?? "GET", url, headers: new Headers(init?.headers) });
    if (!(url.pathname in routes)) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
    const route = routes[url.pathname];
    const body = typeof route === "function" ? await (route as (u: URL, i?: RequestInit) => unknown)(url, init) : route;
    return body instanceof Response ? body : new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  return {
    calls,
    /** Requests made so far to one path. */
    count: (pathname: string) => calls.filter((c) => c.url.pathname === pathname).length,
  };
}

export function snapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    host: "solo",
    isRoot: true,
    rootOnline: true,
    router: "rules",
    registryVersion: 1,
    agents: [],
    daemons: [],
    threads: [],
    ...overrides,
  };
}

export function barista(overrides: Partial<AgentRecord> & { name: string }): AgentRecord {
  return {
    agentId: `id-${overrides.name}`,
    address: `${overrides.name}@solo`,
    host: "solo",
    role: "barista",
    status: "idle",
    registeredAt: 1,
    lastSeenAt: 1,
    aliases: [],
    legacyAliases: [],
    ...overrides,
  } as AgentRecord;
}

export function thread(overrides: Partial<ThreadMeta> = {}): ThreadMeta {
  return {
    threadId: "t1",
    orderId: "o1",
    kind: "order",
    channel: "default",
    from: { id: "cli:owner", address: "cli@solo", host: "solo" },
    origin: "human",
    targets: ["id-dev"],
    status: "done",
    summary: "a question",
    summaryTurn: 1,
    createdAt: 1,
    file: "/sessions/t1.jsonl",
    turns: 1,
    replies: [],
    declines: [],
    ...overrides,
  };
}
