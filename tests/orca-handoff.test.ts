import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { CafeClient, type OrderHandle } from "@cafe/protocol/client";
import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
import type { ReportReceipt } from "@cafe/protocol";
import { openHandoff, type PanelReply, type PanelSession } from "../scripts/prototypes/orca-handoff.ts";
import { readOrcaConfig, withOrcaPanel } from "../scripts/prototypes/orca-socket.ts";
import { customer, identity, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const instance = { epoch: "owned-panel-epoch", socketPath: "/fixture/control.sock" };
const project = "scratch";
const repoId = "scratch-repo";
const submit = { action: "submit", project, idea: "Write the fixture's requested file." };
const commit = "f".repeat(40);

function panelFixture() {
  let epoch = instance.epoch;
  const sent: Array<{ route: string; bytes: string }> = [];
  const receipts = new Map<string, PanelReply>();
  let drop = false;
  let keep = true;
  let listedRevision = 2;
  let answerRefusal = false;
  let failLookup = false;
  let review = "passed";
  let done = true;
  let noChange = false;
  let refuseTemporarily = false;
  let disconnectBeforeCommit = false;
  const session: PanelSession = {
    async get(route) {
      if (route.endsWith("/brief")) {
        const groupId = route.split("/")[4]!;
        return { status: 200, body: {
          schema: "orca-group-brief-v1", groupId, repoId, state: done ? "done" : "running", stopState: null,
          commandRevision: 3, projectionSeq: 7, completion: { done: 1, total: 1 },
          delivery: keep ? "keep" : "working-tree", branch: `orca/${groupId}`,
          acceptance: { result: "passed", tip: commit }, requirementReview: { state: review, rounds: [{ tip: commit, result: "passed" }] },
        } };
      }
      if (/^\/api\/control\/groups\/[^/]+$/.test(route)) {
        const groupId = route.split("/")[4]!;
        return { status: 200, body: { schema: "orca-control-group-v1", epoch,
          summary: { groupId, repoId, state: "done", commandRevision: 3, projectionSeq: 7 },
          workItems: [{ taskId: "fixture", status: "completed", targetVersion: 1,
            ...(noChange ? { noChangeCompletion: { runId: "run-1" } } : {}),
          }],
        } };
      }
      if (route.endsWith("/requirement")) {
        const groupId = route.split("/")[4]!;
        return { status: 200, body: {
          schema: "orca-requirement-view-v1", epoch, summary: { groupId, repoId, commandRevision: listedRevision, requirement: { roundNo: 1 } },
          rounds: [{ roundNo: 1, state: "awaiting-answers", result: { questions: [{ id: "R1.Q1" }], glossary: [], adrs: [] } }],
        } };
      }
      const commandId = route.split("/").pop()!;
      if (failLookup) return { status: 503, body: {} };
      return receipts.get(commandId) ?? { status: 404, body: { error: { code: receipts.size === 0 ? "group-not-found" : "command-result-not-found", ...(receipts.size === 0 ? {} : { commandRevision: listedRevision }) } } };
    },
    async post(route, bytes, argumentsHash) {
      sent.push({ route, bytes });
      if (refuseTemporarily) {
        refuseTemporarily = false;
        return { status: 423, body: { error: { code: "busy", retryable: true } } };
      }
      if (disconnectBeforeCommit) { disconnectBeforeCommit = false; throw new Error("disconnected before commit"); }
      const { commandId, expectedRevision, payload } = JSON.parse(bytes);
      const answer = route.endsWith("/answer");
      const body = answer && answerRefusal ? { error: { code: "revision-conflict", commandRevision: listedRevision + 1 } } : {
        schema: "orca-command-success-v1", commandId, verb: answer ? "requirement-answer" : "requirement-open",
        target: { kind: "group", groupId: payload.groupId ?? route.split("/")[4] }, commandRevision: expectedRevision + 1,
        projectionSeq: 1, result: answer ? { kind: "requirement-answered", roundNo: payload.roundNo } : { kind: "requirement-opened", groupId: payload.groupId },
      };
      const status = answer ? answerRefusal ? 409 : 200 : 201;
      receipts.set(commandId, { status: 200, body: { schema: "orca-command-lookup-v1", originalStatus: status, body, argumentsHash } });
      if (drop) { drop = false; throw new Error("committed response dropped"); }
      return { status, body };
    },
  };
  return {
    sent, replace: () => { epoch = "new-panel-epoch"; }, dropNext: () => { drop = true; },
    temporarilyRefuse: () => { refuseTemporarily = true; }, disconnectBeforeCommit: () => { disconnectBeforeCommit = true; },
    tasksNeededNoChange: () => { noChange = true; },
    failNextLookup: () => { failLookup = true; }, restoreLookup: () => { failLookup = false; },
    deliveryPending: () => { keep = false; }, deliveryKept: () => { keep = true; },
    failReview: () => { review = "not-passed"; done = false; }, passReview: () => { review = "passed"; done = true; },
    changeRevision: () => { listedRevision += 1; }, refuseAnswer: () => { answerRefusal = true; },
    panel: async <T>(expected: typeof instance, run: (panel: PanelSession) => Promise<T>) => {
      if (expected.epoch !== epoch) throw new Error("Orca panel instance changed");
      return run(session);
    },
  };
}

async function cafeFixture() {
  const dir = tempDir(cleanup, "cafe-orca-");
  const daemon = await startDaemon("orca-handoff", { mode: "root", bind: "127.0.0.1" });
  cleanup.push(daemon.stop);
  const requester = await customer(daemon.addr);
  cleanup.push(() => requester.close());
  async function barista(persist = true) {
    const agent = Object.assign(new CafeClient({ daemon: daemon.addr, ...(persist ? { resumeStore: managedAgentResumeStore(join(dir, "agent.json")) } : {}) }), {
      async readOrder({ threadId, orderId }: { threadId: string; orderId: string }) {
        const result = await daemon.daemon.orderResult(threadId, orderId);
        return result && { ...result, threadId, orderId };
      },
    });
    cleanup.push(() => agent.close());
    const orders = new Map<string, OrderHandle>();
    agent.onOrder((handle) => orders.set(handle.order.orderId, handle));
    await agent.connect(identity("orca-prototype"));
    return { agent, orders };
  }
  const first = await barista();
  async function order(body: string) {
    const pair = await requester.ask({ body, to: "orca-prototype" });
    await waitFor(() => first.orders.has(pair.orderId));
    return { pair, handle: first.orders.get(pair.orderId)! };
  }
  const spool = join(dir, "spool");
  return { daemon, order, barista, first, requester, spool };
}

function reports(f: Awaited<ReturnType<typeof cafeFixture>>, pair: { threadId: string; orderId: string }) {
  const thread = f.daemon.daemon.thread(pair.threadId)!;
  return f.daemon.daemon.store.readOrderEvents(thread.meta.file, pair.orderId).filter(({ event }) => event.type === "order.reported");
}

describe("the isolated Cafe–Orca handoff", () => {
  it("ignores ordinary orders and refuses a cancelled, incomplete, or differently scoped submission", async () => {
    const f = await cafeFixture();
    const orca = panelFixture();
    const adapter = openHandoff({ stateDir: f.spool, instance, project, repoId, cafe: f.first.agent, panel: orca.panel });
    cleanup.push(() => adapter.close());
    const ordinary = await f.order("Question: please explain what Orca does.");
    await expect(adapter.advance(ordinary.handle)).resolves.toMatchObject({ state: "unbound" });
    await ordinary.handle.ack();
    await ordinary.handle.reply("The fixture's ordinary Cafe reply.");
    await untilClosed(f.requester, ordinary.pair.threadId, ordinary.pair.orderId);
    const { pair, handle } = await f.order(JSON.stringify(submit));
    expect(() => adapter.admit(pair, { ...submit, project: "elsewhere" })).toThrow();
    expect(() => adapter.admit(pair, { action: "submit", project })).toThrow();
    expect(() => adapter.admit(pair, { ...submit, command: "start" })).toThrow();
    adapter.admit(pair, submit);
    expect(() => adapter.admit({ ...pair, orderId: "different-order" }, submit)).toThrow();
    await handle.ack();
    await f.requester.cancel(pair.threadId, pair.orderId);
    await untilClosed(f.requester, pair.threadId, pair.orderId);
    await expect(adapter.advance(handle)).resolves.toMatchObject({ state: "order-closed" });
    expect(orca.sent).toEqual([]);
  });

  it("does not open Orca when a defer acknowledgement lacks an exact pending result", async () => {
    const f = await cafeFixture();
    const orca = panelFixture();
    const first = f.first.agent;
    const { pair, handle } = await f.order(JSON.stringify(submit));
    const adapter = openHandoff({ stateDir: f.spool, instance, project, repoId, panel: orca.panel, cafe: {
      get record() { return first.record; }, report: (p) => first.report(p), readOrder: first.readOrder,
      async defer() { await f.requester.cancel(pair.threadId, pair.orderId); },
    } });
    cleanup.push(() => adapter.close());
    adapter.admit(pair, submit);
    await expect(adapter.advance(handle)).resolves.toMatchObject({ state: "order-closed" });
    expect(orca.sent).toHaveLength(0);
  });

  it("reuses a committed Orca receipt and a committed Cafe report after reopening the adapter and Barista", async () => {
    const f = await cafeFixture();
    const orca = panelFixture();
    const config = { stateDir: f.spool, instance, project, repoId, panel: orca.panel };
    const first = f.first.agent;
    const a = openHandoff({ ...config, cafe: first });
    cleanup.push(() => a.close());
    expect(() => openHandoff({ ...config, cafe: first })).toThrow(/owner/);
    const { pair, handle } = await f.order(JSON.stringify(submit));
    a.admit(pair, submit);
    expect(statSync(join(f.spool, "handoff.json")).mode & 0o777).toBe(0o600);
    orca.dropNext();
    await expect(a.advance(handle)).rejects.toThrow("committed response dropped");
    expect(first.connected).toBe(true);
    await untilClosed(f.requester, pair.threadId, pair.orderId);
    expect(await f.daemon.daemon.orderResult(pair.threadId, pair.orderId)).toMatchObject({ status: "done", resultPending: true });
    a.close();
    const id = first.record!.agentId;
    first.close();
    await waitFor(() => (f.daemon.daemon.registry.get(id)?.status ?? "offline") === "offline");
    const resumed = (await f.barista()).agent;
    expect(resumed.record!.agentId).toBe(id);
    let dropped: ReportReceipt | undefined;
    const b = openHandoff({ ...config, cafe: {
      get record() { return resumed.record; }, defer: (p) => resumed.defer(p), readOrder: resumed.readOrder,
      async report(p) { dropped = await resumed.report(p); throw new Error("report response dropped"); },
    } });
    cleanup.push(() => b.close());
    const opened = await b.advance();
    expect(opened).toMatchObject({ state: "opened" });
    const groupId = (opened as { groupId: string }).groupId;
    expect(orca.sent).toHaveLength(1);
    expect(JSON.parse(orca.sent[0]!.bytes)).toMatchObject({ expectedRevision: 0, payload: { groupId, repoId, idea: submit.idea } });
    orca.failReview();
    await expect(b.observe()).resolves.toMatchObject({ state: "review-not-passed" });
    orca.passReview();
    orca.deliveryPending();
    await expect(b.observe()).resolves.toMatchObject({ state: "delivery-pending" });
    expect(reports(f, pair)).toHaveLength(0);
    orca.deliveryKept();
    await expect(b.observe()).rejects.toThrow("report response dropped");
    b.close();
    const c = openHandoff({ ...config, cafe: resumed });
    cleanup.push(() => c.close());
    await expect(c.observe()).resolves.toEqual({ state: "reported", eventId: dropped!.eventId });
    const events = reports(f, pair);
    expect(events.map(({ eventId }) => eventId)).toEqual([dropped!.eventId]);
    expect(events[0]!.event).toMatchObject({ text: `Orca kept ${commit} on orca/${groupId} (revision 3).` });
    expect(await f.daemon.daemon.orderResult(pair.threadId, pair.orderId)).not.toHaveProperty("resultPending");
  });

  it("recovers the same defer after response loss and freezes before sending on a changed Agent or panel", async () => {
    const f = await cafeFixture();
    const orca = panelFixture();
    const config = { stateDir: f.spool, instance, project, repoId, panel: orca.panel };
    const { pair, handle } = await f.order(JSON.stringify(submit));
    const first = f.first.agent;
    const a = openHandoff({ ...config, cafe: {
      get record() { return first.record; }, report: (p) => first.report(p), readOrder: first.readOrder,
      async defer(p) { await first.defer(p); throw new Error("defer response dropped"); },
    } });
    cleanup.push(() => a.close());
    a.admit(pair, submit);
    await expect(a.advance(handle)).rejects.toThrow("defer response dropped");
    expect(orca.sent).toHaveLength(0);
    a.close();
    const wrongAgent = openHandoff({ ...config, cafe: {
      record: { agentId: "wrong-agent" }, defer: (p) => first.defer(p), report: (p) => first.report(p), readOrder: first.readOrder,
    } });
    cleanup.push(() => wrongAgent.close());
    await expect(wrongAgent.advance()).rejects.toThrow(/Cafe Agent changed/);
    wrongAgent.close();
    const resumed = openHandoff({ ...config, cafe: first });
    cleanup.push(() => resumed.close());
    orca.failNextLookup();
    await expect(resumed.advance()).resolves.toMatchObject({ state: "orca-unknown" });
    expect(orca.sent).toHaveLength(0);
    orca.restoreLookup();
    orca.replace();
    await expect(resumed.advance()).rejects.toThrow("Orca panel instance changed");
    expect(orca.sent).toHaveLength(0);
  });

  it("rejects a persisted request that no longer matches the allowlisted handoff command", async () => {
    const f = await cafeFixture();
    const orca = panelFixture();
    const config = { stateDir: f.spool, instance, project, repoId, cafe: f.first.agent, panel: orca.panel };
    const adapter = openHandoff(config);
    cleanup.push(() => adapter.close());
    const { pair } = await f.order(JSON.stringify(submit));
    adapter.admit(pair, submit);
    adapter.close();
    const path = join(f.spool, "handoff.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...saved, request: { ...saved.request, route: "/api/control/other-operation" } }));
    expect(() => openHandoff(config)).toThrow("Handoff command does not match its binding");
    expect(orca.sent).toHaveLength(0);
  });

  it("replays the identical envelope after an uncommitted create and a retryable refusal", async () => {
    const f = await cafeFixture();
    const orca = panelFixture();
    const config = { stateDir: f.spool, instance, project, repoId, cafe: f.first.agent, panel: orca.panel };
    const initial = openHandoff(config);
    cleanup.push(() => initial.close());
    const { pair, handle } = await f.order(JSON.stringify(submit));
    initial.admit(pair, submit);
    await expect(initial.advance()).resolves.toEqual({ state: "awaiting-order" });
    expect(orca.sent).toHaveLength(0);
    orca.disconnectBeforeCommit();
    await expect(initial.advance(handle)).rejects.toThrow("disconnected before commit");
    initial.close();
    const reopened = openHandoff(config);
    cleanup.push(() => reopened.close());
    orca.temporarilyRefuse();
    await expect(reopened.advance()).resolves.toEqual({ state: "orca-unknown" });
    await expect(reopened.advance()).resolves.toMatchObject({ state: "opened" });
    expect(orca.sent).toHaveLength(3);
    expect(new Set(orca.sent.map(({ bytes }) => bytes)).size).toBe(1);
  });

  it("recognizes work completed without changes without claiming a delivered work commit", async () => {
    const f = await cafeFixture();
    const orca = panelFixture();
    const adapter = openHandoff({ stateDir: f.spool, instance, project, repoId, cafe: f.first.agent, panel: orca.panel });
    cleanup.push(() => adapter.close());
    const { pair, handle } = await f.order(JSON.stringify(submit));
    adapter.admit(pair, submit);
    await expect(adapter.advance(handle)).resolves.toMatchObject({ state: "opened" });
    orca.tasksNeededNoChange();
    const result = await adapter.observe();
    expect(result).toMatchObject({ state: "reported" });
    expect(reports(f, pair).map(({ event }) => event)).toMatchObject([{ text: expect.stringContaining("without changes") }]);
    expect(JSON.stringify(reports(f, pair))).not.toContain(commit);
  });

  it("does not replay an absent answer after the backend revision advanced", async () => {
    const f = await cafeFixture();
    const orca = panelFixture();
    const config = { stateDir: f.spool, instance, project, repoId, cafe: f.first.agent, panel: orca.panel };
    const adapter = openHandoff(config);
    cleanup.push(() => adapter.close());
    const { pair, handle } = await f.order(JSON.stringify(submit));
    adapter.admit(pair, submit);
    const opened = await adapter.advance(handle) as { groupId: string };
    orca.disconnectBeforeCommit();
    const answer = { action: "answer", groupId: opened.groupId, revision: 2, roundNo: 1, answers: [{ id: "R1.Q1", text: "Use JSON." }] };
    await expect(adapter.answer(pair, answer)).rejects.toThrow("disconnected before commit");
    adapter.close();
    orca.changeRevision();
    const recovered = openHandoff(config);
    cleanup.push(() => recovered.close());
    await expect(recovered.advance()).resolves.toEqual({ state: "orca-refused", code: "revision-conflict" });
    expect(orca.sent).toHaveLength(2);
  });

  it("pins clarification to the linked Order, group, revision, round and explicit question IDs", async () => {
    const f = await cafeFixture();
    const orca = panelFixture();
    const adapter = openHandoff({ stateDir: f.spool, instance, project, repoId, cafe: f.first.agent, panel: orca.panel });
    cleanup.push(() => adapter.close());
    const { pair, handle } = await f.order(JSON.stringify(submit));
    adapter.admit(pair, submit);
    const opened = await adapter.advance(handle);
    const { groupId } = opened as { groupId: string };
    const answer = { action: "answer", groupId, revision: 1, roundNo: 1, answers: [{ id: "R1.Q1", text: "Use JSON." }] };
    await expect(adapter.answer({ ...pair, threadId: "other-thread" }, answer)).rejects.toThrow(/bound Order/);
    await expect(adapter.answer(pair, answer)).resolves.toMatchObject({ state: "answer-stale" });
    orca.changeRevision();
    await expect(adapter.answer(pair, { ...answer, revision: 3, answers: [{ id: "other-question", text: "Use JSON." }] })).resolves.toMatchObject({ state: "answer-stale" });
    expect(orca.sent).toHaveLength(1);
    orca.refuseAnswer();
    orca.dropNext();
    const valid = { ...answer, revision: 3 };
    await expect(adapter.answer(pair, valid)).rejects.toThrow("committed response dropped");
    await expect(adapter.advance()).resolves.toMatchObject({ state: "orca-refused", code: "revision-conflict" });
    await expect(adapter.answer(pair, { ...valid, revision: 4 })).rejects.toThrow(/already bound/);
    expect(orca.sent).toHaveLength(2);
    expect(JSON.parse(orca.sent[1]!.bytes)).toMatchObject({ expectedRevision: 3, payload: { roundNo: 1, answers: [{ id: "R1.Q1", kind: "text", text: "Use JSON." }], glossaryDecisions: [], adrDecisions: [] } });
  });
});

function socketRoot() {
  // Darwin's UDS pathname limit is 104 bytes. TMPDIR on this machine is already 55 bytes.
  const root = realpathSync(mkdtempSync("/tmp/cah-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

it("does not reconnect a checked socket to a replacement listener at the same path", async () => {
  const socketPath = join(socketRoot(), "control.sock");
  const listen = async (epoch: string, received: string[]) => {
    const server = createServer((req, res) => {
      received.push(`${req.method} ${req.url}`);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ schema: "orca-control-config-v1", epoch, repositories: [] }));
    });
    server.listen(socketPath);
    await once(server, "listening");
    return server;
  };
  const old = await listen("original", []);
  const other: string[] = [];
  try {
    await expect(withOrcaPanel({ epoch: "original", socketPath }, async (session) => {
      old.closeAllConnections();
      await new Promise<void>((resolve, reject) => old.close((error) => error ? reject(error) : resolve()));
      const replacement = await listen("replacement", other);
      cleanup.push(() => new Promise<void>((resolve) => replacement.close(() => resolve())));
      return session.post("/api/control/requirements", "{}", "unused");
    })).rejects.toThrow();
    expect(other).toEqual([]);
    await expect(withOrcaPanel({ epoch: "original", socketPath }, (session) => session.get("/api/control/config")))
      .rejects.toThrow("Orca panel instance changed");
  } finally {
    if (old.listening) await new Promise<void>((resolve) => old.close(() => resolve()));
  }
});

const orcaRoot = process.env.CAFE_ORCA_HANDOFF_ORCA_ROOT;

it.skipIf(!orcaRoot)("recovers one command receipt through a real Orca panel socket after the Cafe handoff restarts", async () => {
  const root = socketRoot();
  const work = join(root, "repo");
  const state = join(root, "s");
  const socketPath = join(state, "control.sock");
  const agents = join(root, "agents.json");
  const projects = join(root, "projects.json");
  const profile = join(root, "profile.json");
  const binary = join(root, "fixture-ccloop");
  const controlledPort = join(orcaRoot!, "tests/control/fixtures/fake-ccloop-control.mjs");
  const loader = join(orcaRoot!, "node_modules/tsx/dist/loader.mjs");
  const orcaCli = join(orcaRoot!, "src/cli.ts");
  for (const file of [controlledPort, loader, orcaCli]) expect(existsSync(file), file).toBe(true);
  for (const dir of ["repo", "home", "tmp", "control", "vault", "person", "panel", "corrections", "no-web"]) mkdirSync(join(root, dir), { mode: 0o700 });
  const env = {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: join(root, "home"), TMPDIR: join(root, "tmp"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.test",
    ORCA_CONTROL_DIR: join(root, "control"), ORCA_PANEL_DIR: join(root, "panel"), ORCA_PERSON_DIR: join(root, "person"),
    ORCA_VAULT_DIR: join(root, "vault"), ORCA_CORRECTIONS_DIR: join(root, "corrections"), ORCA_PROJECTS_FILE: projects,
    ORCA_AGENTS_TABLE: agents, ORCA_CCLOOP_BIN: binary,
  };
  const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: work, env, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  writeFileSync(join(work, "README.md"), "# Local handoff fixture\n");
  git("add", "README.md");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  copyFileSync(controlledPort, binary);
  chmodSync(binary, 0o700);
  const fixtureCapabilities = { usageObservation: "phase-end", budgetEnforcement: "soft", contextObservation: "unavailable",
    handoffControl: "durable", handoffExecution: "mechanical-in-run-v1", contextWindowTokens: 1_000_000, requestBoundProof: null };
  writeFileSync(agents, JSON.stringify({ capabilities: fixtureCapabilities, singleCallExecution: "v1", features: { protocol: 1, tokenPolicy: "optional-v1" } }), { mode: 0o600 });
  writeFileSync(projects, JSON.stringify({ version: 1, controlStateDir: state, projects: [{ id: project, name: project, path: work }] }), { mode: 0o600 });
  writeFileSync(profile, JSON.stringify({ schema: "orca-execution-profile-snapshot-v2", profile: {
    profileId: "all", allowedWorkKinds: ["budget-estimate", "goal-review", "handoff", "task"], contextTokenizer: null, workMaxOutputTokens: 1000,
    capabilities: fixtureCapabilities,
    estimatorPreflight: { instructionVersion: "1", schemaVersion: "budget-estimate-v1", maxOutputTokens: 64_000, framingTokenOverhead: 17,
      tokenizer: { kind: "utf8-upper-bound", numerator: 2, denominator: 3, proofRef: "proof" } },
  }, resolved: { proofDocumentContentHashes: ["c".repeat(64)], tokenizerArtifactHashes: [], secretValueHashes: [] } }));
  const cli = ["--import", loader, orcaCli];
  const panel = spawn(process.execPath, [...cli, "panel", "run", "--by", "fixture", "--port", "0", "--dist", join(root, "no-web"),
    "--profile", profile, "--estimator-profile", "all", "--estimate-mode", "soft", "--control-wake-ms", "100"],
  { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  panel.stderr!.on("data", (bytes: Buffer) => { stderr += bytes.toString(); });
  const exited = once(panel, "close");
  cleanup.push(async () => {
    panel.kill("SIGTERM");
    const waited = await Promise.race([exited.then(() => true), delay(5_000, false, { ref: false })]);
    if (!waited) { panel.kill("SIGKILL"); await exited; }
  });
  await waitFor(() => existsSync(socketPath) || panel.exitCode !== null, 15_000);
  expect(panel.exitCode, stderr).toBeNull();
  const live = await readOrcaConfig(socketPath);
  const repository = live.repositories.find(({ displayName }) => displayName === project);
  expect(repository).toBeDefined();
  const bound = { epoch: live.epoch, socketPath };
  const get = (route: string) => withOrcaPanel(bound, (sock) => sock.get(`/api/control/${route}`));
  const f = await cafeFixture();
  const { pair, handle } = await f.order(JSON.stringify(submit));
  const config = { stateDir: f.spool, instance: bound, project, repoId: repository!.repoId };
  let postCount = 0;
  const initial = openHandoff({ ...config, cafe: f.first.agent, panel: (pin, run) => withOrcaPanel(pin, (sock) => run({
    get: (route) => sock.get(route), async post(route, bytes, argsHash) {
      const response = await sock.post(route, bytes, argsHash);
      expect(response, JSON.stringify(response)).toMatchObject({ status: 201, body: { result: { kind: "requirement-opened" } } });
      postCount += 1;
      throw new Error("real Orca committed open before response loss");
    },
  })) });
  cleanup.push(() => initial.close());
  initial.admit(pair, submit);
  await expect(initial.advance(handle)).rejects.toThrow("real Orca committed open before response loss");
  initial.close();
  const originalAgentId = f.first.agent.record!.agentId;
  f.first.agent.close();
  await waitFor(() => (f.daemon.daemon.registry.get(originalAgentId)?.status ?? "offline") === "offline");
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { join } from "node:path";
    import { CafeClient } from "@cafe/protocol/client";
    import { managedAgentResumeStore } from "@cafe/protocol/cafe-file";
    import { openHandoff } from "./scripts/prototypes/orca-handoff.ts";
    import { withOrcaPanel } from "./scripts/prototypes/orca-socket.ts";
    const [addr, configJson, identityJson] = process.argv.slice(1);
    const config = JSON.parse(configJson);
    const cafe = new CafeClient({ daemon: addr, resumeStore: managedAgentResumeStore(join(config.stateDir, "..", "agent.json")) });
    try {
      const record = await cafe.connect(JSON.parse(identityJson));
      const lookups = [];
      const adapter = openHandoff({ ...config, cafe: Object.assign(cafe, {
        async readOrder({ threadId, orderId }) {
          const response = await fetch('http://' + addr + '/api/threads/' + threadId + '/result?orderId=' + orderId);
          if (!response.ok) throw new Error('Cafe result evidence unavailable');
          return { ...await response.json(), threadId, orderId };
        },
      }), panel: (pin, run) => withOrcaPanel(pin, (sock) => run({
        get(route) { lookups.push(route); return sock.get(route); },
        post() { throw new Error("An already committed command must not be resent"); },
      })) });
      try {
        const opened = await adapter.advance();
        console.log(JSON.stringify({ opened, lookups, agentId: record.agentId }));
      } finally { adapter.close(); }
    } finally { cafe.close(); }
  `, f.daemon.addr, JSON.stringify(config), JSON.stringify(identity("orca-prototype"))], {
    env: { ...env, CAFE_HOME: f.daemon.home, CAFE_DISCOVERY: "0", CAFE_DAEMON: f.daemon.addr }, timeout: 15_000,
  });
  const { opened, lookups, agentId } = JSON.parse(stdout) as { opened: { state: string; groupId: string }; lookups: string[]; agentId: string };
  expect(agentId).toBe(originalAgentId);
  expect(opened).toMatchObject({ state: "opened" });
  const { groupId } = opened;
  const groups = (await get("summary")).body as { groups: Array<{ groupId: string; commandRevision: number }> };
  expect(groups.groups).toEqual([expect.objectContaining({ groupId, commandRevision: 1 })]);
  expect(postCount).toBe(1);
  expect(lookups).toEqual([expect.stringMatching(new RegExp(`^/api/control/groups/${groupId}/commands/cafe-`))]);
  const req = await get(`groups/${groupId}/requirement`);
  expect(req).toMatchObject({ status: 200, body: { requirement: { idea: submit.idea, repoId: repository!.repoId } } });
  const native = execFileSync(process.execPath, [...cli, "requirement", "show", groupId, "--json", "--control-state-dir", state], {
    cwd: work, env, encoding: "utf8", timeout: 10_000,
  });
  expect(JSON.parse(native)).toMatchObject({ status: 200, body: { summary: { groupId }, requirement: { idea: submit.idea } } });
  expect(await f.daemon.daemon.orderResult(pair.threadId, pair.orderId)).toMatchObject({ resultPending: true });
  expect(reports(f, pair)).toHaveLength(0);
  expect(git("rev-parse", "refs/heads/main")).toBe(base);
}, 45_000);
