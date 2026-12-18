// Shared pieces of the real-Pi task stop checks: a scripted OpenAI-compatible model on loopback (no
// paid model) and headless Pi members that load this checkout's Cafe extension.
//
// The model plays two members: `front` delegates to `dev` once; `dev` runs one long bash command.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
export const PI = process.env.PI_BIN ?? "pi";

function sse(res: ServerResponse, delta: Record<string, unknown>, finish: "stop" | "tool_calls") {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (d: Record<string, unknown>, f: string | null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "script", choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`;
  res.write(chunk({ role: "assistant", ...delta }, null));
  res.write(chunk({}, finish));
  res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 0, model: "script", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
  res.end("data: [DONE]\n\n");
}
const toolCall = (name: string, args: unknown) => ({ tool_calls: [{ index: 0, id: `call_${name}_${Date.now()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });

export type LoopModel = {
  server: Server;
  port: number;
  /** Model calls per member; `frontAfterStop` counts front's calls after `stopped` was set. */
  calls: { front: number; frontAfterStop: number; dev: number };
  stopped: boolean;
  /** The bash command dev runs (unique per run, so `pgrep` finds only this one). */
  sleep: string;
  sleeping(): boolean;
  close(): void;
};

export async function startLoopModel(): Promise<LoopModel> {
  const sleep = `sleep ${100 + Math.floor(Math.random() * 800)}`;
  const model: LoopModel = {
    server: undefined as unknown as Server, port: 0, calls: { front: 0, frontAfterStop: 0, dev: 0 }, stopped: false, sleep,
    sleeping: () => spawnSync("pgrep", ["-f", sleep]).status === 0,
    close: () => { model.server.close(); if (model.sleeping()) spawnSync("pkill", ["-f", sleep]); },
  };
  model.server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let body = "";
    for await (const c of req) body += c;
    const request = JSON.parse(body || "{}") as { messages?: Array<{ role: string; content?: unknown }> };
    const text = JSON.stringify(request.messages ?? []);
    const who = /connected to the cafe agent network as front#/.test(text) ? "front" : /connected to the cafe agent network as dev#/.test(text) ? "dev" : "other";
    const last = request.messages?.at(-1);
    if (who === "front") {
      model.calls.front++;
      if (model.stopped) model.calls.frontAfterStop++;
      if (last?.role === "tool") return sse(res, { content: "delegated to dev" }, "stop");
      if (model.calls.front === 1) return sse(res, toolCall("cafe_ask", { body: "implement the parser", to: "dev", delegate: true }), "tool_calls");
      return sse(res, { content: "noted" }, "stop");
    }
    if (who === "dev") {
      model.calls.dev++;
      if (last?.role === "tool") return sse(res, { content: "done" }, "stop");
      return sse(res, toolCall("bash", { command: sleep }), "tool_calls");
    }
    return sse(res, { content: "ok" }, "stop");
  });
  await new Promise<void>((r) => model.server.listen(0, "127.0.0.1", r));
  model.port = (model.server.address() as { port: number }).port;
  return model;
}

/** A Pi agent directory whose only model is the loopback script. */
export function piAgentDir(root: string, modelPort: number): string {
  const agentDir = join(root, "pi-agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { loop: { baseUrl: `http://127.0.0.1:${modelPort}/v1`, api: "openai-completions", apiKey: "loop", models: [{ id: "script" }] } } }));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "loop", defaultModel: "script" }));
  return agentDir;
}

/** Start a headless Pi member `name` in its own directory, connected to the daemon at `addr`. */
export function startPiMember(root: string, name: string, agentDir: string, addr: string, home: string): ChildProcess {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".cafe"), `name: ${name}\ndescription: ${name} member\n`);
  const child = spawn(PI, ["--mode", "rpc", "--no-session", "--no-mcp", "--no-extensions", "-e", join(repo, "packages/pi-extension/src/cafe.ts")], {
    cwd: dir, stdio: ["pipe", "ignore", "pipe"],
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, CAFE_DAEMON: addr, CAFE_HOME: home, CAFE_HEADLESS: "1" },
  });
  child.stderr!.on("data", (d) => { if (process.env.E2E_VERBOSE) process.stderr.write(`[${name}] ${d}`); });
  return child;
}
