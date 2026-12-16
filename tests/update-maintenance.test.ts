import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { barista, customer, FAST, identity, replyOf, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const path = "/api/maintenance/v1";
type Witness = { pid: number; homeId: string; incarnation: string };
type Preflight = Witness & { offer: string };
type Grant = Witness & { attemptId: string; grant: string; timeoutMs: number; beginWithinMs: number; expiresInMs: number };
type Receipt = Witness & { attemptId: string; receipt: string; waitedMs: number; openThreads: number; retryable: string[] };

function api(addr: string, home: string) {
  const base = `http://${addr}`;
  const key = () => readFileSync(join(home, "operator.key"), "utf8").trim();
  const get = (route: string, operator = key()) => fetch(`${base}${route}`, {
    headers: { "x-cafe-operator-key": operator },
  });
  const post = (route: string, body: unknown, operator = key()) => fetch(`${base}${route}`, {
    method: "POST", headers: { "content-type": "application/json", "x-cafe-operator-key": operator },
    body: JSON.stringify(body),
  });
  const json = async <T>(response: Response): Promise<T> => {
    expect(response.status, response.url).toBe(200);
    return response.json() as Promise<T>;
  };
  const preflight = async () => json<Preflight>(await get(`${path}/instance`));
  const prepareInput = async (timeoutMs = 0) => ({ ...await preflight(), attemptId: randomUUID(), timeoutMs });
  return {
    base, key, get, post, preflight, prepareInput,
    async prepare(timeoutMs = 0) { return json<Grant>(await post(`${path}/prepare`, await prepareInput(timeoutMs))); },
    async drain(grant: Grant) { return json<Receipt>(await post(`${path}/drain`, grant)); },
    async health() { return json<{ pid: number; homeId: string; draining: boolean; features: string[] }>(await get("/api/health", "")); },
  };
}

type Client = ReturnType<typeof api>;
async function fixture(host = "guarded-drain") {
  const d = await startDaemon(host, { mode: "root", bind: "127.0.0.1" });
  cleanup.push(d.stop);
  return { d, client: api(d.addr, d.home) };
}

function clock() {
  const real = performance.now.bind(performance);
  let offset = 0;
  const spy = vi.spyOn(performance, "now").mockImplementation(() => real() + offset);
  cleanup.push(() => spy.mockRestore());
  return (ms: number) => { offset += ms; };
}

async function openOrder(addr: string) {
  let deliver!: (reply: () => Promise<unknown>) => void;
  const acked = new Promise<() => Promise<unknown>>((resolve) => { deliver = resolve; });
  const worker = await barista(addr, identity("guarded-worker"), async (h) => {
    await h.ack();
    await new Promise<void>((resolve) => deliver(async () => {
      try { return await h.reply("finished during drain"); } finally { resolve(); }
    }));
  });
  cleanup.push(() => worker.client.close());
  const c = await customer(addr);
  cleanup.push(() => c.close());
  const order = await c.ask({ body: "finish this", to: worker.rec.address });
  return { c, order, reply: await acked };
}

it("requires a local operator and the preflight PID, Home, and incarnation before reserving a grant", async () => {
  const { client } = await fixture();
  expect((await client.get(`${path}/instance`, "")).status).toBe(403);
  const input = await client.prepareInput();
  expect(input).toMatchObject({ pid: process.pid, homeId: (await client.health()).homeId });
  const cases = [
    [{ ...input, pid: input.pid + 1 }, client.key(), 409],
    [{ ...input, homeId: "wrong-home" }, client.key(), 409],
    [{ ...input, incarnation: "stale-incarnation" }, client.key(), 409],
    [{ ...input, timeoutMs: 0.5 }, client.key(), 400],
    [input, "wrong-key", 403],
  ] as const;
  for (const [body, key, status] of cases) {
    expect((await client.post(`${path}/prepare`, body, key)).status).toBe(status);
    expect((await client.health()).draining).toBe(false);
  }
  const response = await client.post(`${path}/prepare`, input);
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect((await client.health()).draining).toBe(false);
});

it("shares the original grant on retry and rejects competing or delayed begins after expiry", async () => {
  const { client } = await fixture();
  const advance = clock();
  const input = await client.prepareInput();
  const first = await client.post(`${path}/prepare`, input);
  expect(first.status).toBe(200);
  const grant = await first.json() as Grant;
  advance(1000);
  const retry = await (await client.post(`${path}/prepare`, input)).json() as Grant;
  expect(retry.grant).toBe(grant.grant);
  expect(retry.expiresInMs).toBeLessThan(grant.expiresInMs - 900);
  expect((await client.post(`${path}/prepare`, { ...input, attemptId: randomUUID() })).status).toBe(409);
  expect((await client.post(`${path}/prepare`, { ...input, timeoutMs: 500 })).status).toBe(409);
  expect((await client.health()).draining).toBe(false);
  advance(retry.expiresInMs + 1);
  expect((await client.post(`${path}/drain`, grant)).status).toBe(409);
  expect((await client.post(`${path}/prepare`, input)).status).toBe(409);
  expect((await client.health()).draining).toBe(false);
  await client.drain(await client.prepare());
  expect((await client.health()).draining).toBe(true);
});

it("expires an unused preparation even when its requested drain wait is long", async () => {
  const { client } = await fixture();
  const advance = clock();
  const grant = await client.prepare(60_000);
  const stale = await client.prepareInput();
  advance(5_100);
  expect((await client.post(`${path}/drain`, grant)).status).toBe(409);
  expect((await client.post(`${path}/prepare`, stale)).status).toBe(409);
  expect((await client.health()).draining).toBe(false);
  expect((await client.prepare()).grant).not.toBe(grant.grant);
});

it("rejects a delayed drain body whose grant expires while the request is being read", async () => {
  const { client } = await fixture();
  const grant = await client.prepare();
  const advance = clock();
  const req = request(`${client.base}${path}/drain`, {
    method: "POST", headers: { "x-cafe-operator-key": client.key(), "content-type": "application/json" },
  });
  const reply = once(req, "response");
  req.write("{");
  try {
    await once(req, "socket").then(([socket]) => {
      if (socket.connecting) return once(socket, "connect");
    });
    advance(grant.expiresInMs + 100);
    req.end(JSON.stringify(grant).slice(1));
    const [res] = await reply;
    res.resume();
    expect(res.statusCode).toBe(409);
    expect((await client.health()).draining).toBe(false);
  } finally {
    req.destroy();
  }
});

it("rejects a grant and receipt on another instance even when the PID matches", async () => {
  const { client } = await fixture();
  const { client: other } = await fixture("other-instance");
  const grant = await client.prepare();
  const receipt = await client.drain(grant);
  const current = await other.preflight();
  expect(current.pid).toBe(grant.pid);
  expect((await other.post(`${path}/drain`, { ...grant, homeId: current.homeId })).status).toBe(409);
  expect((await other.post(`${path}/stop`, { ...grant, ...receipt, homeId: current.homeId })).status).toBe(409);
  expect((await other.health()).draining).toBe(false);
});

it("returns a fixed retryable receipt and refuses legacy drain and shutdown during ownership", async () => {
  const { d, client } = await fixture();
  const { c, order, reply } = await openOrder(d.addr);
  const grant = await client.prepare(30);
  const advance = clock();
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  cleanup.push(() => kill.mockRestore());
  expect((await client.post("/api/shutdown", {}, "")).status).toBe(409);
  expect((await client.post(`${path}/stop`, { ...grant, receipt: grant.grant })).status).toBe(409);
  const [receipt, retry] = await Promise.all([client.drain(grant), client.drain(grant)]);
  expect(receipt).toEqual(retry);
  expect(receipt).toMatchObject({ openThreads: 1, retryable: [order.threadId], incarnation: grant.incarnation });
  expect(receipt.waitedMs).toBeGreaterThanOrEqual(30);
  expect((await client.post("/api/drain", { timeoutMs: 0 }, "")).status).toBe(409);
  expect((await client.post("/api/shutdown", {}, "")).status).toBe(409);
  await expect(c.ask({ body: "new work" })).rejects.toThrow(/draining/);
  const events = untilClosed(c, order.threadId, order.orderId);
  await reply();
  expect(replyOf(await events)).toBe("finished during drain");
  expect(await client.drain(grant)).toEqual(receipt);
  expect((await client.post(`${path}/stop`, { ...grant, receipt: "wrong" })).status).toBe(409);
  advance(grant.expiresInMs + 1);
  expect((await client.post(`${path}/stop`, { ...grant, ...receipt })).status).toBe(409);
  expect(kill).not.toHaveBeenCalled();
  expect((await client.health()).draining).toBe(false);
  await expect(c.ask({ body: "work after expiration", kind: "notice" })).resolves.toMatchObject({ threadId: expect.any(String) });
});

it("withholds the drain receipt when its operator credential is rotated during the wait", async () => {
  const { d, client } = await fixture();
  const { reply } = await openOrder(d.addr);
  const grant = await client.prepare(2000);
  const oldKey = client.key();
  const pending = client.post(`${path}/drain`, grant, oldKey);
  await waitFor(async () => (await client.health()).draining);
  d.daemon.rotateOperatorKey({ currentKey: oldKey });
  await reply();
  expect((await pending).status).toBe(403);
  expect((await client.post(`${path}/drain`, grant)).status).toBe(409);
});

it("leaves a bounded stop window after drain begins near the prepare deadline", async () => {
  const { client } = await fixture();
  const advance = clock();
  const grant = await client.prepare();
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  cleanup.push(() => kill.mockRestore());
  advance(grant.beginWithinMs - 600);
  const receipt = await client.drain(grant);
  advance(1_000); // Passage of time between receipt and the stop request.
  expect((await client.post(`${path}/stop`, { ...grant, ...receipt })).status).toBe(200);
  await waitFor(() => kill.mock.calls.some(([pid, signal]) => pid === process.pid && signal === "SIGTERM"));
});

it("consumes the matching receipt once and keeps admission closed past the grant deadline", async () => {
  const { d, client } = await fixture();
  const grant = await client.prepare();
  const receipt = await client.drain(grant);
  const advance = clock();
  const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
  cleanup.push(() => kill.mockRestore());
  const statuses = await Promise.all([1, 2].map(async () => (await client.post(`${path}/stop`, { ...grant, ...receipt })).status));
  expect(statuses.sort()).toEqual([200, 409]);
  advance(grant.expiresInMs + 1);
  expect((await client.health()).draining).toBe(true);
  await expect(d.daemon.createOrder({ body: "new work", kind: "notice" })).rejects.toMatchObject({ code: "daemon_draining" });
  await waitFor(() => kill.mock.calls.filter(([pid, signal]) => pid === process.pid && signal === "SIGTERM").length === 1);
  expect(kill.mock.calls.filter(([pid, signal]) => pid === process.pid && signal === "SIGTERM")).toHaveLength(1);
});

it("keeps a pre-existing manual hold and does not advertise the exchange in Health features", async () => {
  const { client } = await fixture();
  const features = (await client.health()).features;
  expect((await client.post("/api/drain", { timeoutMs: 0 }, "")).status).toBe(200);
  const grant = await client.prepare();
  await client.drain(grant);
  clock()(grant.expiresInMs + 1);
  expect((await client.health()).draining).toBe(true);
  expect((await client.health()).features).toEqual(features);
  expect((await client.post("/api/drain", { timeoutMs: 0 }, "")).status).toBe(200);
});

async function subprocess() {
  const home = tempDir(cleanup, "cafe-update-maintenance-");
  writeFileSync(join(home, "config.yml"), "host: guarded-child\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
  const entry = new URL("../packages/daemon/src/index.ts", import.meta.url).href;
  const code = `
    import { runDaemon } from ${JSON.stringify(entry)};
    const d = await runDaemon({ home: process.argv[1], port: 0, bind: '127.0.0.1', noSupervisor: true,
      timing: ${JSON.stringify(FAST)}, log: () => {} });
    process.once('SIGTERM', async () => { await d.stop(); process.exit(0); });
    console.log(d.server.port);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, home], {
    cwd: home, env: { ...process.env, HOME: home, CAFE_HOME: home, CAFE_DISCOVERY: "0" },
  });
  const exit = once(child, "close");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  });
  let output = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  await waitFor(() => /^\d+\n/.test(output) || child.exitCode !== null);
  expect(output, stderr).toMatch(/^\d+\n/);
  const addr = `127.0.0.1:${Number(output.trim())}`;
  return { addr, child, client: api(addr, home), exit };
}

async function loseDrainReply(client: Client, grant: Grant) {
  const code = `
    import { request } from 'node:http';
    const req = request(process.argv[1], { method: 'POST', headers: {
      'content-type': 'application/json', 'x-cafe-operator-key': process.env.TEST_OPERATOR_KEY,
    } });
    req.end(process.argv[2], () => process.exit(0));
  `;
  const clientProcess = spawn(process.execPath, ["--input-type=module", "-e", code, `${client.base}${path}/drain`, JSON.stringify(grant)], {
    env: { ...process.env, TEST_OPERATOR_KEY: client.key() },
  });
  expect(await once(clientProcess, "close")).toEqual([0, null]);
}

it("resumes the same disposable daemon after a drain caller exits without its receipt", async () => {
  const { addr, child, client } = await subprocess();
  const { c, order, reply } = await openOrder(addr);
  const grant = await client.prepare(750);
  expect(grant.pid).toBe(child.pid);
  await loseDrainReply(client, grant);
  await waitFor(async () => (await client.health()).draining);
  await expect(c.ask({ body: "new while held" })).rejects.toThrow(/draining/);
  const events = untilClosed(c, order.threadId, order.orderId);
  await reply();
  expect(replyOf(await events)).toBe("finished during drain");
  await waitFor(async () => !(await client.health()).draining);
  expect((await client.health()).pid).toBe(child.pid);
  expect((await client.post(`${path}/drain`, grant)).status).toBe(409);
  await expect(c.ask({ body: "new after expiry", kind: "notice" })).resolves.toMatchObject({ threadId: expect.any(String) });
});

it("stops the disposable daemon PID only after consuming its drain receipt", async () => {
  const { child, client, exit } = await subprocess();
  const grant = await client.prepare();
  const receipt = await client.drain(grant);
  expect((await client.post(`${path}/stop`, { ...grant, ...receipt, pid: grant.pid + 1 })).status).toBe(409);
  expect((await client.health()).pid).toBe(child.pid);
  const stop = await client.post(`${path}/stop`, { ...grant, ...receipt });
  expect(stop.status).toBe(200);
  expect(await stop.json()).toMatchObject({ ok: true, pid: child.pid, incarnation: grant.incarnation, attemptId: grant.attemptId });
  expect(await exit).toEqual([0, null]);
  expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/);
});
