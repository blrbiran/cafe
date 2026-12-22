import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { generateCa } from "../packages/daemon/src/tls/certs.ts";
import { readTlsConfig } from "../packages/daemon/src/tls/trust.ts";
import { startDaemon, waitFor } from "./helpers.ts";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { parse } from "yaml";
import { setConfigValue } from "../packages/daemon/src/config.ts";

/**
 * TLS CLI surface (v4-6 §3.6): `cafe root show` prints the CA fingerprint a person reads out to
 * enrol another Host; `cafe connect --ca-fingerprint` validates before writing; `cafe daemon
 * renew-cert` issues a fresh leaf.
 *
 * The file-only checks below spawn the CLI without a daemon. The invite journey uses a scratch Root.
 */

const homes: string[] = [];
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

function home(): string {
  const h = mkdtempSync(join(tmpdir(), "cafe-cli-tls-"));
  homes.push(h);
  return h;
}

function cafe(h: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), ...args], {
    env: { ...process.env, CAFE_HOME: h, CAFE_DISCOVERY: "0" },
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("cafe root show", () => {
  it("prints the CA fingerprint when a Root CA exists", async () => {
    const h = home();
    const ca = await generateCa();
    writeFileSync(join(h, "config.yml"), `host: desk\nport: 47821\ntoken: t0k\nmode: root\nsecurity:\n  mode: tls\n  tls:\n    port: 47822\n`);
    // `cafe root show` reads CAFE_HOME/tls/ca.crt.
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(h, "tls"), { recursive: true });
    writeFileSync(join(h, "tls", "ca.crt"), ca.cert);
    const r = cafe(h, "root", "show");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(ca.fingerprint256);
    expect(r.stdout).toMatch(/sha256/i);
  });

  it("does not print an IPv6 address that the live TLS listener cannot accept", async () => {
    const d = await startDaemon("ipv4-show", { mode: "root", bind: "127.0.0.1", config: { advertise: "::1", security: { mode: "tls", tls: { port: 0 } } } });
    try {
      const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "root", "show", "--json"], {
        env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: d.addr, CAFE_DISCOVERY: "0" }, encoding: "utf8", timeout: 15_000,
      });
      const shown = JSON.parse(stdout) as { join?: string; joinUnavailable?: string; next?: string };
      expect(shown).toMatchObject({ joinUnavailable: "join_address_unavailable" });
      expect(shown.join).toBeUndefined();
      expect(shown.next).toMatch(/cafe config set advertise <address>/);
    } finally { await d.stop(); }
  });

  // #18 (narrowed): the Root says how another machine joins it; the token is named, never printed.
  it("on the Root, prints the cafe connect command for another machine without the token", async () => {
    const h = home();
    const ca = await generateCa();
    writeFileSync(join(h, "config.yml"), `host: desk\nport: 47821\ntoken: s3cret-token-value\nmode: root\nadvertise: 10.1.2.3\nsecurity:\n  mode: tls\n  tls:\n    port: 47822\n`);
    const { mkdirSync } = await import("node:fs");
    mkdirSync(join(h, "tls"), { recursive: true });
    writeFileSync(join(h, "tls", "ca.crt"), ca.cert);
    const r = cafe(h, "root", "show");
    expect(r.status).toBe(0);
    // #281: with TLS one one-use code = one command, so the text points at `cafe host invite`
    // instead of printing templates with <code>; --json keeps the template shape.
    expect(r.stdout).toContain("cafe host invite");
    expect(r.stdout).toContain("10.1.2.3:47822");
    expect(r.stdout).not.toContain("<code>");
    expect(r.stdout).not.toContain("s3cret-token-value");
    const json = cafe(h, "--json", "root", "show");
    expect(JSON.parse(json.stdout).join).toBe(`cafe connect 10.1.2.3:47822 --token <token> --invite <code> --ca-fingerprint sha256:${ca.fingerprint256}`);
  });

  it("says there is no CA when TLS is off", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), `host: desk\nport: 47821\ntoken: t0k\nsecurity:\n  mode: plaintext\n`);
    const r = cafe(h, "root", "show");
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/no.*CA|plaintext/i);
  });
});

describe("cafe connect --invite", () => {
  it.each([
    { missingLeaf: false, inviteName: "used-desk" },
    { missingLeaf: true, inviteName: "used-desk" },
    { missingLeaf: false, inviteName: "new-name" },
  ])("keeps a used standalone Home bootable before first join ($inviteName, leaf missing: $missingLeaf)", async ({ missingLeaf, inviteName }) => {
    const root = await startDaemon("used-home-root", { home: home(), mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    const original = await startDaemon("used-desk", { home: home(), config: { security: { mode: "tls", tls: { port: 0 } } } });
    const h = original.home;
    let restarted: Awaited<ReturnType<typeof runDaemon>> | undefined;
    try {
      const { hostId: oldHostId } = original.daemon;
      await original.stop();
      const files = [join(h, "config.yml"), join(h, "tls", "used-desk.crt"), join(h, "tls", "used-desk.key"), join(h, "tls", "ca.crt")];
      if (missingLeaf) {
        const leaf = files.splice(1, 1)[0]!;
        renameSync(leaf, `${leaf}.saved`);
      }
      const before = files.map((file) => readFileSync(file));
      const response = await fetch(`http://${root.addr}/api/host/invites`, { method: "POST", headers: { "x-cafe-operator-key": readFileSync(join(root.home, "operator.key"), "utf8") }, body: JSON.stringify({ name: inviteName }) });
      expect(response.status).toBe(200);
      const { command } = await response.json();
      const bin = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");
      const result = await promisify(execFile)(process.execPath, [bin, ...command.split(" ").slice(1), "--json"], {
        env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_DISCOVERY: "0" }, timeout: 15_000,
      }).then(({ stdout }) => JSON.parse(stdout), (error: { stdout: string }) => JSON.parse(error.stdout));
      expect(result).toMatchObject({ error: "join_requires_local_transition" });
      expect(root.daemon.store.hosts.getHostIdentityByHost(inviteName)).toBeUndefined();
      expect(files.map((file) => readFileSync(file))).toEqual(before);
      restarted = await runDaemon({ home: h, noSupervisor: true, log: () => {} });
      expect(restarted.daemon.hostId).toBe(oldHostId);
      expect(restarted.daemon.expectsRoot()).toBe(false);
    } finally {
      await restarted?.stop();
      await original.stop();
      await root.stop();
    }
  }, 30_000);

  it("refuses first join after deletion leaves history evidence in a plaintext Home", async () => {
    const root = await startDaemon("pruned-root", { home: home(), mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    const original = await startDaemon("pruned-desk", { home: home() });
    const h = original.home;
    try {
      const history = await original.daemon.createOrder({ kind: "order", body: "stays local" });
      original.daemon.deleteThread(history.threadId);
      await original.stop();
      const db = new DatabaseSync(join(h, "cafe.db"), { readOnly: true });
      try {
        for (const table of ["threads", "events", "host_identities"]) expect(db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()).toBeUndefined();
        expect(db.prepare("SELECT 1 FROM deleted_threads LIMIT 1").get()).toBeDefined();
      } finally { db.close(); }
      const bytes = readFileSync(join(h, "config.yml"));
      const invite = await fetch(`http://${root.addr}/api/host/invites`, {
        method: "POST", headers: { "x-cafe-operator-key": readFileSync(join(root.home, "operator.key"), "utf8") },
        body: JSON.stringify({ name: "brand-new" }),
      }).then((r) => r.json()) as { command: string };
      const bin = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");
      const result = await promisify(execFile)(process.execPath, [bin, ...invite.command.split(" ").slice(1), "--json"], {
        env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_DISCOVERY: "0" }, timeout: 15_000,
      }).then(({ stdout }) => JSON.parse(stdout), (e: { stdout: string }) => JSON.parse(e.stdout));
      expect(result).toMatchObject({ error: "join_requires_local_transition" });
      expect(readFileSync(join(h, "config.yml"))).toEqual(bytes);
    } finally {
      await original.stop();
      await root.stop();
    }
  }, 30_000);

  it("refuses first join for a plaintext Home with local conversations", async () => {
    const root = await startDaemon("plain-used-root", { home: home(), mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    const h = home();
    const original = await startDaemon("plain-desk", { home: h });
    try {
      const history = await original.daemon.createOrder({ kind: "order", body: "local only" });
      expect(history.orderId).toBeTruthy();
      const local = await original.daemon.metaOf(history.threadId)?.summary;
      expect(local).toBe("local only");
      const db = new DatabaseSync(join(h, "cafe.db"));
      try {
        expect(db.prepare("SELECT COUNT(*) AS n FROM threads").get()).toMatchObject({ n: 1 });
      } finally { db.close(); }
      await original.stop();
      const bytes = readFileSync(join(h, "config.yml"));
      const invite = await fetch(`http://${root.addr}/api/host/invites`, {
        method: "POST", headers: { "x-cafe-operator-key": readFileSync(join(root.home, "operator.key"), "utf8") },
        body: JSON.stringify({ name: "desk-other" }),
      }).then((r) => r.json()) as { command: string };
      const bin = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");
      const result = await promisify(execFile)(process.execPath, [bin, ...invite.command.split(" ").slice(1), "--json"], {
        env: { ...process.env, CAFE_HOME: h, CAFE_DAEMON: "", CAFE_DISCOVERY: "0" }, timeout: 15_000,
      }).then(({ stdout }) => JSON.parse(stdout), (e: { stdout: string }) => JSON.parse(e.stdout));
      expect(result).toMatchObject({ error: "join_requires_local_transition" });
      expect(readFileSync(join(h, "config.yml"))).toEqual(bytes);
    } finally {
      await original.stop();
      await root.stop();
    }
  }, 30_000);

  it("distinguishes a plaintext Root from a missing enrollment capability", async () => {
    const root = await startDaemon("plaintext-root", { home: home(), mode: "root" });
    const child = home();
    try {
      const args = [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "connect", root.addr, "--token", "t0k", "--invite", "1".repeat(64), "--json"];
      const result = await promisify(execFile)(process.execPath, args, { env: { ...process.env, CAFE_HOME: child }, timeout: 10_000 })
        .then(() => undefined, (error: { stdout: string }) => JSON.parse(error.stdout));
      expect(result).toMatchObject({ error: "tls_required", message: expect.stringContaining("plaintext") });
    } finally { await root.stop(); }
  });
  it("enrolls a separate CLI process and starts the child with the pinned Root identity", async () => {
    const root = await startDaemon("invite-cli-root", { home: home(), mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    const childHome = home();
    let child: Awaited<ReturnType<typeof startDaemon>> | undefined;
    const run = async (cafeHome: string, addr: string, ...args: string[]) => {
      const bin = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");
      try {
        const { stdout } = await promisify(execFile)(process.execPath, [bin, ...args, "--json"], {
          env: { ...process.env, CAFE_HOME: cafeHome, CAFE_DAEMON: addr, CAFE_DISCOVERY: "0", CAFE_TOKEN: "caller-fixture-token" }, timeout: 15_000,
        });
        return JSON.parse(stdout);
      } catch (error) {
        // execFile errors contain the command line, including the disposable invitation.
        const failure = error as { code?: unknown; stderr?: string };
        throw new Error(`fixture CLI ${args[0]} failed (${String(failure.code)})`);
      }
    };
    try {
      setConfigValue("token", "pending-root-token", root.home);
      const invite = await run(root.home, root.addr, "host", "invite", "--name", "invite-cli-child");
      expect(invite.command).toContain("--token t0k");
      expect(invite.command).not.toContain("pending-root-token");
      const ca = readFileSync(join(root.home, "tls", "ca.crt"), "utf8");
      const { fingerprintOf } = await import("../packages/daemon/src/tls/certs.ts");
      // #247: the printed command runs as-is (real address, token, code and CA pin; no placeholders).
      expect(invite.command).not.toMatch(/<[^>]+>/);
      expect(invite.command).toContain(`--invite ${invite.inviteCode}`);
      expect(invite.command).toContain(`--ca-fingerprint sha256:${fingerprintOf(ca)}`);
      const result = await run(childHome, "127.0.0.1:1", ...invite.command.split(" ").slice(1));
      expect(result).toMatchObject({ hostId: invite.hostId, rootHostId: root.daemon.hostId, restartRequired: true });
      const config = parse(readFileSync(join(childHome, "config.yml"), "utf8"));
      child = await startDaemon("invite-cli-child", { home: childHome, config: { ...config, port: 0, security: { ...config.security, tls: { ...config.security.tls, port: 0 } } } });
      await waitFor(() => child?.daemon.rootOnline === true, 10_000);
      expect(child.daemon.hostId).toBe(invite.hostId);
    } finally {
      await child?.stop();
      await root.stop();
    }
  }, 30_000);

  it("#427: a removed machine comes back by running the --replace command in its own Home; a used code stays harmless", async () => {
    const root = await startDaemon("rejoin-root", { home: home(), mode: "root", config: { security: { mode: "tls", tls: { port: 0 } } } });
    const childHome = home();
    let child: Awaited<ReturnType<typeof startDaemon>> | undefined;
    const bin = join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js");
    const run = async (cafeHome: string, addr: string, ...args: string[]) => {
      try {
        const { stdout } = await promisify(execFile)(process.execPath, [bin, ...args, "--json"], {
          env: { ...process.env, CAFE_HOME: cafeHome, CAFE_DAEMON: addr, CAFE_DISCOVERY: "0", CAFE_TOKEN: "t0k" }, timeout: 15_000,
        });
        return JSON.parse(stdout);
      } catch (error) {
        const failure = error as { code?: unknown; stderr?: string; stdout?: string };
        throw new Error(`fixture CLI ${args[0]} failed (${String(failure.code)}): ${`${failure.stdout ?? ""}${failure.stderr ?? ""}`.replace(/[0-9a-f]{64}/g, "<code>")}`);
      }
    };
    const startChild = () => {
      const config = parse(readFileSync(join(childHome, "config.yml"), "utf8"));
      return startDaemon("rejoin-child", { home: childHome, config: { ...config, port: 0, security: { ...config.security, tls: { ...config.security.tls, port: 0 } } } });
    };
    try {
      const first = await run(root.home, root.addr, "host", "invite", "--name", "rejoin-child");
      await run(childHome, "127.0.0.1:1", ...first.command.split(" ").slice(1));
      child = await startChild();
      await waitFor(() => child?.daemon.rootOnline === true, 10_000);
      await child.stop();
      child = undefined;
      const certPath = join(childHome, "tls", "rejoin-child.crt");
      const oldCert = readFileSync(certPath, "utf8");

      await run(root.home, root.addr, "host", "forget", "rejoin-child");
      const revoked = (root.daemon as any).store.hosts.getHostIdentityByHost("rejoin-child") as { state: string; revision: number };
      expect(revoked.state).toBe("revoked");

      // The used first code cannot bring a removed machine back; the refusal says what to do.
      await expect(run(childHome, "127.0.0.1:1", ...first.command.split(" ").slice(1))).rejects.toThrow(/removed from the network[\s\S]*--replace rejoin-child/);
      expect(readFileSync(certPath, "utf8")).toBe(oldCert);

      const again = await run(root.home, root.addr, "host", "invite", "--replace", "rejoin-child");
      const result = await run(childHome, "127.0.0.1:1", ...again.command.split(" ").slice(1));
      expect(result).toMatchObject({ hostId: first.hostId, restartRequired: true });
      expect(result.alreadyEnrolled).toBeUndefined();
      expect(readFileSync(certPath, "utf8")).not.toBe(oldCert);
      const back = (root.daemon as any).store.hosts.getHostIdentityByHost("rejoin-child") as { state: string; revision: number };
      expect(back.state).toBe("enrolled");
      expect(back.revision).toBeGreaterThan(revoked.revision);
      child = await startChild();
      await waitFor(() => child?.daemon.rootOnline === true, 10_000);
      // #247: re-running the same (now used) command on the enrolled machine replays, changes nothing.
      // Walkthrough P2-3/P3-7: the hub announced another address of itself since; the replay keeps it.
      const rootPort = /^\S+ \S+ (\S+):(\d+)/.exec(again.command)![2];
      child.daemon.setRoot(`localhost:${rootPort}`);
      const configBefore = readFileSync(join(childHome, "config.yml"), "utf8");
      const replay = await run(childHome, "127.0.0.1:1", ...again.command.split(" ").slice(1));
      expect(replay).toMatchObject({ hostId: first.hostId, alreadyEnrolled: true, unchanged: true, root: `localhost:${rootPort}` });
      expect(readFileSync(join(childHome, "config.yml"), "utf8")).toBe(configBefore);
      expect((await promisify(execFile)(process.execPath, [bin, ...again.command.split(" ").slice(1)], {
        env: { ...process.env, CAFE_HOME: childHome, CAFE_DAEMON: "127.0.0.1:1", CAFE_DISCOVERY: "0", CAFE_TOKEN: "t0k" }, timeout: 15_000,
      })).stdout).toMatch(/^this machine already belongs to that network as rejoin-child; nothing to change/);
      // An expired or unknown code on an enrolled machine only re-points it, and says so.
      const unknown = await run(childHome, "127.0.0.1:1", ...again.command.replace(/--invite [0-9a-f]{64}/, `--invite ${"0".repeat(64)}`).split(" ").slice(1));
      expect(unknown).toMatchObject({ alreadyEnrolled: true, restartRequired: true });
    } finally {
      await child?.stop();
      await root.stop();
    }
  }, 60_000);
});

describe("cafe connect --ca-fingerprint", () => {
  it("saves the pin when it matches the Root's advertised CA", async () => {
    // A fake Root advertises a CA; connect verifies against it.
    const h = home();
    // #256: only an already-enrolled machine may re-point without an invitation, so the config
    // carries a rootHostId and a leaf.
    writeFileSync(join(h, "config.yml"), `host: desk\nport: 47821\ntoken: t0k\nmode: daemon\nroot: 10.0.0.4:4778\nsecurity:\n  mode: plaintext\n  tls:\n    rootHostId: 01M8CXVTWBGJQ894H04RG79N6F\n`);
    const { writeLeaf } = await import("../packages/daemon/src/tls/store.ts");
    writeLeaf(h, "desk", { cert: "cert", key: "key" });
    const ca = await generateCa();
    // `connect` requires --token; a matching fingerprint is stored verbatim.
    const r = cafe(h, "connect", "10.0.0.5:4778/", "--token", "shared", "--ca-fingerprint", ca.fingerprint256);
    expect(r.status, r.stderr).toBe(0);
    const cfg = parse(readFileSync(join(h, "config.yml"), "utf8"));
    expect(cfg.root).toBe("10.0.0.5:4778");
    expect(readTlsConfig(cfg).caFingerprint).toBe(ca.fingerprint256);
  });

  it("rejects a malformed fingerprint before writing", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), `host: desk\nport: 47821\ntoken: t0k\n`);
    const before = readFileSync(join(h, "config.yml"), "utf8");
    const r = cafe(h, "connect", "10.0.0.5:4778", "--token", "shared", "--ca-fingerprint", "not-a-fingerprint");
    expect(r.status).not.toBe(0);
    expect(readFileSync(join(h, "config.yml"), "utf8")).toBe(before);
  });
});

describe("cafe daemon renew-cert", () => {
  it("reissues the leaf from the CA without asking for the Root's key on a child", () => {
    const h = home();
    writeFileSync(join(h, "config.yml"), `host: desk\nport: 47821\ntoken: t0k\nsecurity:\n  mode: tls\n  tls:\n    port: 47822\n`);
    const r = cafe(h, "daemon", "renew-cert");
    // Without a running daemon this must fail with an actionable message, not a stack trace.
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/daemon|ca\.crt|renew/i);
  });

  it("keeps the leaf key when it reissues on a stopped daemon", async () => {
    // Same identity rule as the running path: a renewal must not change the key a peer pinned.
    const h = home();
    writeFileSync(join(h, "config.yml"), `host: desk\nport: 47821\ntoken: t0k\nsecurity:\n  mode: tls\n  tls:\n    port: 47822\n`);
    const { generateCa, issueLeaf, keyFingerprintOf } = await import("../packages/daemon/src/tls/certs.ts");
    const { writeLeaf, writeCa } = await (async () => {
      const store = await import("../packages/daemon/src/tls/store.ts");
      return {
        writeLeaf: (home: string, cert: string, key: string) => store.writeLeaf(home, "desk", { cert, key }),
        writeCa: async (home: string, pair: { cert: string; key: string }) => {
          const { mkdirSync } = await import("node:fs");
          const { join } = await import("node:path");
          mkdirSync(join(home, "tls"), { recursive: true });
          writeFileSync(join(home, "tls", "ca.crt"), pair.cert);
          writeFileSync(join(home, "tls", "ca.key"), pair.key);
        },
      };
    })();
    const ca = await generateCa();
    await writeCa(h, ca);
    const first = await issueLeaf(ca, ["desk", "127.0.0.1", "localhost"], 90);
    writeLeaf(h, first.cert, first.key);

    const r = cafe(h, "daemon", "renew-cert");
    expect(r.status).toBe(0);
    const renewed = readFileSync(join(h, "tls", "desk.crt"), "utf8");
    expect(renewed).not.toBe(first.cert);
    expect(keyFingerprintOf(renewed)).toBe(keyFingerprintOf(first.cert));
  });
});