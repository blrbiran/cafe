import { joinRequest } from "./tls-helpers.ts";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { generateHostKeyPair, localAddresses, sanList } from "../packages/daemon/src/tls/certs.ts";
import { ReleaseArtifact } from "../packages/daemon/src/release-artifact.ts";
import { startDaemon, tempDir, useCleanup } from "./helpers.ts";

// Round 171 (#27): the hub serves the release it runs to an enrolled machine, and only to one.
const cleanup = useCleanup();
type AnyDaemon = Record<string, any>;
const priv = (d: unknown) => d as AnyDaemon;

function get(port: number, path: string, tls: { ca: string; cert?: string; key?: string }): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "GET", ...tls, checkServerIdentity: () => undefined }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

it("serves the running release to an enrolled machine's certificate and refuses everyone else", async () => {
  const temp = tempDir(cleanup, "cafe-release-route-");
  const home = (host: string) => { const dir = join(temp, host); mkdirSync(dir, { recursive: true }); return dir; };
  const root = await startDaemon("rel-hub", { mode: "root", home: home("root"), config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  const port = priv(root.daemon).tlsPort as number;
  const ca = readFileSync(join(root.home, "tls", "ca.crt"), "utf8");

  // No certificate: refused before anything is built.
  const anonymous = await get(port, "/api/release", { ca });
  expect(anonymous.status).toBe(403);
  expect(JSON.parse(anonymous.body.toString()).error).toBe("host_auth_required");

  const invite = priv(root.daemon).createHostInvite({ name: "pc1" }) as { inviteCode: string };
  const keys = await generateHostKeyPair();
  const sans = sanList({ host: "pc1", advertise: "127.0.0.1", lan: localAddresses() });
  const enrolled = await priv(root.daemon).redeemHostInvite(joinRequest({ inviteCode: invite.inviteCode, host: "pc1", keys, sans })) as { cert: string };
  const client = { ca, cert: enrolled.cert, key: keys.privateKey };

  const info = await get(port, "/api/release", client);
  expect(info.status, info.body.toString()).toBe(200);
  const release = JSON.parse(info.body.toString()) as { version: string; protocolVersion: number; bytes: number; sha256: string };
  expect(release.protocolVersion).toBe(PROTOCOL_VERSION);
  expect(release.version).toMatch(/^\d+\.\d+\.\d+\+[0-9a-f]{8}$/); // a checkout's build is stamped

  const tgz = await get(port, "/api/release.tgz", client);
  expect(tgz.status).toBe(200);
  expect(tgz.body.length).toBe(release.bytes);
  expect(createHash("sha256").update(tgz.body).digest("hex")).toBe(release.sha256);
  // Made once per process: a second request serves the same bytes without building again.
  expect((await get(port, "/api/release", client)).body.toString()).toBe(info.body.toString());
}, 180_000);

it("says it could not check its files when git fails, not that they changed", async () => {
  const log: string[] = [];
  const artifact = new ReleaseArtifact(tempDir(cleanup, "cafe-release-check-"), "0.0.0", (line) => log.push(line));
  artifact.recordStart();
  expect(await priv(artifact).started).toMatch(/^[0-9a-f]{64}$/);
  vi.stubEnv("PATH", "/nonexistent");
  try {
    await expect(artifact.get()).rejects.toMatchObject({ code: "release_unavailable", message: expect.stringContaining("could not check") });
    expect(log.join("\n")).toContain("could not check this checkout's files");
    // The failure is not kept: the next request checks again.
    expect(priv(artifact).recent).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});
