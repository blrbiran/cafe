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
    if (argv[2] === "get") return { status: 0, stdout: "cafe:\n  Command: /old/node\n  Args: /repo/packages/cli/bin/cafe.js mcp\n" };
    return exists ? { status: 1, stderr: "MCP server cafe already exists in user config" } : (exists = true, { status: 0, stdout: "added" });
  };
  const cmd = ["claude", "mcp", "add", "--scope", "user", "cafe", "--", "node", "cafe.js", "mcp"];
  expect(runMcpInstall("claude", cmd, fake)).toBe("replaced");
  expect(calls).toEqual(["mcp add", "mcp get", "mcp remove", "mcp add"]);
  expect(runMcpInstall("claude", cmd, () => ({ status: 1, stderr: "permission denied" }))).toBe("failed: permission denied");
  // Someone else's server named cafe is never removed.
  const foreign = (argv: string[]) => argv[2] === "get"
    ? { status: 0, stdout: "cafe:\n  Command: npx\n  Args: some-other-server\n" }
    : argv[2] === "remove" ? (() => { throw new Error("must not remove"); })() : { status: 1, stderr: "MCP server cafe already exists in user config" };
  expect(runMcpInstall("claude", cmd, foreign)).toMatch(/that cafe did not write already exists/);
  // A failed re-add after removal prints how to restore the old entry.
  const flaky = (argv: string[]) => argv[2] === "get"
    ? { status: 0, stdout: "cafe:\n  Command: /old/node\n  Args: /repo/cafe.js mcp\n" }
    : argv[2] === "remove" ? { status: 0 } : { status: 1, stderr: argv.length && flakyCalls++ ? "boom" : "MCP server cafe already exists in user config" };
  let flakyCalls = 0;
  expect(runMcpInstall("claude", cmd, flaky)).toMatch(/restore it with: claude mcp add --scope user cafe -- \/old\/node \/repo\/cafe\.js mcp/);
  expect(runMcpInstall("codex", ["codex", "mcp", "add"], () => ({ status: 0 }))).toBe("added");
  expect(runMcpInstall("claude", cmd, () => ({ status: null, error: new Error("ENOENT") }))).toBe("skipped: claude not found");
});
