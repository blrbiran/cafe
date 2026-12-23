/**
 * Cafe TLS certificates (v4-6 #61): a Root-generated CA signs one leaf per Daemon.
 *
 * `node-forge` is an **optional** dependency: only the Root generates the CA, and a Daemon only
 * needs forge when it first issues its own leaf. `CafeClient` and `server.ts` use Node's built-in
 * `node:tls` / `node:https` — forge never runs on the hot path.
 */
import { X509Certificate, createHash, createPublicKey, createSign, createVerify } from "node:crypto";
import { networkInterfaces } from "node:os";
import { isHostId } from "@cafe/protocol/names";
import { isIP } from "node:net";
import { checkServerIdentity, type PeerCertificate } from "node:tls";

export interface CertPair {
  /** PEM certificate. */
  cert: string;
  /** PEM private key (never leaves the machine that owns it). */
  key: string;
  /** `X509Certificate.fingerprint256` of `cert`, e.g. `3A:1F:…`. */
  fingerprint256: string;
}

/** SHA-256 fingerprint of a PEM certificate, in the `AA:BB:…` form Node's TLS uses. */
export function fingerprintOf(certPem: string): string {
  return new X509Certificate(certPem).fingerprint256;
}

/**
 * The certificate's public key as SPKI PEM, or "" for input that is not a certificate. This is what
 * a renewal carries so the leaf keeps its identity: the key is what a peer's pin names, and it
 * outlives any single certificate.
 */
export function publicKeyOf(certPem: string | undefined): string | undefined {
  if (!certPem) return undefined;
  try {
    return new X509Certificate(certPem).publicKey.export({ type: "spki", format: "pem" }).toString();
  } catch {
    return undefined;
  }
}

/**
 * The stable identity of a leaf: SHA-256 over its SPKI, in Node's `AA:BB:…` form. A renewal keeps
 * this value; the certificate fingerprint changes. The Host binding recorded at enrolment names this,
 * so rotation is invisible to a peer that already trusts the Host.
 */
export function keyFingerprintOf(certPem: string): string {
  return spkiFingerprint(new X509Certificate(certPem).publicKey.export({ type: "spki", format: "der" }));
}

/** Stable SPKI fingerprint for a public key PEM submitted during Host enrollment. */
export function keyFingerprintOfPublicKey(publicKeyPem: string): string {
  return spkiFingerprint(createPublicKey(publicKeyPem).export({ type: "spki", format: "der" }));
}

/** What a Host signs to renew an expired/expiring leaf without a new invitation. */
export function hostRenewalPayload(hostId: string, nonce: string): Buffer {
  return Buffer.from(`cafe-host-renew:v1:${hostId}:${nonce}`, "utf8");
}

export function signHostRenewal(privateKeyPem: string, hostId: string, nonce: string): string {
  return createSign("sha256").update(hostRenewalPayload(hostId, nonce)).sign(privateKeyPem, "hex");
}

export function verifyHostRenewal(publicKeyPem: string, hostId: string, nonce: string, signatureHex: string): boolean {
  try {
    return createVerify("sha256").update(hostRenewalPayload(hostId, nonce)).verify(publicKeyPem, signatureHex, "hex");
  } catch {
    return false;
  }
}

function spkiFingerprint(spkiDer: Buffer): string {
  return createHash("sha256").update(spkiDer).digest("hex").toUpperCase().match(/.{1,2}/g)!.join(":");
}

type Forge = typeof import("node-forge");
/** A forge public key (`pki.rsa.setPublicKey(...)` / `pki.publicKeyFromPem(...)`). */
type ForgeKey = ReturnType<Forge["pki"]["publicKeyFromPem"]>;

async function forge(): Promise<Forge> {
  try {
    const mod = (await import("node-forge" as string)) as Forge & { default?: Forge };
    // CJS interop: under plain Node the namespace's `default` is forge; under vitest it is already
    // flattened onto the namespace.
    return mod.default ?? mod;
  } catch {
    throw new Error("node-forge is required to generate TLS certificates; install it with `npm install node-forge`");
  }
}

/** A CN is not an identity in TLS, but it keeps `cafe root show` readable. */
const CA_CN = "cafe Root CA";
const LEAF_CN = "cafe daemon";

/** Generate the child-owned private key used for Host enrollment; only its SPKI goes to the Root. */
export async function generateHostKeyPair(): Promise<{ privateKey: string; publicKey: string }> {
  const { pki } = await forge();
  const keys = pki.rsa.generateKeyPair(2048);
  return {
    privateKey: pki.privateKeyToPem(keys.privateKey),
    publicKey: pki.publicKeyToPem(keys.publicKey),
  };
}

/**
 * A Root CA: RSA-2048, ~10-year validity, `basicConstraints.cA`. The private key stays on the
 * Root (`CAFE_HOME/tls/ca.key`, mode 0600) and is never distributed.
 */
export async function generateCa(): Promise<CertPair> {
  const { pki, md } = await forge();
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = randomSerial();
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 3650 * 86_400_000);
  const attrs = [{ name: "commonName", value: CA_CN }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: "basicConstraints", cA: true },
    { name: "keyUsage", keyCertSign: true, cRLSign: true, digitalSignature: true },
    { name: "subjectKeyIdentifier" },
  ]);
  cert.sign(keys.privateKey, md.sha256.create());
  const certPem = pki.certificateToPem(cert);
  return { cert: certPem, key: pki.privateKeyToPem(keys.privateKey), fingerprint256: fingerprintOf(certPem) };
}

export function randomSerial(): string {
  // A positive hex integer, written as forge writes it: the bytes as given. DER wants the minimal
  // encoding, so the first byte must have its top bit clear (else negative) and must not be 0x00
  // (else a needless leading zero: OpenSSL refuses it as "illegal padding", which failed 1 issue in
  // 256, Round 173). 0x40–0x7f for the first byte; 62 random bits in all.
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  bytes[0] = ((bytes[0] ?? 0) & 0x3f) | 0x40;
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isIp(name: string): boolean {
  return isIP(name) !== 0;
}

/**
 * Every non-internal IPv4 address of this machine, in interface order (#91). A machine on an office
 * LAN and a VPN (or a Docker bridge) is dialled on any of them; a leaf naming only the first one
 * failed the others with "IP address mismatch". IPv6 is left out: Daemons dial IPv4 addresses.
 */
export function localAddresses(ifaces: ReturnType<typeof networkInterfaces> = networkInterfaces()): string[] {
  const out: string[] = [];
  for (const list of Object.values(ifaces)) {
    for (const ni of list ?? []) if (ni.family === "IPv4" && !ni.internal && !out.includes(ni.address)) out.push(ni.address);
  }
  return out;
}

export const SAN_REQUIREMENT = "certificate names must be DNS names or IPv4/IPv6 addresses without a port or zone";

/** Validate literal certificate names; a scoped IPv6 address is not encodable as a SAN. */
export function validSanName(input: string): boolean {
  const name = input.trim();
  if (name.includes("%")) return false;
  if (isIP(name)) return true;
  if (/^\d+(?:\.\d+){3}\.?$/.test(name)) return false;
  const bare = name.replace(/\.$/, "");
  return bare.length > 0 && bare.length <= 253 && bare.split(".").every((label) => /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i.test(label));
}

/**
 * The leaf SAN list. Includes the hostname, its `advertise` address, every local IP, any names a
 * person added (`security.tls.sans`), and loopback. IPs must be included: a DNS-only SAN fails a
 * connection to `127.0.0.1` with `ERR_TLS_CERT_ALTNAME_INVALID` (measured in the spec).
 */
export function sanList(input: { host: string; advertise?: string; lan?: string | string[]; extra?: string[] }): string[] {
  const out: string[] = [];
  const add = (v: string | undefined) => {
    // `advertise` may be `host:port`; a bracketed IPv6 address keeps its colons.
    const raw = v?.trim() ?? "";
    const name = (raw.startsWith("[") ? raw.slice(1, raw.indexOf("]")) : /^[^:]+:\d+$/.test(raw) ? raw.split(":")[0] : raw).trim();
    if (name && !out.includes(name)) out.push(name);
  };
  add(input.host);
  add(input.advertise);
  for (const lan of Array.isArray(input.lan) ? input.lan : [input.lan]) add(lan);
  for (const extra of input.extra ?? []) add(extra);
  add("127.0.0.1");
  add("localhost");
  return out;
}

/** The names in `names` that `certPem` does not carry as a SAN entry (#91: doctor names them). */
export function missingSans(certPem: string, names: string[]): string[] {
  const cert = new X509Certificate(certPem);
  return names.filter((n) => !coversName(cert, n));
}

/**
 * Does `certPem` carry a SAN entry for exactly `name`? A substring test is wrong: `IP Address:127.0.0.1`
 * is a prefix of `IP Address:127.0.0.10` and `DNS:desk` of `DNS:desk.example`, so an address change
 * would keep the stale leaf and every connection to the new name would fail closed with
 * `ERR_TLS_CERT_ALTNAME_INVALID`.
 */
export function sanCovers(certPem: string, name: string): boolean {
  return coversName(new X509Certificate(certPem), name);
}

/** Test an explicit SAN with Node; CN fallback and wildcard matching do not count. */
function coversName(cert: X509Certificate, name: string): boolean {
  return isIP(name) ? cert.checkIP(name) !== undefined
    : cert.checkHost(name, { subject: "never", wildcards: false }) !== undefined;
}

/**
 * Did `caPem` issue `leafPem`? A leaf from another CA fails every peer's verification (fail-closed),
 * and `ensureLeaf` used to keep it because only SANs and expiry were compared — a Host that booted on
 * a temporary local CA and later enrolled the real one never recovered, even across restarts.
 */
export function issuedBy(caPem: string, leafPem: string): boolean {
  try {
    const leaf = new X509Certificate(leafPem);
    const ca = new X509Certificate(caPem);
    return leaf.checkIssued(ca) && leaf.verify(ca.publicKey);
  } catch {
    return false;
  }
}

/**
 * Issue one Daemon leaf: RSA-2048 (node-forge 1.x has no EC key generation — see the spec's honest
 * boundaries), 90-day validity by default, signed by the CA. SANs are DNS and IP entries as the
 * names require.
 *
 * `key` is the leaf's existing private key (PEM) or public key (SPKI PEM) when a **renewal** must
 * keep its identity: a fresh key would change the key fingerprint bound at enrolment, and every
 * peer would refuse the renewed leaf — fail-closed, so only re-enrolment rescues it (v4-6 §5 A/B). With no `key`, this is a first issuance and a new key pair is generated.
 *
 * RSA costs ~23% more handshake CPU than ECDSA P-256 (spec §2), which is paid once per connection
 * and per reconnect; cafe keeps one long-lived WebSocket, so steady-state cost is unchanged.
 */
export async function issueLeaf(ca: CertPair, sans: string[], days = 90, key?: string): Promise<CertPair> {
  return issueSignedLeaf(ca, sans, days, key);
}

/** Issue a dual-use certificate that carries the Host ID as a URI SAN. */
export async function issueHostLeaf(ca: CertPair, sans: string[], hostId: string, key?: string): Promise<CertPair> {
  if (!isHostId(hostId)) throw new Error("hostId must be a ULID");
  return issueSignedLeaf(ca, sans, 90, key, hostId);
}

/**
 * Round 171: the one server-certificate check for reaching a pinned Host (the Root, a peer): the
 * name against the certificate (on top of the CA the connection already trusts), then its Host ID.
 * `then` adds a caller's own check (the current binding) once the identity holds. Used by the Host
 * links, enrolment renewal and `cafe update follow`.
 */
export function pinnedServerIdentity(
  expected: string,
  opts: { error?: (message: string) => Error; then?: (certificate: X509Certificate) => Error | undefined } = {},
): (name: string, peer: PeerCertificate) => Error | undefined {
  const fail = opts.error ?? ((message: string) => new Error(message));
  return (name, peer) => {
    const error = checkServerIdentity(name, peer);
    if (error) return error;
    const certificate = new X509Certificate(peer.raw);
    if (hostIdFromCertificate(certificate.toString()) !== expected) return fail("TLS server is not the pinned Host (its certificate has a different Host ID)");
    return opts.then?.(certificate);
  };
}

/** Return the signed Cafe Host ID URI SAN, or undefined for legacy/non-Host certificates. */
export function hostIdFromCertificate(certPem: string): string | undefined {
  try {
    const entries = (new X509Certificate(certPem).subjectAltName ?? "").split(/,\s*/);
    const prefix = "URI:spiffe://cafe/host/";
    const ids = entries.filter((entry) => entry.startsWith(prefix)).map((entry) => entry.slice(prefix.length));
    return ids.length === 1 && isHostId(ids[0]!) ? ids[0] : undefined;
  } catch {
    return undefined;
  }
}

async function issueSignedLeaf(ca: CertPair, sans: string[], days: number, key?: string, hostId?: string): Promise<CertPair> {
  const { pki, md } = await forge();
  const caCert = pki.certificateFromPem(ca.cert);
  const caKey = pki.privateKeyFromPem(ca.key);
  // A private key is re-used as-is; a public key (SPKI) only signs the certificate, so the caller
  // keeps the private half. No key at all means first issuance.
  let publicKey: ForgeKey;
  let privateKeyPem: string;
  if (key?.includes("PRIVATE KEY")) {
    const priv = pki.privateKeyFromPem(key);
    publicKey = pki.rsa.setPublicKey(priv.n, priv.e);
    privateKeyPem = key;
  } else if (key) {
    publicKey = pki.publicKeyFromPem(key);
    privateKeyPem = "";
  } else {
    const keys = pki.rsa.generateKeyPair(2048);
    publicKey = keys.publicKey;
    privateKeyPem = pki.privateKeyToPem(keys.privateKey);
  }
  const cert = pki.createCertificate();
  cert.publicKey = publicKey;
  cert.serialNumber = randomSerial();
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + days * 86_400_000);
  cert.setSubject([{ name: "commonName", value: sans[0] ?? LEAF_CN }]);
  cert.setIssuer(caCert.subject.attributes);
  cert.setExtensions([
    { name: "basicConstraints", cA: false },
    { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
    { name: "extKeyUsage", serverAuth: true, ...(hostId ? { clientAuth: true } : {}) },
    {
      name: "subjectAltName",
      altNames: [
        ...sans.map((value) => (isIp(value) ? { type: 7, ip: value } : { type: 2, value })),
        ...(hostId ? [{ type: 6, value: `spiffe://cafe/host/${hostId}` }] : []),
      ],
    },
  ]);
  cert.sign(caKey, md.sha256.create());
  const certPem = pki.certificateToPem(cert);
  return { cert: certPem, key: privateKeyPem, fingerprint256: fingerprintOf(certPem) };
}