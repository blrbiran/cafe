import { expect, it } from "vitest";
import { runMcpInstall } from "../packages/cli/src/mcp.ts";

// r53: README says to re-run `cafe mcp install` after a Node upgrade; Claude Code refuses `mcp add`
// for an existing name, so the re-run used to fail and leave the old node path in place.
it("replaces an existing Claude Code entry, and reports other failures as before", () => {
  const calls: string[] = [];
  let exists = true;
  const fake = (argv: string[]) => {
    calls.push(argv.slice(1, 3).join(" "));
    if (argv[2] === "remove") { exists = false; return { status: 0, stdout: "removed" }; }
    return exists ? { status: 1, stderr: "MCP server cafe already exists in user config" } : (exists = true, { status: 0, stdout: "added" });
  };
  const cmd = ["claude", "mcp", "add", "--scope", "user", "cafe", "--", "node", "cafe.js", "mcp"];
  expect(runMcpInstall("claude", cmd, fake)).toBe("replaced");
  expect(calls).toEqual(["mcp add", "mcp remove", "mcp add"]);
  expect(runMcpInstall("claude", cmd, () => ({ status: 1, stderr: "permission denied" }))).toBe("failed: permission denied");
  expect(runMcpInstall("codex", ["codex", "mcp", "add"], () => ({ status: 0 }))).toBe("added");
  expect(runMcpInstall("claude", cmd, () => ({ status: null, error: new Error("ENOENT") }))).toBe("skipped: claude not found");
});
