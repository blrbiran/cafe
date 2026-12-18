import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { generateHostKeyPair, localAddresses, sanList } from "../packages/daemon/src/tls/certs.ts";
import { FAST, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

/**
 * Spec 2026-12-18 host revocation (rev.2): on a TLS network, removing a machine revokes its
 * certificate binding; it comes back only through `cafe host invite --replace`.
 */
const cleanup = useCleanup();
type Root = Awaited<ReturnType<typeof startDaemon>>;
type AnyDaemon = Record<string, any>;
const priv = (d: unknown) => d as AnyDaemon;
const timing = { ...FAST, linkConnectTimeoutMs: 2000, reconnectMinMs: 50, reconnectMaxMs: 200 };

async function hub(name: string) {
  const temp = tempDir(cleanup, `cafe-${name}-`);
  const home = (host: string) => { const dir = join(temp, host); mkdirSync(dir, { recursive: true }); return dir; };
  const root = await startDaemon(`${name}-hub`, { mode: "root", home: home("root"), config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  return { root, home };
}

/** Enroll `host` through the Root's own methods (so the test keeps the invitation code). */
async function enroll(root: Root, home: string, host: string, invite: { inviteCode: string }) {
  const keys = await generateHostKeyPair();
  const sans = sanList({ host, advertise: "127.0.0.1", lan: localAddresses() });
  const redeem = () => priv(root.daemon).redeemHostInvite({ inviteCode: invite.inviteCode, requestId: `test-${host}`, publicKey: keys.publicKey, sans });
  const enrolled = await redeem() as { cert: string; caFingerprint: string };
  const ca = readFileSync(join(root.home, "tls", "ca.crt"), "utf8");
  mkdirSync(join(home, "tls"), { recursive: true });
  writeFileSync(join(home, "tls", "ca.crt"), ca, { mode: 0o644 });
  writeFileSync(join(home, "tls", `${host}.crt`), enrolled.cert, { mode: 0o644 });
  writeFileSync(join(home, "tls", `${host}.key`), keys.privateKey, { mode: 0o600 });
  return { caFingerprint: enrolled.caFingerprint, redeem };
}

/** Start (or restart) an enrolled child from its home. */
function startChild(root: Root, home: string, host: string, caFingerprint: string, log?: (line: string) => void) {
  return startDaemon(host, {
    timing, home, ...(log ? { log } : {}),
    config: { root: root.addr, security: { mode: "tls", tls: { port: 0, caFingerprint, rootHostId: root.daemon.hostId } } },
  });
}

const forget = async (root: Root, host: string) => {
  const res = await fetch(`http://${root.addr}/api/hosts/forget`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ host }) });
  return { status: res.status, body: (await res.json()) as Record<string, any> };
};

const binding = (root: Root, host: string) => priv(root.daemon).store.hosts.getHostIdentityByHost(host) as { state: string; revision: number; hostId: string } | undefined;

it("removing a machine revokes it: it cannot reconnect, other Homes learn it, renewal and the old invitation are refused", async () => {
  const { root, home } = await hub("revoke");
  const invite = priv(root.daemon).createHostInvite({ name: "pc1" }) as { inviteCode: string; hostId: string };
  const pc1Home = home("pc1");
  const { caFingerprint, redeem } = await enroll(root, pc1Home, "pc1", invite);
  const pc1 = await startChild(root, pc1Home, "pc1", caFingerprint);
  cleanup.push(pc1.stop);
  const pc2 = await startEnrolledChild(root, "pc2", { home: home("pc2"), timing });
  cleanup.push(pc2.stop);
  await waitFor(() => pc1.daemon.rootOnline && pc2.daemon.rootOnline);
  const before = binding(root, "pc1")!;
  expect(before.state).toBe("enrolled");
  // The Network page learns which machines a certificate admits (its remove dialog says so).
  const shown = priv(root.daemon).daemonsForPeople() as Array<{ host: string; enrolled?: boolean }>;
  expect(shown.find((d) => d.host === "pc1")?.enrolled).toBe(true);
  expect(shown.find((d) => d.host === root.daemon.host)?.enrolled).toBeUndefined();
  // Routing and the children's copy carry no such flag.
  expect(root.daemon.daemons().find((d) => d.host === "pc1")?.enrolled).toBeUndefined();
  expect(pc2.daemon.daemons().find((d) => d.host === "pc1")?.enrolled).toBeUndefined();
  await pc1.stop();
  await waitFor(() => !root.daemon.daemons().find((d) => d.host === "pc1")?.online);

  const removed = await forget(root, "pc1");
  expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  expect(removed.body.revoked).toBe(true);
  // The revision moves on, so an invitation issued against the enrolled binding no longer matches.
  expect(binding(root, "pc1")).toMatchObject({ state: "revoked", revision: before.revision + 1, hostId: invite.hostId });
  // Other Homes hear of it.
  await waitFor(() => priv(pc2.daemon).rootBindings.get(invite.hostId)?.state === "revoked");

  // The removed machine, restarted with its old certificate, is refused and says why.
  const lines: string[] = [];
  const again = await startChild(root, pc1Home, "pc1", caFingerprint, (line) => lines.push(line));
  cleanup.push(again.stop);
  await waitFor(() => lines.some((line) => /removed from the network/.test(line) && /invite --replace pc1/.test(line)), 10_000);
  expect(root.daemon.daemons().some((d) => d.host === "pc1")).toBe(false);
  // #428: the refusal is a fact status, doctor and root test read, not only a log line.
  const health = await (await fetch(`http://${again.addr}/api/health`, { headers: { authorization: "Bearer t0k" } })).json() as Record<string, any>;
  expect(health.rootOnline).toBe(false);
  expect(health.rootRefusal).toMatchObject({ code: "host_revoked", next: expect.stringContaining("cafe host invite --replace pc1") });
  expect(health.rootRefusal.message).not.toMatch(/<hub>|<code>/);
  const doctor = await (await fetch(`http://${again.addr}/api/doctor`, { headers: { authorization: "Bearer t0k" } })).json() as { checks: Array<{ name: string; level: string; next?: string }> };
  expect(doctor.checks.find((c) => c.name === "root")).toMatchObject({ level: "fail", next: expect.stringContaining("--replace pc1") });
  expect(doctor.checks.some((c) => c.name === "host-auth")).toBe(false);
  // The Web reads the same fact from its snapshot (the header and Network page say "refused").
  const snap = await (await fetch(`http://${again.addr}/api/snapshot`, { headers: { authorization: "Bearer t0k" } })).json() as Record<string, any>;
  expect(snap.rootRefusal).toMatchObject({ code: "host_revoked", next: expect.stringContaining("--replace pc1") });
  // Asynchronously: this daemon runs in the test process and must keep answering.
  const rootTest = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "root", "test"], {
    env: { ...process.env, CAFE_HOME: pc1Home, CAFE_DAEMON: `http://${again.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  }).then(() => ({ failed: false, stderr: "" }), (err: { stderr?: string }) => ({ failed: true, stderr: String(err.stderr) }));
  expect(rootTest.failed).toBe(true);
  expect(rootTest.stderr).toMatch(/refused this machine \(host_revoked\)[\s\S]*--replace pc1/);
  // Retries do not repeat the same refusal in the log.
  await new Promise((resolve) => setTimeout(resolve, 600));
  expect(lines.filter((line) => /root refused this machine/.test(line))).toHaveLength(1);
  // Renewal and a replay of the original invitation are refused with the same reason.
  expect(() => priv(root.daemon).issueHostChallenge(invite.hostId)).toThrow(expect.objectContaining({ code: "host_revoked" }));
  await expect(redeem()).rejects.toMatchObject({ code: "host_revoked" });
  // A plain invitation for the name points at --replace.
  expect(() => priv(root.daemon).createHostInvite({ name: "pc1" })).toThrow(/--replace/);
  // Pointing the machine at another hub drops the old hub's refusal: the new hub answers for itself.
  again.daemon.setRoot("127.0.0.1:9");
  expect(again.daemon.rootRefusal).toBeUndefined();
  await again.stop();
  // The hub lists it, and mints the way back (loopback, as the Web's join command).
  const removedList = await (await fetch(`http://${root.addr}/api/hosts/removed`)).json();
  expect(removedList).toEqual([{ host: "pc1", hostId: invite.hostId }]);
  const joinBack = await fetch(`http://${root.addr}/api/host/join-command`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ replaceHost: "pc1" }) });
  const joinBody = await joinBack.json() as { commands: string[]; inviteHost?: string };
  expect(joinBack.status, JSON.stringify(joinBody)).toBe(200);
  expect(joinBody.inviteHost).toBe("pc1");
  expect(joinBody.commands.some((c) => c.includes("--invite"))).toBe(true);

  // The way back: the invitation the hub just minted, redeemed with a new key; it connects again, enrolled.
  const code = /--invite\s+(\S+)/.exec(joinBody.commands.find((c) => c.includes("--invite"))!)![1]!;
  const rejoined = await enroll(root, pc1Home, "pc1", { inviteCode: code.replace(/^['"]|['"]$/g, "") });
  const back = await startChild(root, pc1Home, "pc1", rejoined.caFingerprint);
  cleanup.push(back.stop);
  await waitFor(() => back.daemon.rootOnline);
  expect(binding(root, "pc1")).toMatchObject({ state: "enrolled", hostId: invite.hostId });
  expect(binding(root, "pc1")!.revision).toBeGreaterThan(before.revision + 1);
  // Back in: no longer listed as removed.
  expect(await (await fetch(`http://${root.addr}/api/hosts/removed`)).json()).toEqual([]);
}, 60_000);

it("an invitation issued before the removal cannot bring the machine back", async () => {
  const { root, home } = await hub("revoke-stale");
  const pc1Home = home("pc1");
  const first = priv(root.daemon).createHostInvite({ name: "pc1" }) as { inviteCode: string };
  const { caFingerprint } = await enroll(root, pc1Home, "pc1", first);
  const pc1 = await startChild(root, pc1Home, "pc1", caFingerprint);
  cleanup.push(pc1.stop);
  await waitFor(() => pc1.daemon.rootOnline);
  await pc1.stop();
  await waitFor(() => !root.daemon.daemons().find((d) => d.host === "pc1")?.online);
  // The loopback join command does not re-key a machine that is only offline: that is the operator's.
  const refused = await fetch(`http://${root.addr}/api/host/join-command`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ replaceHost: "pc1" }) });
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: "operator_required" });
  // A re-key invitation issued while the machine was still enrolled.
  const stale = priv(root.daemon).createHostInvite({ replaceHost: "pc1" }) as { inviteCode: string };
  expect((await forget(root, "pc1")).body.revoked).toBe(true);
  const keys = await generateHostKeyPair();
  await expect(priv(root.daemon).redeemHostInvite({ inviteCode: stale.inviteCode, requestId: "late", publicKey: keys.publicKey, sans: ["pc1"] })).rejects.toThrow(/revision\/fingerprint conflict/);
  expect(binding(root, "pc1")!.state).toBe("revoked");

  // #429: removing it again cancels a way back issued after the first removal; a newer one works.
  const pending = priv(root.daemon).createHostInvite({ replaceHost: "pc1" }) as { inviteCode: string };
  const revision = binding(root, "pc1")!.revision;
  expect((await forget(root, "pc1")).body.revoked).toBe(true);
  expect(binding(root, "pc1")).toMatchObject({ state: "revoked", revision: revision + 1 });
  await expect(priv(root.daemon).redeemHostInvite({ inviteCode: pending.inviteCode, requestId: "after-second", publicKey: keys.publicKey, sans: ["pc1"] })).rejects.toThrow(/revision\/fingerprint conflict/);
  const fresh = priv(root.daemon).createHostInvite({ replaceHost: "pc1" }) as { inviteCode: string };
  await priv(root.daemon).redeemHostInvite({ inviteCode: fresh.inviteCode, requestId: "fresh", publicKey: keys.publicKey, sans: ["pc1"] });
  expect(binding(root, "pc1")).toMatchObject({ state: "enrolled" });
  expect(binding(root, "pc1")!.revision).toBeGreaterThan(revision + 1);
}, 60_000);

it("revokes a machine an earlier release forgot, by its name, from the binding alone", async () => {
  const { root, home } = await hub("revoke-legacy");
  const pc1 = await startEnrolledChild(root, "pc1", { home: home("pc1"), timing });
  cleanup.push(pc1.stop);
  await waitFor(() => pc1.daemon.rootOnline);
  await pc1.stop();
  await waitFor(() => !root.daemon.daemons().find((d) => d.host === "pc1")?.online);
  // What an older forget left: no daemon record, no config, an enrolled binding.
  const d = priv(root.daemon);
  d.daemonRecords.delete("pc1");
  for (const key of ["knownDaemons", "pinnedDaemons", "hostNames"]) delete d.config[key].pc1;
  expect(binding(root, "pc1")!.state).toBe("enrolled");
  const removed = await forget(root, "pc1");
  expect(removed.status, JSON.stringify(removed.body)).toBe(200);
  expect(removed.body.revoked).toBe(true);
  expect(binding(root, "pc1")!.state).toBe("revoked");
}, 60_000);

it("keeps refusing the removed machine after a Root restart", async () => {
  const temp = tempDir(cleanup, "cafe-revoke-restart-");
  const rootHome = join(temp, "root");
  mkdirSync(rootHome);
  const config = { security: { mode: "tls", tls: { port: 0 } } };
  const root = await startDaemon("restart-hub", { mode: "root", home: rootHome, config });
  cleanup.push(root.stop);
  const pc1Home = join(temp, "pc1");
  mkdirSync(pc1Home);
  const pc1 = await startEnrolledChild(root, "pc1", { home: pc1Home, timing });
  cleanup.push(pc1.stop);
  await waitFor(() => pc1.daemon.rootOnline);
  await pc1.stop();
  await waitFor(() => !root.daemon.daemons().find((d) => d.host === "pc1")?.online);
  expect((await forget(root, "pc1")).body.revoked).toBe(true);
  await root.stop();
  const again = await startDaemon("restart-hub", { mode: "root", home: rootHome, config });
  cleanup.push(again.stop);
  expect(binding(again, "pc1")!.state).toBe("revoked");
  // Enforced, not only stored: the machine started again with its old certificate is refused.
  const lines: string[] = [];
  const back = await startChild(again, pc1Home, "pc1", priv(again.daemon).tlsContext.caFingerprint, (line) => lines.push(line));
  cleanup.push(back.stop);
  await waitFor(() => lines.some((line) => /removed from the network/.test(line)), 10_000);
  expect(again.daemon.daemons().some((d) => d.host === "pc1")).toBe(false);
}, 60_000);

it("#430: the removed list says when it does not apply (a child, a plaintext Root) instead of an empty success", async () => {
  const cli = (addr: string, ...args: string[]) => promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), ...args], {
    env: { ...process.env, CAFE_DAEMON: `http://${addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  }).then((r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }), (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: e.code, stdout: String(e.stdout), stderr: String(e.stderr) }));
  const { root, home } = await hub("removed-scope");
  const pc2 = await startEnrolledChild(root, "pc2", { home: home("pc2"), timing });
  cleanup.push(pc2.stop);
  // A TLS Root with nothing removed: an empty list, and the CLI says so.
  expect(await (await fetch(`http://${root.addr}/api/hosts/removed`)).json()).toEqual([]);
  expect(await cli(root.addr, "host", "removed")).toMatchObject({ code: 0, stdout: expect.stringContaining("no removed machines") });
  // A child cannot see the Root's list: the same refusal as `host forget` there.
  const child = await fetch(`http://${pc2.addr}/api/hosts/removed`);
  expect(child.status).toBe(400);
  expect(await child.json()).toMatchObject({ error: "not_root" });
  const onChild = await cli(pc2.addr, "host", "removed");
  expect(onChild.code).toBe(1);
  expect(onChild.stderr).toMatch(/Root|hub/);
  expect(onChild.stdout).not.toContain("no removed machines");
  // A plaintext Root never revokes, so "removed" does not exist there.
  const plain = await startDaemon("removed-plain", { mode: "root" });
  cleanup.push(plain.stop);
  const res = await fetch(`http://${plain.addr}/api/hosts/removed`);
  expect(res.status).toBe(403);
  expect(await res.json()).toMatchObject({ error: "tls_required", message: expect.stringMatching(/TLS/) });
  const onPlain = await cli(plain.addr, "host", "removed");
  expect(onPlain.code).toBe(1);
  expect(onPlain.stderr).toMatch(/TLS/);
});
