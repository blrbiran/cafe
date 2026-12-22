/**
 * TLS trust bootstrap (v4-6 §3.3).
 *
 * `caFingerprint` authenticates the **trust anchor**. It is set once at enrolment
 * (`cafe connect --ca-fingerprint`); after that, only certificates issued by that CA are accepted.
 * The per-peer check is the Host ID + key fingerprint binding recorded at enrolment (the Daemon's
 * `linkOptions`), not a leaf pin: Round 94 (#319 v10 B2) removed the address-keyed TOFU leaf pin.
 *
 * Pure functions here; file I/O lives with the daemon. Keeping this module free of `node:fs` makes
 * the policy testable without a certificate on disk.
 */
export type SecurityMode = "tls" | "plaintext";

export interface TlsConfig {
  mode: SecurityMode;
  /** Port the TLS listener binds (plaintext stays on the main port for the Web UI/loopback). */
  port: number;
  /** CA certificate path. */
  ca?: string;
  /** TOFU pin for the CA, set by `cafe connect --ca-fingerprint`. */
  caFingerprint?: string;
  /** Stable Root Host ID pinned at enrollment. */
  rootHostId?: string;
}

/** The default TLS port; plaintext stays on 4777 (DEFAULT_PORT). */
export const DEFAULT_TLS_PORT = 4778;

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

/** Read the `security:` block from a parsed config. Never throws on malformed input. */
export function readTlsConfig(raw: unknown): TlsConfig {
  const security = asRecord(asRecord(raw).security);
  const tls = asRecord(security.tls);
  const mode: SecurityMode = security.mode === "plaintext" ? "plaintext" : "tls";
  const port = typeof tls.port === "number" && Number.isInteger(tls.port) && tls.port >= 0 ? tls.port : DEFAULT_TLS_PORT;
  return {
    mode,
    port,
    ...(typeof tls.ca === "string" && tls.ca ? { ca: tls.ca } : {}),
    ...(typeof tls.caFingerprint === "string" && tls.caFingerprint ? { caFingerprint: tls.caFingerprint } : {}),
    ...(typeof tls.rootHostId === "string" && tls.rootHostId ? { rootHostId: tls.rootHostId } : {}),
  };
}

/**
 * Normalise a fingerprint to the `AA:BB:…` uppercase form Node prints. Accepts a bare hex string,
 * a colon form in any case, or a `sha256:` label in front. Returns "" for input that is not a
 * plausible fingerprint, so comparison can never accidentally succeed on garbage.
 */
export function normalizeFingerprint(raw: string): string {
  const stripped = raw.trim().replace(/^sha256:/i, "").replace(/[^0-9a-f]/gi, "").toUpperCase();
  if (!stripped) return "";
  return stripped.match(/.{1,2}/g)!.join(":");
}

export function parseCaFingerprint(raw: string): string | undefined {
  const value = raw.trim().replace(/^sha256:/i, "");
  return /^(?:[0-9a-f]{64}|(?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/i.test(value) ? normalizeFingerprint(value) : undefined;
}

const same = (a: string, b: string) => normalizeFingerprint(a) === normalizeFingerprint(b) && normalizeFingerprint(a) !== "";

export interface EnrollResult {
  ok: boolean;
  firstSeen?: boolean;
  reason?: string;
}

/**
 * Check the CA's fingerprint against the expected pin. No pin means trust-on-first-use: the caller
 * stores the returned fingerprint. Once a pin exists a mismatch is refused, never warned about.
 */
export function enrollFingerprint(seen: string, expected?: string): EnrollResult {
  if (!expected) return { ok: true, firstSeen: true };
  if (same(seen, expected)) return { ok: true, firstSeen: false };
  return { ok: false, reason: `CA fingerprint mismatch: expected ${normalizeFingerprint(expected)}, got ${normalizeFingerprint(seen)}` };
}
