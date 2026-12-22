import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { barista, identity, startDaemon, useCleanup, waitFor } from "./helpers.ts";

it("filters cafe search by channel before returning matches", async () => {
  const d = await startDaemon("channel-search");
  cleanup.push(d.stop);
  const dev = await barista(d.addr, identity("dev", { channels: ["search-a", "search-b"] }));
  cleanup.push(() => dev.client.close());
  const owner = "e".repeat(64);
  const create = async (channel: string) => {
    const response = await fetch(`http://${d.addr}/api/orders`, {
      method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner },
      body: JSON.stringify({ body: "channel-filter-needle", channel, to: "dev" }),
    });
    expect(response.status).toBe(200);
    return await response.json() as { threadId: string };
  };
  const wanted = await create("search-a");
  const other = await create("search-b");
  const result = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "search", "channel-filter-needle", "--channel", "search-a", "--json"], {
    env: { ...process.env, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  });
  const rows = JSON.parse(result.stdout) as Array<{ meta: { threadId: string } }>;
  expect(rows.map((row) => row.meta.threadId)).toEqual([wanted.threadId]);
  expect(rows.map((row) => row.meta.threadId)).not.toContain(other.threadId);

  const missingDaemon = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "search", "channel-filter-needle", "--channel", "BAD NAME"], {
    env: { HOME: d.home, CAFE_HOME: join(d.home, "not-a-home"), CAFE_DAEMON: "127.0.0.1:1", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  }).then(({ stdout }) => ({ ok: true, stdout, stderr: "" }), (e: { stdout?: string; stderr?: string }) => ({ ok: false, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }));
  expect(missingDaemon.ok).toBe(false);
  expect(`${missingDaemon.stdout}${missingDaemon.stderr}`).toMatch(/invalid channel/);
}, 30_000);

/** #415: a channel named as lists print it (`#name`) reads the same as `name`, on every route. */
const cleanup = useCleanup();
const OWNER = "d".repeat(64);

it("reads #name as name on every channel argument; a malformed name is an error, not an empty result", async () => {
  const d = await startDaemon("channel-args");
  cleanup.push(d.stop);
  const dev = await barista(d.addr, identity("dev", { channels: ["demo"] }));
  cleanup.push(() => dev.client.close());
  const get = async (path: string) => { const res = await fetch(`http://${d.addr}${path}`); return { status: res.status, body: await res.json() as any }; };
  const created = await fetch(`http://${d.addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ body: "hello", to: "dev", channel: "#demo" }) });
  expect(created.status).toBe(200);
  const { threadId } = await created.json() as { threadId: string };
  await waitFor(() => d.daemon.metaOf(threadId)?.status === "done");
  expect(d.daemon.metaOf(threadId)?.channel).toBe("demo");

  for (const q of ["demo", "%23demo"]) {
    expect((await get(`/api/threads?channel=${q}`)).body.map((t: { threadId: string }) => t.threadId)).toContain(threadId);
    const page = await get(`/api/channels/${q}/threads`);
    expect(page.body).toMatchObject({ exists: true, channel: "demo" });
    expect(page.body.threads.map((t: { threadId: string }) => t.threadId)).toContain(threadId);
  }
  expect((await get("/api/channels/%23nosuch/threads")).body).toMatchObject({ exists: false, channel: "nosuch" });
  for (const bad of ["%23%23demo", "Demo!", "%23"]) {
    const res = await get(`/api/threads?channel=${bad}`);
    expect(res.status, bad).toBe(400);
    expect(res.body.message).toMatch(/invalid channel/);
  }
  // The CLI says which channel it read (no `##`). Asynchronously: this daemon runs in-process.
  const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "channel", "threads", "#nosuch"], {
    env: { ...process.env, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  });
  expect(stdout).toContain("channel #nosuch: no Threads");
}, 30_000);
