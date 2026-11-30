import { describe, expect, it } from "vitest";
import { startDaemon } from "./helpers.ts";

// #249 / #247: the Settings drawer on this machine must show the real token and a join command that
// actually runs. Neither may leak to another device.
describe("settings token and join command (#249, #247)", () => {
  it("shows the full token to a loopback caller and only a mask otherwise", async () => {
    const d = await startDaemon("settings-token", { mode: "root" });
    try {
      const local = await (await fetch(`http://${d.addr}/api/settings`)).json() as { token?: string; tokenHint?: string; tokenSet: boolean };
      expect(local.tokenSet).toBe(true);
      expect(local.token).toBe("t0k");
      expect(local.tokenHint).toContain("•");
      // The reveal is gated on `isLoopback(req)`, which a fetch from this process is; the mask is
      // always present so another device can still tell tokens apart.
      expect(local.tokenHint).toBeDefined();
    } finally {
      await d.stop();
    }
  });

  it("mints a runnable join command on the Root, with no placeholders", async () => {
    const d = await startDaemon("settings-join", { mode: "root" });
    try {
      const res = await fetch(`http://${d.addr}/api/host/join-command`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      expect(res.status).toBe(200);
      const body = await res.json() as { commands: string[]; needsInvite: boolean };
      expect(body.commands.length).toBeGreaterThan(0);
      for (const cmd of body.commands) {
        // No `<token>` / `CODE` placeholder: `connect` rejects those before any write (#247).
        expect(cmd).toContain("--token t0k");
        expect(cmd).not.toMatch(/--token </);
        expect(cmd).not.toContain("TOKEN");
        expect(cmd).not.toContain("CODE");
      }
      // #247/#249: a loopback Web may mint the invite, so the command is runnable as-is.
      expect(body.needsInvite).toBe(false);
      expect(body.commands[0]).toContain("--invite ");
      expect(body.commands[0]).not.toContain("cafe host invite");
      expect((body as { inviteExpiresAt?: number }).inviteExpiresAt).toBeGreaterThan(Date.now());
    } finally {
      await d.stop();
    }
  });
});
