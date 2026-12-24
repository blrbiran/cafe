import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Hold a read-only worker to the tools the daemon started it with (`CAFE_READONLY_TOOLS`; empty allows
 * nothing). The runtime's own `--tools` is not enough: omp still connects the person's MCP servers and
 * offers their tools, some of them seconds after the session started.
 *
 * Blocking is the guarantee: every tool call passes `tool_call`, also one made from inside another tool,
 * and both runtimes refuse the call when a handler fails. `hide` only keeps the model from being
 * offered what it cannot use, so its failure costs a refused call and nothing else.
 *
 * Every other session is left alone.
 */
export function enforceReadonly(pi: ExtensionAPI, list = process.env.CAFE_READONLY_TOOLS): { hide(): Promise<void> } | undefined {
  if (list === undefined) return undefined;
  const allowed = new Set(list.split(",").filter(Boolean));
  pi.on("tool_call", (event) => allowed.has(event.toolName) ? undefined
    : { block: true, reason: `${event.toolName} is not available: this cafe member is read-only. It may use ${[...allowed].join(", ") || "no tools"}.` });
  const hide = async () => {
    try {
      const active = pi.getActiveTools();
      const keep = active.filter((name) => allowed.has(name));
      // omp applies the change asynchronously.
      if (keep.length < active.length) await pi.setActiveTools(keep);
    } catch { /* still blocked */ }
  };
  pi.on("session_start", hide);
  pi.on("before_agent_start", hide);
  return { hide };
}
