import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { RETIRED_MESSAGE } from "../packages/cli/src/mcp-retired.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");

/** Round 160: a client that still registers `cafe mcp` (even with the old --as/--operator flags) learns why and what to run. */
describe("retired cafe mcp", () => {
  it("answers initialize, tools/list and tools/call with the way to the cafe skill", () => {
    const input = [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", clientInfo: { name: "codex" } } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "cafe_ask", arguments: { question: "hi" } } },
      { jsonrpc: "2.0", id: 4, method: "resources/list" },
    ].map((m) => JSON.stringify(m)).join("\n");
    const r = spawnSync(process.execPath, [BIN, "mcp", "--as", "claude-code", "--operator"], { input: `${input}\n`, encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    const [init, list, call, other] = r.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(init.result.protocolVersion).toBe("2025-03-26");
    expect(init.result.instructions).toBe(RETIRED_MESSAGE);
    expect(list.result.tools).toEqual([expect.objectContaining({ name: "cafe_removed", description: RETIRED_MESSAGE })]);
    expect(call.result).toEqual({ content: [{ type: "text", text: RETIRED_MESSAGE }], isError: true });
    expect(other.error.code).toBe(-32601);
    expect(RETIRED_MESSAGE).toContain("cafe skill install");
  });
});
