import { afterEach, describe, expect, it } from "vitest";
import { startDaemon } from "./helpers.ts";

/**
 * #319 v10 C6: routes that need the local operator credential declare it in the route table and the
 * dispatcher refuses before the handler runs — the same 403 `operator_required` body for each.
 */
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

describe("operator routes (#319 v10 C6)", () => {
  it("refuses each operator route without the credential, and with a wrong one", async () => {
    const d = await startDaemon("op-routes", { mode: "root" });
    cleanup.push(d.stop);
    const routes = [
      ["/api/host/invites", "run `cafe host invite` on this Root using its local operator credential"],
      ["/api/threads/t1/orders/o1/reply", "operator replies require the local operator credential on the Order-owning Host"],
      ["/api/team-relocate", "team relocation requires the local operator credential"],
    ] as const;
    for (const [path, message] of routes) {
      for (const headers of [{}, { "x-cafe-operator-key": "not-the-key" }] as Record<string, string>[]) {
        const res = await fetch(`http://${d.addr}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
        expect(res.status, path).toBe(403);
        expect(await res.json()).toEqual({ error: "operator_required", message });
      }
    }
  });
});
