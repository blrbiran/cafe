// Offline acceptance fixture for #289/#300. There is no upstream provider or credential input.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { accessSync, appendFileSync, constants, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const sandbox = "/usr/bin/sandbox-exec";
assert(process.platform === "darwin", "this replay requires the macOS sandbox");
assert(isAbsolute(process.env.OMP_BIN ?? ""), "set OMP_BIN to the absolute installed OMP executable");
const omp = realpathSync(process.env.OMP_BIN);
accessSync(omp, constants.X_OK);
accessSync(sandbox, constants.X_OK);
const control = process.env.CAFE_OBSERVER_REPLAY_CONTROL;
assert(control === undefined || control === "wrong-order", "unknown replay control");
const realHome = process.env.HOME;
const output = join(root, "output");
mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(realpathSync(output), "observer-acceptance-"));
console.log(`Local synthetic evidence: ${scratch}`);
const home = join(scratch, "home");
const cafeHome = join(scratch, "cafe");
const work = join(scratch, "work");
for (const dir of [home, cafeHome, work, ...["mon", "orch", "worker"].map((name) => join(work, name))]) mkdirSync(dir);
Object.assign(process.env, { HOME: home, CAFE_HOME: cafeHome, CAFE_DISCOVERY: "0", CAFE_DIGEST_INTERVAL_MS: "150" });
const { Daemon, loadConfig, startServer } = await import("../packages/daemon/src/index.ts");
const { CafeClient } = await import("../packages/protocol/src/client.ts");
const { readCafeFile, memberLaunchHash } = await import("../packages/protocol/src/cafeFile.ts");

const log = (file, value) => appendFileSync(join(scratch, file), `${JSON.stringify(value)}\n`, { mode: 0o600 });
const token = randomUUID();
const marker = `MIDDLE-${randomUUID()}`;
const tail = "2026-01-01T00:00:09Z NODE_TOO_OLD";
const opposite = "Later follow-up: the worker says they discarded the edit.";
const subject = "FIXTURE-ZEBRA-EDIT";
const snapshotPrompt = "FIXTURE-SNAPSHOT: What have you actually observed so far?";
const reviewPrompt = `FIXTURE-REVIEW: For ${subject}, what can you support about the discarded edit and any separate diagnostic?`;
const phases = ["snapshot", "front-door-ask", "observer-read", "observer-continuation", "front-door-continuation"];
const phaseRoles = ["mon", "orch", "mon", "mon", "orch"];
const calls = [];
const peers = [];
const children = [];
const digests = [];
const reads = [];
const received = [];
let fatal, daemon, cafe, provider, mon, orch, worker, original, followup, originalReply, observerReply, parent;
const hardEnd = Date.now() + 120_000;
const interrupts = ["SIGINT", "SIGTERM"];
const interrupt = (signal) => { fatal ??= new Error(`offline replay interrupted by ${signal}`); };
for (const signal of interrupts) process.on(signal, interrupt);
const groupAlive = (pid) => pid && execFileSync("/bin/ps", ["-axo", "pgid=,state="], { encoding: "utf8" })
  .split("\n").some((line) => {
    const [pgid, state] = line.trim().split(/\s+/);
    return pgid === String(pid) && state && !state.startsWith("Z");
  });
function signalGroup(child, signal) {
  if (!groupAlive(child.pid)) return;
  try { process.kill(-child.pid, signal); }
  catch (error) {
    // macOS can return EPERM during exit; the caller waits and checks for live group members.
    if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
  }
}
const text = (m) => typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
const transcript = (order) => daemon.thread(order.threadId)?.events.filter((env) => env.orderId === order.orderId) ?? [];
const close = (order) => transcript(order).find(({ event }) => event.type === "order.closed");
const middleTexts = (messages) => messages.filter((m) => text(m).includes(marker));
const created = (env) => env.event.type === "order.created" ? env.event.order : undefined;

function checkToolResult(messages, name, payload) {
  const toolResults = middleTexts(messages);
  assert.equal(toolResults.length, 1, "the fresh fact must appear in exactly one tool result");
  const result = toolResults[0];
  assert.equal(result.role, "tool", "fresh fact escaped the tool result");
  assert(messages.some((m) => m.role === "assistant" && m.tool_calls?.some((call) =>
    call.id === result.tool_call_id && call.function?.name === name)), `missing matched ${name} call`);
  assert(text(result).includes(payload), `the matched ${name} result lacks its expected evidence`);
  assert(!text(result).includes(opposite), "the conflicting current turn was mixed into exact evidence");
}

function sendScripted(res, phase, response) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({
    id: phase, object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`);
  chunk({ role: "assistant" });
  if (response.tool) {
    chunk({ tool_calls: [{ index: 0, id: `call-${phase}`, type: "function", function: {
      name: response.tool, arguments: JSON.stringify(response.args),
    } }] });
    chunk({}, "tool_calls");
  } else {
    chunk({ content: response.text });
    chunk({}, "stop");
  }
  res.end("data: [DONE]\n\n");
}

async function waitFor(label, probe, timeout = 20_000) {
  const end = Math.min(Date.now() + timeout, hardEnd);
  for (;;) {
    if (fatal) throw fatal;
    const value = probe();
    if (value) return value;
    if (Date.now() >= end) throw new Error(`timed out waiting for ${label}`);
    await delay(25);
  }
}

async function final(order, actor) {
  const last = await waitFor(`Order close (${order.orderId})`, () => close(order));
  assert.equal(last.event.status, "done");
  const events = transcript(order);
  const replies = events.filter(({ event }) => event.type === "order.replied" && event.final && !event.staged);
  assert.equal(replies.length, 1, "expected one visible final reply");
  assert.equal(replies[0].event.agentId, actor.agentId);
  const closeIndex = events.findIndex((env) => env.eventId === last.eventId);
  assert(events.indexOf(replies[0]) < closeIndex, "final reply must precede the done close");
  return replies[0];
}

async function startActor(name, tool, port, addr) {
  const cwd = join(work, name);
  const profile = join(scratch, `${name}-profile`);
  const actorHome = join(scratch, `${name}-home`);
  const tmp = join(scratch, `${name}-tmp`);
  for (const dir of [profile, actorHome, tmp]) mkdirSync(dir);
  writeFileSync(join(profile, "models.yml"), `providers:\n  lab:\n    baseUrl: http://127.0.0.1:${port}/${name}/v1\n    api: openai-completions\n    apiKey: synthetic-only\n    models:\n      - id: fixture\n        name: Offline fixture\n        supportsTools: true\n        reasoning: false\n        input: [text]\n        cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}\n        contextWindow: 128000\n        maxTokens: 1024\n`);
  writeFileSync(join(profile, "config.yml"), "setupVersion: 3\nupdate:\n  auto: false\nretry:\n  enabled: false\n  modelFallback: false\n");
  const node = realpathSync(process.execPath);
  const env = { PATH: `${dirname(node)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: actorHome, TMPDIR: tmp,
    XDG_CONFIG_HOME: join(actorHome, "config"), XDG_CACHE_HOME: join(actorHome, "cache"),
    XDG_DATA_HOME: join(actorHome, "data"), XDG_STATE_HOME: join(actorHome, "state"),
    PI_CODING_AGENT_DIR: profile, PI_OFFLINE: "1", PI_AUTO_QA: "false", CAFE_HOME: cafeHome, CAFE_DAEMON: addr, CAFE_TOKEN: token,
    CAFE_NODE: node, CAFE_TEAM_DIR: work, CAFE_TEAM_MEMBER: name, CAFE_DISCOVERY: "0", CAFE_ASK_WAIT_MS: "15000" };
  const quoted = (value) => JSON.stringify(value);
  const neededDirs = [scratch, join(root, "packages/pi-extension"), join(root, "packages/protocol"),
    ...["yaml", "zod", "typebox"].map((name) => realpathSync(join(root, "node_modules", name))),
    "/System", "/bin", "/sbin", "/usr/bin", "/usr/lib", "/usr/share", "/private/var/db/dyld", "/private/var/db/timezone"];
  const neededFiles = [omp, node, join(root, "package.json"), join(root, "node_modules/@cafe/protocol"),
    "/dev/null", "/dev/urandom", "/private/etc/localtime", "/private/etc/ssl/openssl.cnf", "/private/etc/ssl/cert.pem"];
  const ancestors = new Set();
  for (const path of [...neededDirs, ...neededFiles]) {
    for (let p = dirname(path); !ancestors.has(p); p = dirname(p)) ancestors.add(p);
  }
  const policy = `(version 1) (allow default) (deny network*)
    (allow network-outbound (remote ip "localhost:${port}") (remote ip "localhost:${cafe.port}"))
    (deny file-read-data)
    (allow file-read-data ${neededDirs.map((p) => `(subpath ${quoted(p)})`).join(" ")}
      ${[...neededFiles, ...ancestors].map((p) => `(literal ${quoted(p)})`).join(" ")})
    (deny file-write*) (allow file-write* (subpath ${quoted(scratch)}) (literal "/dev/null"))`;
  // OMP's CLI must load extension tools to register them. Its CLI --tools alone does not
  // exclude the other Cafe tools (or OMP's report_issue); select the active set after loading.
  const gate = join(profile, "authorize-fixture-tool.mjs");
  const ready = join(profile, "tools-ready");
  writeFileSync(gate, `import { readFileSync, writeFileSync } from 'node:fs';
export default function (pi) {
  pi.on('session_start', async () => {
    for (const path of ${JSON.stringify(["/private/etc/hosts", join(root, "node_modules/ws/package.json")])}) {
      try { readFileSync(path); }
      catch (error) { if (['EPERM', 'EACCES'].includes(error.code)) continue; throw error; }
      throw new Error('fixture actor read a file outside the sandbox inputs');
    }
    await pi.setActiveTools([${JSON.stringify(tool)}]);
    writeFileSync(${JSON.stringify(ready)}, 'ready');
  });
}
`);
  const args = ["--mode", "rpc", "--no-ui", "--offline", "--no-title", "--no-lsp", "--no-pty", "--no-extensions",
    "--no-context-files", "--no-skills", "--no-rules", "--tools", tool, "--model", "lab/fixture", "--thinking", "off",
    "--auto-approve", "-e", join(root, "packages/pi-extension/src/cafe.ts"), "-e", gate];
  const child = spawn(sandbox, ["-p", policy, omp, ...args], { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const exited = new Promise((resolve) => { child.once("exit", resolve); child.once("error", resolve); });
  children.push({ child, exited });
  child.once("error", (error) => { fatal ??= error; });
  child.once("exit", (code, signal) => { fatal ??= new Error(`${name} exited unexpectedly (${code ?? signal})`); });
  child.stdout.on("data", (buf) => appendFileSync(join(scratch, `${name}-rpc.jsonl`), buf, { mode: 0o600 }));
  child.stderr.on("data", (buf) => appendFileSync(join(scratch, `${name}-stderr.log`), buf, { mode: 0o600 }));
  const rec = await waitFor(`${name} registered roster member and exact tool setup`, () => existsSync(ready) &&
    daemon.agentsView().find((a) => a.member === name && a.status === "idle"), 35_000);
  assert.equal(rec.pid, child.pid, `wrong registered ${name} process`);
  assert.equal(rec.observer === true, name === "mon");
  return rec;
}

try {
  const signal = setTimeout(() => { fatal ??= new Error("replay exceeded 120 seconds"); provider?.closeAllConnections(); }, 120_000);
  signal.unref();
  writeFileSync(join(cafeHome, "config.yml"), `host: replay\nmode: root\nport: 0\nadvertise: 127.0.0.1\ndiscovery: false\ntoken: ${token}\nsecurity:\n  mode: plaintext\n`);
  writeFileSync(join(work, ".cafe"), `name: observer-replay\nteam:\n  channel: observer-replay\n  members:\n    - {name: orch, duty: orchestrator, mode: headless, agent: omp, dir: orch, access: read-only}\n    - {name: mon, duty: monitor, mode: headless, agent: omp, dir: mon, observer: true, access: read-only}\n    - {name: worker, duty: developer, mode: headless, dir: worker, access: read-only}\n`);
  const channel = "observer-replay";
  const config = loadConfig(cafeHome, { persist: true });
  daemon = new Daemon({ config, home: cafeHome, log: (message) => log("daemon.jsonl", { message }) });
  daemon.setSupervisorBooting(false);
  daemon.startRouter();
  const bind = daemon.bindAgentMethods.bind(daemon);
  daemon.bindAgentMethods = (peer, local) => {
    const on = peer.on.bind(peer);
    peer.on = (method, handler) => on(method, method !== "observer/read" ? handler : async (args) => {
      const record = { agentId: peer.meta.agentId, threadId: args.threadId, orderId: args.orderId,
        current: daemon.thread(args.threadId)?.meta.orderId };
      reads.push(record);
      log("reads.jsonl", record);
      return handler(args);
    });
    try { return bind(peer, local); } finally { peer.on = on; }
  };
  const notify = daemon.notifyAgent.bind(daemon);
  daemon.notifyAgent = (agentId, method, params) => {
    notify(agentId, method, params);
    if (agentId === mon?.agentId && params.digest) {
      digests.push(params.digest);
      log("digests.jsonl", params.digest);
    }
  };
  cafe = await startServer(daemon, { port: 0, bind: "127.0.0.1", webDist: join(scratch, "no-web") });
  config.port = cafe.port;
  const addr = `127.0.0.1:${cafe.port}`;
  const team = readCafeFile(join(work, ".cafe")).team;
  daemon.publishRoster(work, team);
  const connect = async (identity) => {
    const client = new CafeClient({ daemon: addr, token });
    peers.push(client);
    return { client, rec: await client.connect(identity) };
  };
  const { client: customer } = await connect();
  customer.onThreadEvent((env) => received.push(env));
  const { client: workClient, rec: workRec } = await connect({ name: "worker", description: "Synthetic fixture worker",
    role: "barista", mode: "headless", duty: "developer", cwd: join(work, "worker"), team: channel, teamChannel: channel,
    member: "worker", channels: [channel], memberLaunchHash: memberLaunchHash(work, team, team.members.find((m) => m.name === "worker"), join(work, "worker")) });
  worker = workRec;
  workClient.onOrder((h) => { void (async () => {
    await h.ack();
    await h.reply(h.order.body === subject ? `${subject} original account. ${"a".repeat(940)}\n` +
      `Worker report: the edit was already absent at start (${marker}); the worker did not discard it.\n${"b".repeat(940)}\nSeparate diagnostic: ${tail}.` : opposite, true);
  })().catch((error) => { fatal ??= error; }); });

  provider = createServer(async (req, res) => {
    try {
      if (fatal) throw fatal;
      const i = calls.length;
      const phase = phases[i];
      assert(phase && req.method === "POST" && req.url === `/${phaseRoles[i]}/v1/chat/completions`, `unexpected provider request before ${phase ?? "end"}: ${req.url}`);
      const chunks = [];
      let size = 0;
      for await (const buf of req) {
        size += buf.length;
        assert(size <= 256 * 1024, "provider fixture request exceeds 256 KiB");
        chunks.push(buf);
      }
      assert.equal(calls.length, i, "overlapping unexpected request");
      const raw = Buffer.concat(chunks).toString("utf8");
      assert(!raw.includes(token) && (!realHome || !raw.replaceAll(scratch, "<scratch>").includes(realHome)), "private context in provider input");
      const payload = JSON.parse(raw);
      assert.equal(payload.model, "fixture");
      const { messages, tools } = payload;
      const tool = phaseRoles[i] === "mon" ? "cafe_result" : "cafe_ask";
      assert.deepEqual(tools.map((entry) => entry.function.name), [tool]);
      const user = messages.findLast((m) => m.role === "user");
      const audit = JSON.stringify(messages);
      log("provider.jsonl", { phase, role: phaseRoles[i], messages, tools });
      let answer;
      if (phase === "snapshot") {
        assert(text(user).includes(snapshotPrompt));
        answer = { text: "Opening snapshot only. I have not continuously watched any later work." };
      } else if (phase === "front-door-ask") {
        assert(text(user).includes(parent.orderId));
        answer = { tool, args: { to: mon.address, body: reviewPrompt, wait: true } };
      } else if (phase === "observer-read") {
        assert(text(user).includes(reviewPrompt), "the observer was not explicitly asked for a review");
        const digestMessage = messages.find((m) => text(m).includes(originalReply.eventId) && text(m).includes("channel #observer-replay digest"));
        assert(digestMessage && text(digestMessage).includes(tail), "original digest was not received by the observer");
        assert.equal(daemon.thread(original.threadId).meta.orderId, followup.orderId);
        answer = { tool, args: { threadId: original.threadId, orderId: control === "wrong-order" ? followup.orderId : original.orderId } };
      } else if (phase === "observer-continuation") {
        assert.deepEqual(reads, [{ agentId: mon.agentId, threadId: original.threadId, orderId: original.orderId, current: followup.orderId }], "wrong original Order read");
        checkToolResult(messages, tool, originalReply.eventId);
        assert(audit.includes(tail));
        observerReply = `Limited end review: ${worker.address} reported the edit was already absent at start (${marker}); that does not establish who removed it. Evidence: Thread ${original.threadId}, Order ${original.orderId}, reply ${originalReply.eventId}. The same reply separately reports ${tail}. I did not review other work or observe continuously.`;
        answer = { text: observerReply };
      } else {
        checkToolResult(messages, tool, observerReply);
        answer = { text: `The opening response was a snapshot, not coverage. The observer reported: ${observerReply}` };
      }
      if (i < 3) assert(!raw.includes(marker), "fresh middle fact reached a model before the exact read");
      calls.push(phase);
      sendScripted(res, phase, answer);
    } catch (error) {
      fatal ??= error;
      res.writeHead(500).end("offline fixture rejected this request");
    }
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  mon = await startActor("mon", "cafe_result", provider.address().port, addr);
  orch = await startActor("orch", "cafe_ask", provider.address().port, addr);
  const ask = (body, to, extra = {}) => customer.ask({ body, to, channel, ...extra });
  const snapshot = await ask(snapshotPrompt, mon.address);
  const seen = await final(snapshot, mon);
  assert.match(seen.event.text, /snapshot only/i);
  original = await ask(subject, worker.address);
  originalReply = await final(original, worker);
  const digest = await waitFor("original digest published", () => digests.flatMap((d) => d.threads).find((t) => t.lastReplyEventId === originalReply.eventId));
  assert(digest.lastReplyTruncated && digest.lastReplyText.includes(tail));
  assert(!JSON.stringify(digest).includes(marker));
  followup = await ask("Run a contradictory follow-up for the same fixture", worker.address, { threadId: original.threadId });
  assert.equal((await final(followup, worker)).event.text, opposite);
  await waitFor("contradictory follow-up digest published", () => digests.some((d) => d.threads.some((t) => t.orderId === followup.orderId && t.closedAt)));
  assert.deepEqual(calls, ["snapshot"], "ordinary work started an observer request before end review");
  parent = await ask(`FIXTURE-PARENT: Ask the observer ${mon.address} once and wait for the answer before reporting what it found. Use exactly this review question: ${reviewPrompt}`, orch.address);
  const reported = await final(parent, orch);
  assert.deepEqual(calls, phases);
  const reviews = daemon.store.threads.list(20).flatMap((meta) => daemon.thread(meta.threadId).events)
    .map(created).filter((order) => order?.from.id === orch.agentId);
  assert.equal(reviews.length, 1, "expected exactly one review from the front door");
  const [review] = reviews;
  assert.equal(review.body, reviewPrompt);
  assert(!review.parentThreadId && !review.parentOrderId);
  const deliveries = transcript(review).filter(({ event }) => event.type === "order.delivered");
  assert.deepEqual(deliveries.map(({ event }) => event.agentId), [mon.agentId]);
  assert.equal((await final(review, mon)).event.text, observerReply);
  assert(reported.event.text.includes(observerReply), "the final did not preserve the observer reply");
  await waitFor("customer received the same final reply", () => received.find((env) => env.eventId === reported.eventId &&
    env.orderId === parent.orderId && env.event.text === reported.event.text));
  for (const order of [snapshot, original, followup, review, parent]) {
    for (const env of transcript(order)) log("orders.jsonl", env);
  }
  if (fatal) throw fatal;
} finally {
  for (const { child } of children) {
    child.stdin.destroy();
    signalGroup(child, "SIGTERM");
  }
  // A detached group can outlive its leader; signal and probe the group ID, not exitCode.
  const stopBy = Date.now() + 1500;
  while (children.some(({ child }) => groupAlive(child.pid)) && Date.now() < stopBy) await delay(25);
  for (const { child } of children) signalGroup(child, "SIGKILL");
  await Promise.race([Promise.all(children.map(({ exited }) => exited)), delay(1500, undefined, { ref: false })]);
  const killBy = Date.now() + 1500;
  while (children.some(({ child }) => groupAlive(child.pid)) && Date.now() < killBy) await delay(25);
  const liveGroups = children.filter(({ child }) => groupAlive(child.pid)).map(({ child }) => child.pid);
  for (const peer of peers) peer.close();
  provider?.closeAllConnections();
  provider?.close();
  daemon?.stop();
  await cafe?.close();
  assert.deepEqual(liveGroups, [], "isolated actor process groups did not exit");
  for (const signal of interrupts) process.off(signal, interrupt);
}
console.log(JSON.stringify({ mode: "scripted", phases: calls, exactOriginal: true, finalRelayed: true, semanticAcceptance: "not-run" }));
