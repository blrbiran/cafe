/** The runtimes the cafe extension runs in: only there can a read-only worker be held to its tools. */
export type ReadonlyAgent = "pi" | "omp";

/**
 * The only list of what a read-only pi/omp worker may call. It becomes `--tools`, and the cafe
 * extension in the worker blocks every other name (`CAFE_READONLY_TOOLS`): omp connects the person's
 * MCP servers whatever the flags say.
 */
export const READONLY_TOOLS: Record<ReadonlyAgent, string> = {
  pi: "read,grep,find,ls,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result",
  // #230: omp registers `report_issue` by default. It files a bug report and does not touch the workspace.
  omp: "read,grep,glob,report_issue,cafe_ask,cafe_agents,cafe_reply,cafe_decline,cafe_result",
};

/**
 * #344: every headless Pi/OMP worker loads Cafe and the runtime's built-in tools, never the machine's
 * ambient extensions; Pi also connects no MCP server. OMP has no flag that stops MCP while keeping an
 * explicit extension: a write worker keeps those tools, a read-only one cannot call them.
 */
export function isolationArgs(agent: ReadonlyAgent, cafeExtension: string): string[] {
  return [...(agent === "pi" ? ["--no-mcp"] : []), "--no-extensions", "-e", cafeExtension];
}

export function readonlyToolArgs(agent: ReadonlyAgent, cafeExtension: string): string[] {
  return ["--tools", READONLY_TOOLS[agent], ...isolationArgs(agent, cafeExtension)];
}
