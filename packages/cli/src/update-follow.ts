import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";
import { PROTOCOL_VERSION } from "@cafe/protocol/version";
import { loadConfig, usesHub } from "../../daemon/src/config.ts";
import { tlsAddressOf } from "../../daemon/src/tls/bootstrap.ts";
import { pinnedServerIdentity } from "../../daemon/src/tls/certs.ts";
import { tlsPaths } from "../../daemon/src/tls/store.ts";
import { CliError } from "./errors.ts";
import { createMaintenanceScratch } from "../../daemon/src/release/maintenance-lock.ts";
import { applyUpdate, type ApplyResult } from "./update.ts";

/** What the hub says it runs (`GET /api/release`, the cross-version contract in version.ts). */
export type HubRelease = { version: string; protocolVersion: number; bytes: number; sha256: string };

/** A release is at most this big; a bigger answer is refused before it fills the disk. */
const MAX_RELEASE_BYTES = 64 * 1024 * 1024;

export type FollowResult =
  | { followed: false; reason: "current"; release: HubRelease; running: string }
  | { followed: true; release: HubRelease; result: ApplyResult };

/** How to reach the hub over TLS, as this Home is set up; refuses everything else with the step to take. */
export async function hubConnection(home: string) {
  const config = loadConfig();
  if (!usesHub(config)) throw new CliError("not_a_child", "this machine does not use a hub, so there is no hub release to follow\nnext: on a hub or a single machine, install the new release (npm install -g @blrbiran/cafe) and run any cafe command");
  if (config.security?.mode !== "tls") throw new CliError("plaintext_network", "this network is not encrypted, so this machine cannot fetch code from its hub\nnext: install the hub's cafe release on this machine, then cafe daemon restart");
  const rootHostId = config.security.tls?.rootHostId;
  if (!rootHostId) throw new CliError("no_hub_pin", "this machine has not joined its hub with an invitation, so it cannot verify the hub\nnext: cafe host invite on the hub, then the cafe connect it prints here");
  if (!config.root) throw new CliError("no_hub_address", "this machine does not know its hub's address\nnext: cafe root set <hub-host:port>");
  const files = tlsPaths(home, config.host);
  for (const f of [files.caPath, files.leafCertPath, files.leafKeyPath]) {
    if (!existsSync(f)) throw new CliError("no_hub_pin", `this machine's network certificate is missing (${f})\nnext: cafe host invite on the hub, then the cafe connect it prints here`);
  }
  const ca = readFileSync(files.caPath, "utf8");
  const address = await tlsAddressOf(config.root, { ca });
  return { address, rootHostId, tls: { ca, cert: readFileSync(files.leafCertPath, "utf8"), key: readFileSync(files.leafKeyPath, "utf8") } };
}

type Hub = Awaited<ReturnType<typeof hubConnection>>;

/** One GET to the hub over its TLS port, verified as the pinned hub, with this Home's certificate. */
function hubGet(hub: Hub, path: string, onBody: (status: number, chunk: Buffer) => void): Promise<number> {
  const port = Number(/:(\d+)$/.exec(hub.address)?.[1] ?? 4778);
  const host = hub.address.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return new Promise((resolve, reject) => {
    const req = request({ host, port, path, method: "GET", agent: false, ...hub.tls, checkServerIdentity: pinnedServerIdentity(hub.rootHostId), timeout: 30_000 }, (res) => {
      const status = res.statusCode ?? 0;
      res.on("data", (chunk: Buffer) => {
        try { onBody(status, chunk); } catch (error) { req.destroy(error as Error); }
      });
      res.on("end", () => resolve(status));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("the hub did not answer in 30 s")));
    req.on("error", reject);
    req.end();
  });
}

/** The hub's release, with each refusal turned into the step that fixes it. */
export async function readHubRelease(hub: Hub): Promise<HubRelease> {
  const chunks: Buffer[] = [];
  const status = await hubGet(hub, "/api/release", (_s, c) => {
    chunks.push(c);
    if (chunks.reduce((n, b) => n + b.length, 0) > 64 * 1024) throw new Error("the hub's release answer is too large");
  });
  const text = Buffer.concat(chunks).toString("utf8");
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON: handled by status */ }
  if (status === 404) throw new CliError("hub_too_old", "the hub runs a release from before protocol 10, which cannot hand out its release\nnext: upgrade the hub first");
  if (status === 403 && body.error === "host_revoked") throw new CliError("host_revoked", `${String(body.message ?? "this machine was removed from the network")}\nnext: on the hub, cafe host invite --replace <this machine>, then run the command it prints here`);
  if (status === 403) throw new CliError("host_auth_required", `the hub does not recognise this machine's certificate (${String(body.message ?? body.error ?? "refused")})\nnext: cafe host invite on the hub, then the cafe connect it prints here`);
  if (status !== 200) throw new CliError(String(body.error ?? "hub_refused"), `${String(body.message ?? `the hub answered HTTP ${status}`)}\nnext: try again later (cafe update follow)`);
  const ok = typeof body.version === "string" && typeof body.protocolVersion === "number" && Number.isInteger(body.bytes) && typeof body.sha256 === "string" && /^[0-9a-f]{64}$/.test(body.sha256 as string);
  if (!ok || (body.bytes as number) <= 0 || (body.bytes as number) > MAX_RELEASE_BYTES) throw new CliError("hub_refused", "the hub's release answer is malformed");
  return { version: body.version as string, protocolVersion: body.protocolVersion as number, bytes: body.bytes as number, sha256: body.sha256 as string };
}

/**
 * Round 171 (#27): `cafe update follow` — install the release this machine's hub runs. A child runs its
 * hub's release; the hub decides it, a person on the child only asks for it. Over the authenticated
 * TLS link (the CA pin plus the pinned hub Host ID; this Home's enrolled certificate), never over
 * plaintext. The existing updater does the rest: drain, stop, back up, switch, health check and the
 * forward-only fallback. `running` is the version this Home's daemon runs (or this cafe's).
 */
export async function followHub(home: string, running: string, opts: { hub?: Hub; expectedEndpoint?: string } = {}): Promise<FollowResult> {
  const hub = opts.hub ?? await hubConnection(home);
  const release = await readHubRelease(hub);
  if (release.protocolVersion < PROTOCOL_VERSION) {
    throw new CliError("hub_older", `the hub runs cafe ${release.version} (protocol ${release.protocolVersion}), older than this machine's (protocol ${PROTOCOL_VERSION})\nnext: upgrade the hub; this machine then follows it`);
  }
  if (release.version === running) return { followed: false, reason: "current", release, running };
  const scratch = createMaintenanceScratch(home, "cafe-follow-");
  try {
    const file = join(scratch, "release.tgz");
    const parts: Buffer[] = [];
    let size = 0;
    const status = await hubGet(hub, "/api/release.tgz", (s, c) => {
      if (s !== 200) return;
      size += c.length;
      if (size > release.bytes) throw new Error("the hub sent more bytes than it announced");
      parts.push(c);
    });
    if (status !== 200) throw new CliError("hub_refused", `the hub answered HTTP ${status} for its release\nnext: try again later (cafe update follow)`);
    const bytes = Buffer.concat(parts);
    if (bytes.length !== release.bytes || createHash("sha256").update(bytes).digest("hex") !== release.sha256) {
      throw new CliError("checksum_mismatch", "the release the hub sent does not match what it announced (it may have restarted meanwhile)\nnext: cafe update follow");
    }
    writeFileSync(file, bytes, { mode: 0o400 });
    const result = await applyUpdate({ home, file, sha256: release.sha256, protocol: release.protocolVersion, action: "follow", ...(opts.expectedEndpoint ? { expectedEndpoint: opts.expectedEndpoint } : {}) });
    return { followed: true, release, result };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
