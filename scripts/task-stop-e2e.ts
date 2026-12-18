// #410 end-to-end check with the installed Pi and a local scripted model (no paid model).
//
//   node scripts/task-stop-e2e.ts            # uses `pi` on PATH
//   PI_BIN=/path/to/pi node scripts/task-stop-e2e.ts
//
// A person asks the front door; its model delegates to dev; dev's model runs a long bash command.
// The person stops the task. Passes when dev's run is aborted (its command process is gone), the
// task reads Stopped, and the front door's model is never asked again. Everything lives in a
// throwaway directory: Cafe home, Pi agent directory, member directories.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runDaemon } from "../packages/daemon/src/index.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const pi = process.env.PI_BIN ?? "pi";
const SLEEP = `sleep ${100 + Math.floor(Math.random() * 800)}`;
const OWNER = "e".repeat(64);
const root = mkdtempSync(join(tmpdir(), "cafe-stop-e2e-"));
const log = (m: string) => console.log(`[e2e] ${m}`);
const children: ChildProcess[] = [];
let failures = 0;
const check = (ok: boolean, what: string) => { log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) failures++; };

// --- A scripted OpenAI-compatible model ------------------------------------------------------
const calls = { front: 0, frontAfterStop: 0, dev: 0 };
let stopped = false;
function sse(res: ServerResponse, delta: Record<string, unknown>, finish: "stop" | "tool_calls") {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (d: Record<string, unknown>, f: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`;
  res.write(chunk({ role: "assistant", ...delta }, null));
  res.write(chunk({}, finish));
  res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "script", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
  res.end("data: [DONE]\n\n");
}
const toolCall = (name: string, args: unknown) => ({ tool_calls: [{ index: 0, id: `call_${name}_${Date.now()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
const model = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  let body = "";
  for await (const c of req) body += c;
  const request = JSON.parse(body || "{}") as { messages?: Array<{ role: string; content?: unknown }> };
  const text = JSON.stringify(request.messages ?? []);
  const who = /connected to the cafe agent network as front#/.test(text) ? "front" : /connected to the cafe agent network as dev#/.test(text) ? "dev" : "other";
  const last = request.messages?.at(-1);
  if (who === "front") {
    calls.front++;
    if (stopped) calls.frontAfterStop++;
    if (last?.role === "tool") return sse(res, { content: "delegated to dev" }, "stop");
    if (calls.front === 1) return sse(res, toolCall("cafe_ask", { body: "implement the parser", to: "dev", delegate: true }), "tool_calls");
    return sse(res, { content: "noted" }, "stop");
  }
  if (who === "dev") {
    calls.dev++;
    if (last?.role === "tool") return sse(res, { content: "done" }, "stop");
    return sse(res, toolCall("bash", { command: SLEEP }), "tool_calls");
  }
  return sse(res, { content: "ok" }, "stop");
});

async function waitFor(fn: () => boolean | Promise<boolean>, ms: number, what: string): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 200)); }
  log(`timed out: ${what}`);
  return false;
}
const sleeping = () => spawnSync("pgrep", ["-f", SLEEP]).status === 0;

try {
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  const modelPort = (model.address() as { port: number }).port;
  const agentDir = join(root, "pi-agent");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { loop: { baseUrl: `http://127.0.0.1:${modelPort}/v1`, api: "openai-completions", apiKey: "loop", models: [{ id: "script" }] } } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "loop", defaultModel: "script" }));

  const home = join(root, "cafe");
  mkdirSync(home);
  writeFileSync(join(home, "config.yml"), "host: e2e\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
  const daemon = await runDaemon({ home, bind: "127.0.0.1", port: 0, noSupervisor: true, log: () => {} });
  const addr = `127.0.0.1:${daemon.server.port}`;
  log(`daemon ${addr}, model :${modelPort}, ${spawnSync(pi, ["--version"], { encoding: "utf8" }).stdout.trim()}`);

  for (const name of ["front", "dev"]) {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, ".cafe"), `name: ${name}\ndescription: ${name} member\n`);
    const child = spawn(pi, ["--mode", "rpc", "--no-session", "--no-mcp", "--no-extensions", "-e", join(repo, "packages/pi-extension/src/cafe.ts")], {
      cwd: dir, stdio: ["pipe", "ignore", "pipe"],
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, CAFE_DAEMON: addr, CAFE_HOME: home, CAFE_HEADLESS: "1" },
    });
    child.stderr!.on("data", (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(`[${name}] ${d}`); });
    children.push(child);
  }
  const registered = await waitFor(() => ["front", "dev"].every((n) => daemon.daemon.registry.all().some((r) => r.name === n && r.toolFeatures?.includes("order-start"))), 30_000, "both members registered");
  check(registered, "front and dev registered as managed sessions");

  const res = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ body: "build the parser", to: "front" }) });
  const task = await res.json() as { threadId: string; orderId: string };
  check(res.status === 200, "the person's request was accepted");
  check(await waitFor(sleeping, 30_000, "dev started its command"), "front delegated and dev's command is running");
  const child = daemon.daemon.store.threads.listByParent(task.threadId, 10)[0];
  check(!!child && JSON.stringify(daemon.daemon.metaOf(child.threadId)?.task) === JSON.stringify({ threadId: task.threadId, orderId: task.orderId, host: daemon.daemon.host }), "dev's Order carries the task");

  stopped = true;
  const stop = await fetch(`http://${addr}/api/threads/${task.threadId}/orders/${task.orderId}/stop`, { method: "POST", headers: { "x-cafe-order-owner": OWNER } });
  log(`stop answered ${stop.status} ${JSON.stringify(await stop.json())}`);
  check(await waitFor(() => !sleeping(), 15_000, "dev's command ended"), "dev's running command was interrupted");
  check(await waitFor(() => daemon.daemon.taskStopOf(task.threadId, task.orderId)?.state === "stopped", 15_000, "task reads stopped"), `task reads Stopped (${JSON.stringify(daemon.daemon.taskStopOf(task.threadId, task.orderId))})`);
  await new Promise((r) => setTimeout(r, 3_000));
  check(calls.frontAfterStop === 0, `the front door was not woken after the stop (model calls after stop: ${calls.frontAfterStop})`);
  const again = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ body: "follow-up", to: "dev", parentOrderId: task.orderId, parentThreadId: task.threadId }) });
  check(again.status !== 200, `new linked work in the stopped task is refused (${again.status})`);
  for (const c of children) c.kill("SIGTERM");
  await daemon.stop();
} finally {
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  if (sleeping()) spawnSync("pkill", ["-f", SLEEP]);
  model.close();
  rmSync(root, { recursive: true, force: true });
}
log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exitCode = failures ? 1 : 0;
