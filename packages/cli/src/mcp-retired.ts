/**
 * Round 160 (spec 2026-12-19 one Customer entry §3.5): `cafe mcp` is retired. Agents use the `cafe`
 * CLI through the cafe skill. A client that still has `cafe mcp` registered gets this stub for one
 * release instead of a server that fails to start (shown only as "failed" in the client's MCP list,
 * so nobody would learn why cafe's tools vanished). Its one tool carries the reason and the fix, so
 * every client shows it. Delete this file, and the `cafe mcp` command, in the next release.
 */
import { createInterface } from "node:readline";

export const RETIRED_MESSAGE =
  "cafe no longer runs as an MCP server. Use the `cafe` CLI in a shell instead (the cafe skill explains it: " +
  "`cafe agents`, then `cafe ask \"…\"`). Ask the user to run `cafe skill install` once: it installs the skill, " +
  "lets Codex run cafe's Customer commands outside its sandbox, and removes this MCP registration.";

const TOOL = {
  name: "cafe_removed",
  description: RETIRED_MESSAGE,
  inputSchema: { type: "object", properties: {} },
};

export function runRetiredMcp(version: string, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  const send = (msg: unknown) => output.write(`${JSON.stringify(msg)}\n`);
  return new Promise((resolve) => {
    const rl = createInterface({ input });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: { id?: unknown; method?: string; params?: { protocolVersion?: unknown } };
      try {
        msg = JSON.parse(line);
      } catch {
        return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      }
      const reply = (result: unknown) => send({ jsonrpc: "2.0", id: msg.id, result });
      switch (msg.method) {
        case "initialize":
          return reply({
            protocolVersion: typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "cafe", version },
            instructions: RETIRED_MESSAGE,
          });
        case "ping":
          return reply({});
        case "tools/list":
          return reply({ tools: [TOOL] });
        case "tools/call":
          return reply({ content: [{ type: "text", text: RETIRED_MESSAGE }], isError: true });
        default:
          if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
      }
    });
    rl.on("close", () => resolve());
  });
}
