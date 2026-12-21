import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { request } from "node:https";
import { pinnedServerIdentity } from "../tls/certs.ts";

/** What the hub says it runs (`GET /api/release`, the cross-version contract in version.ts). */
export type HubRelease = { version: string; protocolVersion: number; bytes: number; sha256: string };

/** How to reach the hub over TLS: its TLS address, its pinned Host ID, this Home's CA and certificate. */
export type HubConnection = { address: string; rootHostId: string; tls: { ca: string; cert: string; key: string } };

/** A release is at most this big; a bigger answer is refused before it fills the disk. */
const MAX_RELEASE_BYTES = 64 * 1024 * 1024;

/**
 * A refusal with the step that fixes it. `transient`: retrying later may succeed (the hub unreachable,
 * busy building, restarted between the two requests); otherwise the same release fails the same way.
 */
export class HubError extends Error {
  readonly code: string;
  readonly transient: boolean;
  constructor(code: string, message: string, transient: boolean) {
    super(message);
    this.code = code;
    this.transient = transient;
  }
}

/** One GET to the hub over its TLS port, verified as the pinned hub, with this Home's certificate. */
function hubGet(hub: HubConnection, path: string, onBody: (status: number, chunk: Buffer) => void): Promise<number> {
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
  }).catch((error: unknown) => {
    if (error instanceof HubError) throw error;
    throw new HubError("hub_unreachable", `could not reach the hub: ${(error as Error).message}`, true);
  }) as Promise<number>;
}

/** The hub's release, with each refusal turned into the step that fixes it (Round 171 texts). */
export async function readHubRelease(hub: HubConnection): Promise<HubRelease> {
  const chunks: Buffer[] = [];
  let size = 0;
  const status = await hubGet(hub, "/api/release", (_s, c) => {
    size += c.length;
    if (size > 64 * 1024) throw new HubError("hub_refused", "the hub's release answer is too large", false);
    chunks.push(c);
  });
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>; } catch { /* not JSON: handled by status */ }
  if (status === 404) throw new HubError("hub_too_old", "the hub runs a release from before protocol 10, which cannot hand out its release\nnext: upgrade the hub first", false);
  if (status === 403 && body.error === "host_revoked") throw new HubError("host_revoked", `${String(body.message ?? "this machine was removed from the network")}\nnext: on the hub, cafe host invite --replace <this machine>, then run the command it prints here`, false);
  if (status === 403) throw new HubError("host_auth_required", `the hub does not recognise this machine's certificate (${String(body.message ?? body.error ?? "refused")})\nnext: cafe host invite on the hub, then the cafe connect it prints here`, false);
  if (status !== 200) throw new HubError(String(body.error ?? "hub_refused"), `${String(body.message ?? `the hub answered HTTP ${status}`)}`, status >= 500);
  const ok = typeof body.version === "string" && typeof body.protocolVersion === "number" && Number.isInteger(body.bytes) && typeof body.sha256 === "string" && /^[0-9a-f]{64}$/.test(body.sha256 as string);
  if (!ok || (body.bytes as number) <= 0 || (body.bytes as number) > MAX_RELEASE_BYTES) throw new HubError("hub_refused", "the hub's release answer is malformed", false);
  return { version: body.version as string, protocolVersion: body.protocolVersion as number, bytes: body.bytes as number, sha256: body.sha256 as string };
}

/** Download the release the hub announced into `file` (size and SHA-256 checked). */
export async function fetchHubRelease(hub: HubConnection, release: HubRelease, file: string): Promise<void> {
  const parts: Buffer[] = [];
  let size = 0;
  const status = await hubGet(hub, "/api/release.tgz", (s, c) => {
    if (s !== 200) return;
    size += c.length;
    if (size > release.bytes) throw new HubError("checksum_mismatch", "the hub sent more bytes than it announced", true);
    parts.push(c);
  });
  if (status !== 200) throw new HubError("hub_refused", `the hub answered HTTP ${status} for its release`, status >= 500);
  const bytes = Buffer.concat(parts);
  if (bytes.length !== release.bytes || createHash("sha256").update(bytes).digest("hex") !== release.sha256) {
    // The hub may have restarted on another release between the two requests: try again later.
    throw new HubError("checksum_mismatch", "the release the hub sent does not match what it announced (it may have restarted meanwhile)", true);
  }
  writeFileSync(file, bytes, { mode: 0o400 });
}
