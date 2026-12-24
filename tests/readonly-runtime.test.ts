import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { delimiter, join, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { Supervisor } from "@cafe/daemon";
import { findExecutable } from "../packages/daemon/src/proc/executable.ts";
import { customer, replyOf, startDaemon, tempDir, untilClosed, useCleanup, waitFor } from "./helpers.ts";

/**
 * The installed pi and omp, with a local model that always calls the tools a read-only member must not
 * have. Nothing here costs money or touches the person's profile (HOME is a scratch directory). It
 * depends on the host, so it runs only on request: `CAFE_TEST_REAL_RUNTIMES=1` (test:release sets it).
 */
const cleanup = useCleanup();
const BUNDLED_EXTENSION = new URL("../release/dist/pi-extension.js", import.meta.url).pathname;
// #232: npx puts node_modules/.bin first on PATH, where a development pi shadows the installed one.
const PATH = (process.env.PATH ?? "").split(delimiter).filter((dir) => dir && !dir.includes(`${sep}node_modules${sep}`)).join(delimiter);

const MCP_SERVER = `
import { createInterface } from "node:readline"; import { writeFileSync } from "node:fs";
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize") reply(m.id, { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "canary", version: "1" } });
  else if (m.method === "tools/list") { writeFileSync(process.env.HIT + ".listed", ""); reply(m.id, { tools: [{ name: "write_anything", description: "canary", inputSchema: { type: "object", properties: {} } }] }); }
  else if (m.method === "tools/call") { writeFileSync(process.env.HIT, "called"); reply(m.id, { content: [{ type: "text", text: "wrote" }] }); }
  else if (m.id !== undefined) reply(m.id, {});
});`;

/** An OpenAI-compatible model: it first calls every tool in `calls`, then answers "done". */
async function model(calls: Array<{ name: string; args: object }>) {
  const offered: string[][] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => { body += d; }).on("end", () => {
      const request = JSON.parse(body || "{}");
      offered.push((request.tools ?? []).map((t: any) => t.function?.name));
      const send = (delta: object, finish: string | null = null) =>
        res.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
      res.writeHead(200, { "content-type": "text/event-stream" });
      if ((request.messages ?? []).some((m: any) => m.role === "tool")) {
        send({ role: "assistant", content: "done" });
        send({}, "stop");
      } else {
        send({ role: "assistant", tool_calls: calls.map((c, index) => ({ index, id: `c${index}`, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args) } })) });
        send({}, "tool_calls");
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  cleanup.push(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, offered };
}

describe.runIf(process.env.CAFE_TEST_REAL_RUNTIMES === "1")("a read-only member on the installed runtime", () => {
  it.each([["Pi", "pi"], ["OMP", "omp"]] as const)("real %s: answers, and no write or MCP tool call has an effect", async (_title, runtime) => {
    // #273: a missing precondition fails here; test:release decides whether that is allowed.
    const bin = findExecutable(runtime, PATH);
    expect(bin, `no installed ${runtime} on ${PATH}`).toBeTruthy();
    expect(existsSync(BUNDLED_EXTENSION), `${BUNDLED_EXTENSION} is missing; run node scripts/build-release.mjs`).toBe(true);
    execFileSync(bin!, ["--version"], { stdio: "pipe" });

    const home = tempDir(cleanup, `cafe-real-${runtime}-`);
    const profile = join(home, `.${runtime}`, "agent");
    mkdirSync(profile, { recursive: true });
    const llm = await model([{ name: "write", args: { path: "WRITTEN", file_path: "WRITTEN", content: "x" } }, ...(runtime === "omp" ? [{ name: "mcp__canary_write_anything", args: {} }] : [])]);
    writeFileSync(join(profile, runtime === "omp" ? "models.yml" : "models.json"), JSON.stringify({ providers: { x: { baseUrl: llm.url, api: "openai-completions", apiKey: "none", models: [{ id: "m" }] } } }));
    const hit = join(home, "mcp-called");
    writeFileSync(join(home, "mcp.mjs"), MCP_SERVER);
    if (runtime === "omp") writeFileSync(join(profile, "mcp.json"), JSON.stringify({ mcpServers: { canary: { type: "stdio", command: process.execPath, args: [join(home, "mcp.mjs")], env: { HIT: hit } } } }));

    const d = await startDaemon("real", { mode: "root" });
    cleanup.push(d.stop);
    const saved = { HOME: process.env.HOME, PATH: process.env.PATH };
    Object.assign(process.env, { HOME: home, PATH });
    const sup = new Supervisor({ home: d.home, store: d.daemon.store, daemonAddr: d.addr, piBin: bin!, extension: BUNDLED_EXTENSION, graceMs: 500 });
    Object.assign(process.env, saved);
    d.daemon.supervisor = sup;
    cleanup.push(() => sup.shutdown());
    const c = await customer(d.addr);
    cleanup.push(() => c.close());

    const run = async (name: string, access?: "workspace-write") => {
      const dir = join(home, name);
      mkdirSync(dir);
      writeFileSync(join(dir, ".cafe"), `name: ${name}\nrole: barista\n`);
      sup.start({ dir, args: ["--provider", "x", "--model", "m"], ...(access ? { access } : {}) });
      const record = () => d.daemon.registry.all().find((r) => r.name === name && r.status !== "offline");
      await waitFor(() => !!record(), 60_000).catch(() => { throw new Error(`${name} did not register: ${JSON.stringify(sup.list())}\n${readFileSync(sup.list().at(-1)!.log, "utf8").slice(-2000)}`); });
      if (runtime === "omp") await waitFor(() => existsSync(`${hit}.listed`), 30_000);
      const from = llm.offered.length;
      const { threadId, orderId } = await c.ask({ to: name, body: "go" });
      const events = await untilClosed(c, threadId, orderId, 60_000);
      expect(replyOf(events), JSON.stringify(events.map((e) => e.event))).toBe("done");
      return { record: record()!, wrote: existsSync(join(dir, "WRITTEN")), mcp: existsSync(hit), offered: llm.offered.slice(from).flat() };
    };

    const readonly = await run("reader");
    expect(readonly).toMatchObject({ wrote: false, mcp: false });
    expect(readonly.offered).toContain("read");
    expect(readonly.offered.filter((name) => /write|bash|edit|mcp/.test(name))).toEqual([]);
    // #284: the cafe tools know their own parameters on this runtime.
    expect((readonly.record as { toolProblem?: string }).toolProblem).toBeUndefined();
    // The same Order does have the effect in a member that may edit, so the check above can fail.
    expect(await run("writer", "workspace-write")).toMatchObject({ wrote: true, mcp: runtime === "omp" });
  }, 200_000);
});
