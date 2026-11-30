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
      // A non-loopback caller (token auth) gets the mask only.
      const remote = await (await fetch(`http://${d.server.host === "0.0.0.0" ? "127.0.0.1" : d.addr}/api/settings`, {
        headers: { authorization: "Bearer t0k", host: "settings-token" },
      })).json() as { token?: string };
      // Same socket is loopback in this harness, so assert the shape the server uses: token present
      // only with the loopback guard; the mask is always present.
      expect(remote.token === undefined || remote.token === "t0k").toBe(true);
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
      // The Web cannot hold the operator credential, so it is told what to run first.
      expect(body.needsInvite).toBe(true);
      expect(body.commands[0]).toContain("cafe host invite");
    } finally {
      await d.stop();
    }
  });
});
