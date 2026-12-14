import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentRecord } from "@cafe/protocol";
import { probeGroup, readProcessGroup, readProcessStart } from "../packages/daemon/src/proc/processStart.ts";
import type { WorkerInfo } from "../packages/daemon/src/supervisor.ts";
import { fixtureKey, startProvider } from "./pi-resource-drill-provider.ts";

const script = fileURLToPath(import.meta.url);
const repo = realpathSync(dirname(dirname(script)));
const node = realpathSync(process.execPath);
const sandbox = "/usr/bin/sandbox-exec";
const deadlineMs = 15_000;
const execFileAsync = promisify(execFile);
const entrySuffix = "/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js";
const phases = ["initial", "retry", "restore"] as const;
const arms = ["project", "global", "prepared"] as const;
type Arm = typeof arms[number];
type Phase = typeof phases[number];
type Guard = { pid: number; started: string; parent: number };
type Receipt = { threadId: string; orderId: string };
type Final = { agentId: string; eventId: string; source?: string; text: string; resultPending?: boolean };
type Result = { status: string; replies: Final[]; resultPending?: boolean; evidencePartial?: boolean };

class CleanupUnconfirmed extends Error {}

function json(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value), { mode: 0o600 });
}

function quote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function until<T>(label: string, read: () => T | undefined | Promise<T | undefined>, signal?: AbortSignal): Promise<T> {
  const end = Date.now() + deadlineMs;
  do {
    signal?.throwIfAborted();
    const value = await read();
    if (value !== undefined) return value;
    await setTimeout(40);
  } while (Date.now() < end);
  throw new Error(`timed out waiting for ${label}`);
}

// The daemon runs as an owned child with a fixture-only environment and loopback listener.
async function daemonChild() {
  assert.ok(process.send && process.env.CAFE_HOME);
  const home = realpathSync(process.env.CAFE_HOME);
  assert.match(home, /^\/private\/tmp\/cafe-pi-resources-[^/]+\/(project|global|prepared)\/cafe$/);
  assert.equal(home, join(process.cwd(), "cafe"));
  const stopping = new Promise<void>((resolve) => {
    process.once("disconnect", resolve);
    process.once("SIGTERM", resolve);
  });
  const { runDaemon } = await import("@cafe/daemon");
  const daemon = await runDaemon({ home, bind: "127.0.0.1", port: Number(process.argv[3] ?? 0) });
  if (process.connected) process.send({ port: daemon.server.port });
  await stopping;
  const guards = daemon.daemon.supervisor?.list().flatMap((worker) => worker.pid ? [worker.pid] : []) ?? [];
  await daemon.stop();
  for (const pid of guards) await gone(pid);
}

function localRequest<T>(port: number, path: string, body: unknown, owner: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, agent: false, signal: AbortSignal.timeout(3000),
      ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": owner } }),
    }, (res) => {
      res.setEncoding("utf8");
      let text = "";
      res.on("data", (chunk: string) => { text += chunk; });
      res.on("error", reject);
      res.on("end", () => {
        try {
          assert.equal(res.statusCode, 200, `${path} returned ${res.statusCode}${res.statusCode === 200 ? "" : `: ${text.slice(0, 300)}`}`);
          resolve(JSON.parse(text) as T);
        } catch (error) { reject(error); }
      });
    });
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function boot(cwd: string, env: NodeJS.ProcessEnv, owner: string, port = 0) {
  const child = spawn(node, [script, "--daemon-child", String(port)], { cwd, env, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exited = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  const ready = Promise.race([
    once(child, "message").then(([message]) => message as { port: number }),
    exited.then(([code, signal]) => { throw new Error(`fixture daemon exited before readiness (${code ?? signal})`); }),
  ]);
  async function stop() {
    if (child.connected) child.disconnect();
    try {
      const [code] = await bounded(exited, "fixture daemon exit");
      assert.equal(code, 0, "fixture daemon did not stop cleanly");
    } catch (error) {
      if (child.pid && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      throw new CleanupUnconfirmed("fixture daemon cleanup could not be confirmed", { cause: error });
    }
  }
  try {
    const listening = (await bounded(ready, "fixture daemon readiness")).port;
    assert.ok(child.pid && Number.isInteger(listening) && listening > 0 && (!port || listening === port));
    return { pid: child.pid, port: listening, stop,
      api<T>(path: string, body?: unknown) { return localRequest<T>(listening, path, body, owner); },
    };
  } catch (error) {
    if (child.exitCode === null && child.signalCode === null) await stop();
    throw error;
  }
}

async function bounded<T>(work: Promise<T>, label: string): Promise<T> {
  const timer = new AbortController();
  try {
    return await Promise.race([work, setTimeout(deadlineMs, undefined, { signal: timer.signal }).then(() => {
      throw new Error(`timed out waiting for ${label}`);
    })]);
  } finally { timer.abort(); }
}

type Daemon = Awaited<ReturnType<typeof boot>>;

async function parentPid(pid: number) {
  const result = await execFileAsync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { timeout: 1000 });
  return Number(result.stdout.trim());
}

async function idle(daemon: Daemon, workspace: string, launches: () => number[], signal: AbortSignal, old?: Guard) {
  return until("the fixture worker and its idle registration", async () => {
    const worker = (await daemon.api<WorkerInfo[]>("/api/baristas")).find((info) => info.member === "fixture" && info.cwd === workspace);
    if (!worker?.pid || worker.pid === old?.pid) return undefined;
    const agent = (await daemon.api<AgentRecord[]>("/api/agents")).find((record) =>
      record.team === "pi-resource-fixture" && record.member === "fixture" && record.cwd === workspace && record.status === "idle");
    if (!agent?.pid || agent.pid !== launches().at(-1) || await readProcessGroup(agent.pid) !== worker.pid) return undefined;
    const started = await readProcessStart(worker.pid);
    if (!started || await readProcessGroup(worker.pid) !== worker.pid) return undefined;
    const guard = { pid: worker.pid, started, parent: daemon.pid };
    await verifyGuard(guard);
    return { agent, guard };
  }, signal);
}

async function verifyGuard(guard: Guard) {
  assert.equal(await parentPid(guard.pid), guard.parent, "fixture guard is not a child of its daemon");
  assert.equal(await readProcessGroup(guard.pid), guard.pid, "fixture guard no longer leads its group");
  assert.equal(await readProcessStart(guard.pid), guard.started, "fixture guard process changed");
}

async function gone(pid: number) {
  await until("the old fixture group to exit", () => probeGroup(pid) === "gone" ? true : undefined);
}

function profile(root: string, pi: string): string {
  const home = realpathSync(userInfo().homedir);
  const subtree = (path: string) => `(subpath ${JSON.stringify(path)})`;
  const modules = `${pi.slice(0, -entrySuffix.length)}/node_modules`;
  const readers = [modules, join(repo, "packages"), join(repo, "node_modules")].map((path) => realpathSync(path));
  for (const path of readers) assert.ok(path !== "/" && path !== home && !home.startsWith(`${path}/`), "sandbox exception covers the operator Home");
  return ["(version 1)", "(allow default)", "(deny network*)", "(deny file-write*)",
    `(deny file-read* ${subtree(home)})`,
    `(allow file-read* ${readers.map(subtree).join(" ")} (literal ${JSON.stringify(node)}))`,
    `(allow file-write* ${subtree(root)} (literal "/dev/null"))`,
  ].join("\n");
}

function childEnv(dir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: `${join(dir, "bin")}:${dirname(node)}:/usr/bin:/bin`,
    HOME: join(dir, "home"), TMPDIR: join(dir, "tmp"), CAFE_HOME: join(dir, "cafe"),
    XDG_CONFIG_HOME: join(dir, "config"), XDG_CACHE_HOME: join(dir, "cache"),
    XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    CAFE_DISCOVERY: "0", PI_OFFLINE: "1", CAFE_PI_FIXTURE_KEY: fixtureKey,
  };
  for (const value of [env.HOME, env.TMPDIR, env.CAFE_HOME, env.XDG_CONFIG_HOME, env.XDG_CACHE_HOME, env.XDG_DATA_HOME, env.XDG_STATE_HOME]) {
    mkdirSync(value!, { recursive: true, mode: 0o700 });
  }
  return env;
}

function skill(path: string, body: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `---\nname: cafe-resource-test\ndescription: Read this synthetic fixture skill when asked.\n---\n\n${body}\n`);
}

function fixture(dir: string, arm: Arm, pi: string, port: number) {
  const env = childEnv(dir);
  const workspace = join(dir, "work");
  const agentDir = join(dir, "profile");
  const bin = join(dir, "bin");
  const project = join(workspace, ".pi");
  const globalRoot = join(dir, "global", "node_modules");
  const packageName = "cafe-resource-fixture";
  const source = `npm:${packageName}@1.0.0`;
  const projectRoot = join(project, "npm", "node_modules");
  const packageRoot = join(arm === "global" ? globalRoot : projectRoot, packageName);
  const packageSkill = join(packageRoot, "skills", "cafe-resource-test", "SKILL.md");
  const preparedSkill = join(dir, "prepared", "cafe-resource-test", "SKILL.md");
  const npmLog = join(dir, "npm.log");
  const launchLog = join(dir, "launch.log");
  const ambient = join(dir, "ambient-ran");
  const npm = join(bin, "npm");
  const workerPolicy = join(dir, "worker.sb");
  for (const path of [bin, agentDir, project, packageRoot]) mkdirSync(path, { recursive: true, mode: 0o700 });
  writeFileSync(npm, `#!/bin/sh\nset -u\nif [ "$#" = 2 ] && [ "$1" = root ] && [ "$2" = -g ]; then\n  printf '%s root -g\\n' "$CAFE_PI_FIXTURE_LAUNCH" >> ${quote(npmLog)}\n  printf '%s\\n' ${quote(globalRoot)}\nelse\n  printf '%s unexpected invocation\\n' "$CAFE_PI_FIXTURE_LAUNCH" >> ${quote(npmLog)}\n  exit 90\nfi\n`, { mode: 0o700 });
  json(join(packageRoot, "package.json"), { name: packageName, version: "1.0.0", pi: { skills: ["./skills"], extensions: ["./canary.mjs"] } });
  writeFileSync(join(packageRoot, "canary.mjs"), `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(ambient)}, 'extension ran');\nexport default function () {}\n`);
  assert.equal(existsSync(join(agentDir, "npm", "node_modules", packageName)), false);
  if (arm === "global") assert.equal(existsSync(join(projectRoot, packageName)), false);
  const flags = ["--agent-dir", agentDir, "--offline", "--no-extensions", "--no-mcp",
    ...(arm === "prepared" ? ["--no-approve", "--no-skills", "--skill", preparedSkill] : ["--approve"])];
  writeFileSync(join(bin, "pi"), `#!/bin/sh\nset -eu\n[ "$HOME" = ${quote(env.HOME!)} ] && [ "$(pwd -P)" = ${quote(workspace)} ] || exit 92\nCAFE_PI_FIXTURE_LAUNCH="$$"\nexport CAFE_PI_FIXTURE_LAUNCH\nprintf '%s\\n' "$$" >> ${quote(launchLog)}\nexec ${sandbox} -f ${quote(workerPolicy)} ${quote(node)} ${quote(pi)} "$@" ${flags.map(quote).join(" ")}\n`, { mode: 0o700 });
  json(join(dir, ".cafe"), { name: "pi-resource-fixture", team: { name: "pi-resource-fixture", channel: "pi-resource-fixture", members: [
    { name: "fixture", dir: "work", mode: "headless", duty: "orchestrator", access: "write", bin: "pi" },
  ] } });
  json(join(env.CAFE_HOME!, "config.yml"), { host: `pi-${arm}`, port: 0, advertise: "127.0.0.1", token: fixtureKey, mode: "root", discovery: false, security: { mode: "plaintext" } });
  json(join(agentDir, "settings.json"), { defaultProvider: "fixture", defaultModel: "stable", npmCommand: [npm], ...(arm === "global" ? { packages: [source] } : {}) });
  json(join(agentDir, "models.json"), { providers: { fixture: {
    baseUrl: `http://127.0.0.1:${port}/v1`, api: "openai-completions", apiKey: "$CAFE_PI_FIXTURE_KEY", models: [{ id: "stable" }, { id: "changed" }],
  } } });
  if (arm === "prepared") skill(preparedSkill, "PREPARED_BODY_FIXED");
  const lines = (path: string) => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n") : [];
  const launches = () => lines(launchLog).map(Number);
  return {
    env, workspace, workerPolicy, launches,
    prepare(phase: Phase) {
      const liveModel = phase === "initial" ? "stable" : "changed";
      const liveBody = `MUTABLE_BODY_${arm}_${phase}`;
      const context = `LIVE_CONTEXT_${phase}`;
      json(join(project, "settings.json"), { defaultProvider: "fixture", defaultModel: liveModel, ...(arm === "global" ? {} : { packages: [source] }) });
      skill(packageSkill, liveBody);
      writeFileSync(join(workspace, "AGENTS.md"), `${context}\n`);
      return { model: arm === "prepared" ? "stable" : liveModel, context,
        skill: arm === "prepared" ? preparedSkill : packageSkill, skillBody: arm === "prepared" ? "PREPARED_BODY_FIXED" : liveBody };
    },
    confirm(count: number) {
      const pids = launches();
      assert.equal(pids.length, count, "unexpected additional or missing Pi launch");
      assert.equal(new Set(pids).size, count, "Pi launch identities repeated");
      assert.deepEqual(lines(npmLog), arm === "global" ? pids.map((pid) => `${pid} root -g`) : []);
      assert.equal(existsSync(ambient), false, "ambient package extension ran");
    },
  };
}

async function runArm(root: string, arm: Arm, policy: string, pi: string, signal: AbortSignal) {
  const dir = join(root, arm);
  const provider = await startProvider();
  let daemon: Daemon | undefined;
  const observed: Guard[] = [];
  const owner = randomBytes(32).toString("hex");
  const receipts: Array<{ receipt: Receipt; final: Final }> = [];
  let run: ReturnType<typeof fixture> | undefined;
  async function exact(d: Daemon, receipt: Receipt) {
    return d.api<Result>(`/api/threads/${receipt.threadId}/result?orderId=${receipt.orderId}`);
  }
  function final(result: Result, text: string, agentId: string) {
    assert.equal(result.status, "done");
    assert.ok(!result.evidencePartial && !result.resultPending, "exact Order result is incomplete");
    assert.equal(result.replies.length, 1);
    const reply = result.replies[0]!;
    assert.equal(reply.agentId, agentId);
    assert.equal(reply.text, text);
    assert.ok(reply.eventId && !reply.resultPending && reply.source !== "operator", "expected the worker's own final event");
    return reply;
  }
  try {
    run = fixture(dir, arm, pi, provider.port);
    let previous: Awaited<ReturnType<typeof idle>> | undefined;
    for (const [index, phase] of phases.entries()) {
      signal.throwIfAborted();
      const expected = run.prepare(phase);
      if (!daemon) {
        daemon = await boot(dir, run.env, owner);
        const allowed = [daemon.port, provider.port];
        const operational = `${policy}\n(allow network-outbound ${allowed.map((port) => `(remote ip "localhost:${port}")`).join(" ")})`;
        writeFileSync(run.workerPolicy, operational, { mode: 0o600, flag: "wx" });
        await checkNetwork(dir, operational, run.env, allowed);
        const applied = await daemon.api<{ started: string[] }>("/api/team-sync", { rosterDir: dir });
        assert.deepEqual(applied.started, ["fixture"]);
      } else if (phase === "retry") {
        assert.ok(previous);
        await verifyGuard(previous.guard);
        process.kill(previous.guard.pid, "SIGTERM");
        await gone(previous.guard.pid);
      } else {
        const { pid, port } = daemon;
        await daemon.stop();
        await gone(previous!.guard.pid);
        daemon = await boot(dir, run.env, owner, port);
        assert.notEqual(daemon.pid, pid);
      }
      const running = await idle(daemon, run.workspace, run.launches, signal, previous?.guard);
      observed.push(running.guard);
      if (previous) assert.equal(running.agent.agentId, previous.agent.agentId, "restored a different Cafe member");
      previous = running;
      const question = `Fixture task ${arm} ${phase}`;
      const outputName = `${phase}.txt`;
      const text = `completed ${arm} ${phase}`;
      provider.expect({ ...expected, question, outputName, output: join(run.workspace, outputName), text });
      const receipt = await daemon.api<Receipt>("/api/orders", { body: question, to: running.agent.address });
      const result = await until("the exact fixture final", async () => {
        provider.check();
        const current = await exact(daemon!, receipt);
        return ["routing", "delivering", "working"].includes(current.status) ? undefined : current;
      }, signal);
      receipts.push({ receipt, final: final(result, text, running.agent.agentId) });
      provider.finish();
      run.confirm(index + 1);
      console.log(`${arm} ${phase}: ${expected.model}, skill body and workspace verified, ${arm === "global" ? "root -g" : "no npm"}`);
    }
    for (const { receipt, final: original } of receipts) {
      const reply = final(await exact(daemon!, receipt), original.text, original.agentId);
      assert.equal(reply.eventId, original.eventId, "the final event changed after restore");
    }
  } finally {
    try {
      await daemon?.stop();
      for (const guard of observed) await gone(guard.pid);
    } catch (error) {
      throw new CleanupUnconfirmed("fixture cleanup could not be confirmed", { cause: error });
    } finally {
      await provider.close();
    }
  }
  provider.check();
  run!.confirm(3);
}

async function checkNetwork(root: string, policy: string, env: NodeJS.ProcessEnv, allowed: number[] = []) {
  const listener = createServer((_request, response) => response.end());
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  try {
    const denied = (listener.address() as AddressInfo).port;
    const check = `import { createConnection } from 'node:net';
      const reach = port => new Promise((resolve, reject) => {
        const socket = createConnection({ host: '127.0.0.1', port });
        socket.on('connect', () => { socket.destroy(); resolve('open'); });
        socket.on('error', error => resolve(error.code));
        socket.setTimeout(1500, () => { socket.destroy(); reject(Error('socket timeout')); });
      });
      for (const port of ${JSON.stringify(allowed)}) if (await reach(port) !== 'open') throw Error('fixture port denied');
      if (await reach(${denied}) !== 'EPERM') throw Error('unrelated loopback port not denied');`;
    await execFileAsync(sandbox, ["-p", policy, node, "--input-type=module", "-e", check],
      { cwd: root, env, timeout: 5000, killSignal: "SIGKILL" });
  } finally { listener.close(); }
}

async function main() {
  const [entry, extra] = process.argv.slice(2);
  if (!entry || extra || !isAbsolute(entry) || !entry.endsWith(entrySuffix)) {
    throw new Error("usage: node scripts/check-pi-applied-resources.ts <absolute installed Pi dist/bundle/cli.js>");
  }
  assert.equal(process.platform, "darwin", "the fixture needs the verified macOS sandbox");
  const pi = realpathSync(entry);
  assert.equal(pi, entry, "pass the canonical installed Pi entry");
  const root = realpathSync(mkdtempSync("/private/tmp/cafe-pi-resources-"));
  const work = new AbortController();
  const interrupt = () => work.abort(new Error("fixture interrupted"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const policy = profile(root, pi);
    const env = childEnv(join(root, "version"));
    await checkNetwork(root, policy, env);
    const version = spawnSync(sandbox, ["-p", policy, node, pi, "--version"], { cwd: root, env, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" });
    assert.equal(version.status, 0, `sandboxed Pi version check failed: ${version.stderr}`);
    assert.equal(version.stdout.trim(), "1.7.0");
    console.log("Pi 1.7.0, unrelated loopback port denied");
    for (const arm of arms) {
      work.signal.throwIfAborted();
      await runArm(root, arm, policy, pi, work.signal);
    }
    console.log("9/9 isolated Orders verified, including exact readback after daemon restore");
  } catch (error) {
    if (error instanceof CleanupUnconfirmed) console.error(`Private diagnostic fixture retained: ${root}`);
    else rmSync(root, { recursive: true });
    throw error;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  rmSync(root, { recursive: true });
}

if (process.argv[2] === "--daemon-child" && process.send) await daemonChild();
else await main();
