import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { MaintenanceProofs, newMaintenanceNonce, type MaintenanceInstanceRequest, type MaintenanceRequest, type MaintenanceResponse } from "../packages/daemon/src/api/update-maintenance-auth.ts";
import { homeId } from "../packages/daemon/src/config.ts";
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

async function subprocess(holdStop = false) {
  const home = tempDir(cleanup, "cafe-update-maintenance-");
  writeFileSync(join(home, "config.yml"), "host: guarded-child\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
  const entry = new URL("../packages/daemon/src/index.ts", import.meta.url).href;
  const code = `
    import { runDaemon } from ${JSON.stringify(entry)};
    // Keep the fixture listening past another possible SIGTERM timer so the parent can detect a repeated stop.
    const released = ${holdStop ? "new Promise(resolve => process.once('message', () => setTimeout(resolve, 120)))" : "Promise.resolve()"};
    const d = await runDaemon({ home: process.argv[1], port: 0, bind: '127.0.0.1', noSupervisor: true,
      timing: ${JSON.stringify(FAST)}, log: () => {} });
    process.on('SIGTERM', async () => {
      if (process.send) process.send('signaled');
      await released;
      await d.stop();
      process.exit(0);
    });
    console.log(d.server.port);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, home], {
    cwd: home, env: { ...process.env, HOME: home, CAFE_HOME: home, CAFE_DISCOVERY: "0" },
    stdio: holdStop ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  const exit = once(child, "close");
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  });
  let output = "";
  let stderr = "";
  if (!child.stdout || !child.stderr) throw new Error("expected subprocess output pipes");
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  await waitFor(() => /^\d+\n/.test(output) || child.exitCode !== null);
  expect(output, stderr).toMatch(/^\d+\n/);
  const addr = `127.0.0.1:${Number(output.trim())}`;
  return { addr, child, client: api(addr, home), exit, home };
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

it("does not collect a drain snapshot after its authenticated grant has expired", async () => {
  const d = await startDaemon("expired-maintenance-snapshot", { mode: "root" });
  cleanup.push(d.stop);
  // Call the actual drain waiter at the exact checkpoint a delayed event-loop wakeup can reach.
  const target = d.daemon as unknown as {
    tracking: Map<string, unknown>;
    waitForDrain(timeoutMs: number, expiresAt: number, signal: AbortSignal): Promise<unknown>;
  };
  const scans = vi.spyOn(target.tracking, "values");
  try {
    await expect(target.waitForDrain(1, performance.now() - 1, new AbortController().signal)).rejects.toMatchObject({ code: "conflict" });
    expect(scans).not.toHaveBeenCalled();
  } finally { scans.mockRestore(); }
});

const v2 = "/api/maintenance/v2";
type V2Result<Operation> = Extract<MaintenanceResponse, { operation: Operation }>;

function v2Api(addr: string, home: string) {
  const base = `http://${addr}${v2}`;
  const key = readFileSync(join(home, "operator.key"), "utf8");
  const proofs = new MaintenanceProofs(key);
  const send = (input: MaintenanceRequest) => input.operation === "instance"
    ? fetch(`${base}/instance?nonce=${input.nonce}`, { redirect: "error" })
    : post(input.operation, proofs.signRequest(input));
  const post = (operation: string, frame: unknown) => fetch(`${base}/${operation}`, {
    method: "POST", redirect: "error", headers: { "content-type": "application/json" }, body: JSON.stringify(frame),
  });
  const verify = (input: MaintenanceRequest, frame: unknown) => proofs.verifyResponse(input, frame, homeId(home));
  const success = async <Operation extends MaintenanceRequest["operation"]>(
    input: Extract<MaintenanceRequest, { operation: Operation }>, res?: Response,
  ) => {
    const response = res ?? await send(input);
    expect(response.status, response.url).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const wire = await response.text();
    expect(wire).not.toContain(key);
    expect(wire).not.toContain(createHash("sha256").update(key).digest("hex"));
    const frame: unknown = JSON.parse(wire);
    const result = verify(input, frame);
    expect(result?.operation).toBe(input.operation);
    return { result: result as V2Result<Operation>, frame };
  };
  const challenge = (): MaintenanceInstanceRequest => ({
    version: 2, direction: "request", method: "GET", operation: "instance", nonce: newMaintenanceNonce(), witness: null, payload: {},
  });
  const prepareInput = async (timeoutMs = 0) => {
    const { result } = await success<"instance">(challenge());
    return {
      version: 2, direction: "request", method: "POST", operation: "prepare", nonce: newMaintenanceNonce(), witness: result.witness,
      payload: { ...result.payload, attemptId: randomUUID(), timeoutMs },
    } as const;
  };
  return { base, proofs, challenge, prepareInput, send, post, verify, success };
}

function drainInput({ witness, payload }: V2Result<"prepare">) {
  const { attemptId, offer, grant } = payload;
  return {
    version: 2, direction: "request", method: "POST", operation: "drain", nonce: newMaintenanceNonce(), witness,
    payload: { attemptId, offer, grant },
  } as const;
}

function stopInput(input: ReturnType<typeof drainInput>, result: V2Result<"drain">) {
  return { ...input, operation: "stop", nonce: newMaintenanceNonce(), payload: { ...input.payload, receipt: result.payload.receipt } } as const;
}

it("authenticates the first v2 witness without sending the operator key or verifier to a false listener", async () => {
  const { d, client } = await fixture();
  const trusted = v2Api(d.addr, d.home);
  const challenge = trusted.challenge();
  const { result, frame } = await trusted.success<"instance">(challenge);
  const health = await client.health();
  expect(result.witness).toMatchObject({ pid: process.pid, homeId: health.homeId, version: d.daemon.version });
  expect(health.draining).toBe(false);
  expect(health.features.some((feature) => /maintenance/i.test(feature))).toBe(false);
  expect((await client.post("/api/drain", { timeoutMs: 0 }, "")).status).toBe(200);

  // Replaying an authentic proof from an earlier nonce still fails at the first witness.
  let observed = "";
  const listener = createServer((req, res) => {
    observed = JSON.stringify({ url: req.url, headers: req.headers });
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(frame));
  });
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  cleanup.push(() => { listener.close(); });
  const addr = listener.address();
  if (!addr || typeof addr === "string") throw new Error("expected a TCP fixture");
  const falseEndpoint = v2Api(`127.0.0.1:${addr.port}`, d.home);
  const fresh = falseEndpoint.challenge();
  expect(falseEndpoint.verify(fresh, await (await falseEndpoint.send(fresh)).json())).toBeUndefined();
  expect(observed).toContain(fresh.nonce);
  expect(observed).not.toContain("x-cafe-operator-key");
  expect(observed).not.toContain(client.key());
  expect(observed).not.toContain(createHash("sha256").update(client.key()).digest("hex"));
});

it("authenticates v2 mutations before granting shared v1 ownership and returns the same attempt result on retry", async () => {
  const { d, client } = await fixture();
  const v1 = await client.prepareInput();
  const online = v2Api(d.addr, d.home);
  const prepare = await online.prepareInput();
  const proof = online.proofs.signRequest(prepare);
  expect((await online.post("prepare", { ...proof, envelope: { ...prepare, payload: { ...prepare.payload, timeoutMs: 5 } } })).status).toBe(403);
  expect((await online.post("drain", proof)).status).toBe(403);
  expect((await client.post(`${path}/prepare`, v1)).status).toBe(200);
  expect((await online.send(prepare)).status).toBe(409);
  const advance = clock();
  advance(2_100);
  const { result: first, frame } = await online.success<"prepare">(prepare);
  advance(900);
  const duplicate = { ...prepare, nonce: newMaintenanceNonce() };
  const { result: retry } = await online.success<"prepare">(duplicate);
  expect(online.verify(duplicate, frame)).toBeUndefined();
  expect(retry.payload.grant).toBe(first.payload.grant);
  expect(retry.payload.beginWithinMs).toBeLessThan(first.payload.beginWithinMs - 800);
  expect(retry.payload.expiresInMs).toBeLessThan(first.payload.expiresInMs - 800);
  expect((await online.send({ ...prepare, payload: { ...prepare.payload, attemptId: randomUUID() } })).status).toBe(409);
  expect((await client.post(`${path}/prepare`, await client.prepareInput())).status).toBe(409);
  expect((await client.health()).draining).toBe(false);
  const drain = drainInput(first);
  const [drained, retried] = await Promise.all([
    online.success<"drain">(drain), online.success<"drain">({ ...drain, nonce: newMaintenanceNonce() }),
  ]);
  expect(retried.result.payload).toEqual(drained.result.payload);
  expect((await client.health()).draining).toBe(true);
  advance(first.payload.expiresInMs);
  expect((await online.send(prepare)).status).toBe(409);
  expect((await client.health()).draining).toBe(false);
});

it("does not refresh an unused v2 offer when challenged again", async () => {
  const { d, client } = await fixture();
  const online = v2Api(d.addr, d.home);
  const advance = clock();
  const stale = await online.prepareInput();
  advance(3_000);
  const repeat = await online.prepareInput();
  expect(repeat.payload.offer).toBe(stale.payload.offer);
  advance(2_100);
  const current = await online.prepareInput();
  expect(current.payload.offer).not.toBe(stale.payload.offer);
  expect((await online.send(stale)).status).toBe(409);
  expect((await online.send(repeat)).status).toBe(409);
  expect((await client.health()).draining).toBe(false);
  await online.success<"prepare">(current);
});

it("checks v2 offer expiration after the POST body finishes", async () => {
  const { d, client } = await fixture();
  const online = v2Api(d.addr, d.home);
  const advance = clock();
  const prepare = await online.prepareInput();
  advance(4_300);
  const handler = vi.spyOn(d.daemon.updateMaintenance, "handleAuthenticated");
  cleanup.push(() => handler.mockRestore());
  const req = request(`${online.base}/prepare`, { method: "POST", headers: { "content-type": "application/json" } });
  const reply = once(req, "response");
  req.write("{");
  try {
    await waitFor(() => handler.mock.calls.length > 0);
    advance(800);
    req.end(JSON.stringify(online.proofs.signRequest(prepare)).slice(1));
    const [res] = await reply;
    res.resume();
    expect(res.statusCode).toBe(409);
    expect((await client.health()).draining).toBe(false);
    expect((await client.post(`/api/drain`, { timeoutMs: 0 }, "")).status).toBe(200);
  } finally {
    req.destroy();
  }
});

it("bounds the v2 request body and rejects ambiguous challenge parameters", async () => {
  const { d } = await fixture();
  const online = v2Api(d.addr, d.home);
  const challenge = online.challenge();
  expect((await fetch(`${online.base}/instance?nonce=${challenge.nonce}&nonce=${challenge.nonce}`)).status).toBe(400);
  expect((await fetch(`${online.base}/instance?nonce=${challenge.nonce}&extra=true`)).status).toBe(400);
  expect((await online.post("prepare", { padding: " ".repeat(8_192) })).status).toBe(413);

  const req = request(`${online.base}/prepare`, { method: "POST", headers: { "content-type": "application/json" } });
  const reply = once(req, "response");
  req.write("{");
  try {
    const [res] = await reply;
    res.resume();
    expect(res.statusCode).toBe(400);
  } finally {
    req.destroy();
  }
});

it.each(["outer", "escaped payload"])("rejects duplicate JSON fields in a validly signed v2 request (%s)", async (duplicate) => {
  const { d } = await fixture();
  const online = v2Api(d.addr, d.home);
  const prepare = await online.prepareInput();
  const signed = online.proofs.signRequest(prepare);
  const wire = JSON.stringify(signed);
  const ambiguous = duplicate === "outer"
    ? `{"proof":"extra",${wire.slice(1)}`
    : wire.replace('"timeoutMs":0', '"\\u0074imeoutMs":1,"timeoutMs":0');
  const post = (body: string) => fetch(`${online.base}/prepare`, {
    method: "POST", headers: { "content-type": "application/json" }, body,
  });
  expect((await post(ambiguous)).status).toBe(400);
  const fresh = { ...prepare, payload: { ...prepare.payload, attemptId: randomUUID() } };
  const { proof, envelope } = online.proofs.signRequest(fresh);
  await online.success<"prepare">(fresh, await post(JSON.stringify({ proof, envelope }, null, 2)));
});

it("rejects a v2 prepare from another daemon incarnation at the same Home and PID", async () => {
  const home = tempDir(cleanup, "cafe-v2-restart-");
  const opts = { home, mode: "root", bind: "127.0.0.1" } as const;
  const initial = await startDaemon("guarded-v2-restart", opts);
  cleanup.push(initial.stop);
  const stale = await v2Api(initial.addr, home).prepareInput();
  await initial.stop();
  const restarted = await startDaemon("guarded-v2-restart", opts);
  cleanup.push(restarted.stop);
  const online = v2Api(restarted.addr, home);
  const fresh = await online.prepareInput();
  expect(fresh.witness.pid).toBe(stale.witness.pid);
  expect(fresh.witness.homeId).toBe(stale.witness.homeId);
  expect(fresh.witness.incarnation).not.toBe(stale.witness.incarnation);
  expect((await online.send(stale)).status).toBe(403);
  await online.success<"prepare">(fresh);
});

it("cancels an awaiting v2 drain promptly on rotation without finishing the open Order", async () => {
  const { d, client } = await fixture();
  const { reply } = await openOrder(d.addr);
  const old = v2Api(d.addr, d.home);
  const prepare = await old.prepareInput(60_000);
  const { result } = await old.success<"prepare">(prepare);
  const drain = drainInput(result);
  let revoked: Response | undefined;
  const pending = old.send(drain).then((response) => { revoked = response; });
  try {
    await waitFor(async () => (await client.health()).draining);
    d.daemon.rotateOperatorKey({ currentKey: client.key() });
    expect((await client.health()).draining).toBe(false);
    await waitFor(() => revoked !== undefined, 1_000);
    expect(revoked?.status).toBe(403);
  } finally {
    await reply();
    await pending;
  }
  const fresh = v2Api(d.addr, d.home);
  expect((await fresh.send(drain)).status).toBe(409);
  expect((await fresh.send(prepare)).status).toBe(409);
  await fresh.success<"prepare">(await fresh.prepareInput());
});

it("withdraws v2 proof authority after a partial rotation until operator repair", async () => {
  const { d, client } = await fixture();
  const old = v2Api(d.addr, d.home);
  const prepare = await old.prepareInput();
  const { result } = await old.success<"prepare">(prepare);
  const drain = drainInput(result);
  await old.success<"drain">(drain);
  const db = new DatabaseSync(join(d.home, "cafe.db"));
  try {
    db.exec(`CREATE TRIGGER fixture_rotation_fault BEFORE INSERT ON kv WHEN NEW.key = 'operator-key-digest'
      BEGIN SELECT RAISE(ABORT, 'fixture verifier unavailable'); END`);
    const key = client.key();
    expect(() => d.daemon.rotateOperatorKey({ currentKey: key })).toThrow("fixture verifier unavailable");
    expect(client.key()).not.toBe(key);
    expect((await client.health()).draining).toBe(false);
    expect((await old.send(old.challenge())).status).toBe(403);
    expect((await old.send(drain)).status).toBe(403);
    db.exec("DROP TRIGGER fixture_rotation_fault");
    d.daemon.rotateOperatorKey({ reset: true });
    const repaired = v2Api(d.addr, d.home);
    expect((await repaired.send(drain)).status).toBe(409);
    await repaired.success<"prepare">(await repaired.prepareInput());
  } finally {
    db.close();
  }
});

it("returns a v2 stop receipt bound to the exact request and exits the disposable daemon", async () => {
  const { addr, child, client, exit, home } = await subprocess();
  const online = v2Api(addr, home);
  const prepared = await online.success<"prepare">(await online.prepareInput());
  expect(prepared.result.witness.pid).toBe(child.pid);
  const drain = drainInput(prepared.result);
  const { result } = await online.success<"drain">(drain);
  const stop = stopInput(drain, result);
  expect((await online.send({ ...stop, payload: { ...stop.payload, receipt: newMaintenanceNonce() } })).status).toBe(409);
  expect((await client.health()).pid).toBe(child.pid);
  const { result: stopped, frame } = await online.success<"stop">(stop);
  expect(stopped.payload).toEqual({ ...stop.payload, ok: true });
  expect(online.verify({ ...stop, nonce: newMaintenanceNonce() }, frame)).toBeUndefined();
  expect(await exit).toEqual([0, null]);
  expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/);
});

it("does not rotate or repeat shutdown after a v2 stop has committed", async () => {
  const { addr, child, client, exit, home } = await subprocess(true);
  const online = v2Api(addr, home);
  const { result: prepared } = await online.success<"prepare">(await online.prepareInput());
  const drain = drainInput(prepared);
  const { result } = await online.success<"drain">(drain);
  const stop = stopInput(drain, result);
  const signals: unknown[] = [];
  child.on("message", (message) => signals.push(message));
  const signaled = once(child, "message");
  await online.success<"stop">(stop);
  expect((await signaled)[0]).toBe("signaled");
  const prior = client.key();
  const rotate = await fetch(`${client.base}/api/operator/rotate`, {
    method: "POST", headers: { "content-type": "application/json", "x-cafe-operator-key": prior }, body: "{}",
  });
  expect(rotate.status).toBe(409);
  expect(client.key()).toBe(prior);
  const duplicate = { ...stop, nonce: newMaintenanceNonce() };
  const { result: repeated } = await online.success<"stop">(duplicate);
  expect(repeated.payload).toEqual({ ...stop.payload, ok: true });
  expect((await online.send({ ...duplicate, payload: { ...stop.payload, receipt: newMaintenanceNonce() } })).status).toBe(409);
  child.send("release");
  expect(await exit).toEqual([0, null]);
  expect(signals).toEqual(["signaled"]);
});

it("exits the disposable daemon even when the v2 stop response is discarded", async () => {
  const { addr, child, exit, home } = await subprocess();
  const online = v2Api(addr, home);
  const { result: prepared } = await online.success<"prepare">(await online.prepareInput());
  const drain = drainInput(prepared);
  const { result } = await online.success<"drain">(drain);
  const stop = stopInput(drain, result);
  const req = request(`${online.base}/stop`, { method: "POST", headers: { "content-type": "application/json" } });
  const discarded = new Promise<number | undefined>((resolve, reject) => {
    req.once("response", (res) => { res.destroy(); resolve(res.statusCode); });
    req.once("error", reject);
  });
  req.end(JSON.stringify(online.proofs.signRequest(stop)));
  expect(await discarded).toBe(200);
  expect(await exit).toEqual([0, null]);
  expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/);
});

it("interoperates with the direct maintenance client against a disposable daemon", async () => {
  const { openMaintenance } = await import("../packages/cli/src/update-maintenance-client.ts");
  const { addr, child, exit, home } = await subprocess();
  const online = await openMaintenance(`http://${addr}`, home, homeId(home));
  expect(online?.witness).toMatchObject({ pid: child.pid, homeId: homeId(home) });
  expect(await online!.stop(0)).toMatchObject({ openThreads: 0, retryable: [] });
  expect(await exit).toEqual([0, null]);
  expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/);
});
