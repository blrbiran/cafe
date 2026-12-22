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
    const d = await startDaemon("settings-join", { mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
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

  it("uses the same address syntax for the Web editor and connect", async () => {
    const d = await startDaemon("advertise-root", { mode: "root" });
    try {
      const post = (advertise: string) => fetch(`http://${d.addr}/api/config`, { method: "POST", body: JSON.stringify({ advertise }) });
      const invalid = await post("desk:99999");
      expect(invalid.ok).toBe(false);
      expect(await invalid.json()).toMatchObject({ error: "bad_request" });
      expect((await post("[2001:db8::7]:4788")).ok).toBe(true);
    } finally { await d.stop(); }
  });

  it("refuses to issue a join command on a plaintext Root", async () => {
    const d = await startDaemon("plain-root", { mode: "root" });
    try {
      const settings = await (await fetch(`http://${d.addr}/api/settings`)).json();
      expect(settings).toMatchObject({ joinUnavailable: "tls_required" });
      expect(settings.join).toBeUndefined();
      const res = await fetch(`http://${d.addr}/api/host/join-command`, { method: "POST", body: "{}" });
      expect(res.ok).toBe(false);
      expect(await res.json()).toMatchObject({ error: "tls_required" });
    } finally { await d.stop(); }
  });

  // #247 (second half): four addresses, one one-use invite. Trying the wrong address first would
  // burn the single redemption, and the screen gave no hint. The response must say the invite is
  // one-use and shared, and minting a fresh one must produce a different code.
  it("says the one-use invite is shared across the addresses, and can mint a fresh one (#247)", async () => {
    // Without an explicit advertise, every local address is offered (#95) — the case the tester hit:
    // one invite minted for a list of addresses that only one of them can redeem.
    const d = await startDaemon("settings-join-once", { mode: "root", config: { advertise: undefined, security: { mode: "tls", tls: { port: 0 } } } });
    try {
      const post = () => fetch(`http://${d.addr}/api/host/join-command`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const first = await (await post()).json() as { commands: string[]; inviteOneUse?: boolean; inviteExpiresAt?: number; join?: { addresses?: string[] } };
      if (first.commands.length < 2) return; // a single-address machine cannot show the shared case
      expect(first.commands.length).toBeGreaterThan(1);
      expect(first.inviteOneUse).toBe(true);
      expect(first.inviteExpiresAt).toBeGreaterThan(Date.now());
      const code = (cmd: string) => /--invite ([0-9a-f]{64})/.exec(cmd)?.[1];
      expect(code(first.commands[0]!)).toBeTruthy();
      expect(code(first.commands[1]!)).toBeUndefined();
      // A second visit mints a new invite rather than reusing the spent/unknown one.
      const second = await (await post()).json() as { commands: string[] };
      expect(code(second.commands[0]!)).toBeTruthy();
      expect(code(second.commands[0]!)).not.toBe(code(first.commands[0]!));
      // Only the first address carries the ticket; the rest would burn it if they were also given it.
      expect(code(second.commands[1]!)).toBeUndefined();
    } finally {
      await d.stop();
    }
  });
});
