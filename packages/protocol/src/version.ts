// Dependency-free constants, so the web UI can import them without pulling in zod.
/**
 * One protocol per network (Round 169): every change the other side of a connection can observe
 * bumps it, and every connection (Host link, CLI/Web request, agent client) is refused on another one.
 * There is no feature negotiation inside a protocol.
 */
export const PROTOCOL_VERSION = 14;

/*
 * The cross-version contract (Round 171, #27; docs/superpowers/specs/2026-12-21-cafe-hub-release-follow-design.md
 * §3.3, and Round 172's 2026-12-21-cafe-in-place-handover-design.md §3.10). One protocol per network still
 * holds; these are the only things an OLDER cafe relies on in a NEWER one (and, for 7–8, the reverse within
 * one handover). Change them only together with a bootstrap note. tests/release-contract.test.ts pins them.
 *   1. JSON-RPC over `/ws`: method `initialize`; `token` and `protocolVersion` read from the raw hello
 *      before its schema; a refusal is error code `protocol_mismatch` (after the token check).
 *   2. Hub, TLS listener, enrolled client certificate: GET /api/release → { version, protocolVersion,
 *      bytes, sha256 }; GET /api/release.tgz → those bytes, an npm-style tarball (package/…).
 *   3. The staged release: `cafe --version`, `cafe protocol-version`, `cafe schema-version` (one line
 *      each); GET /api/health { version, pid, homeId }; GET /api/snapshot 200; POST /api/drain and its
 *      reply; POST /api/shutdown honouring x-cafe-expected-*; the job argv
 *      `<node> <current>/bin/cafe.js daemon run` (kept for a Round 171 updater's first hop).
 *   4. The Home: `current` → releases/<version>; releases/<v>/package.json `cafe.protocol` and (Round 172)
 *      `cafe.handover: 1`; update.json { current, lastGood, previousGood, pending, followed, hold, trial,
 *      log[] (action apply | rollback | follow | trial) }; the sidecar locks daemon-lease.db,
 *      maintenance-lock.db and daemon.lock; `CAFE_HOME` or ~/.cafe.
 *   5. The Home links: extension/cafe.js, extension/package.json, skill.
 *   6. TLS: the CA pin, the Host ID encoding `hostIdFromCertificate` reads, client-certificate enrolment.
 *   7. Round 172, the handover: a daemon writes update.json `trial` { to, from, fromBin, fromSchema, pid,
 *      reason, phase, at, backup?, options } last, keeps `daemon.lock` (its PID), and `execve`s
 *      `<node> <execArgv> releases/<to>/bin/cafe.js daemon run <options>` in the same process.
 *   8. A release declaring `cafe.handover: 1` has a launcher that runs `trial.to` in that PID, and a
 *      `daemon run` that takes over a `daemon.lock` holding its own PID, settles or promotes the trial,
 *      and on failure `execve`s `trial.fromBin daemon run <options>`.
 *   9. Round 187: an agent hello may say `replacesItself: true` (read from the raw hello); a daemon's
 *      refusal of an agent on its own machine carries `issues.protocolVersion`, its protocol number.
 */
export const DEFAULT_PORT = 4777;

export const PROTOCOL_UPGRADE_GUIDE = "docs/guides/operations.md#upgrading-across-protocol-versions";

/**
 * `0.2.0+3f9a1c2e` → `0.2.0`. Build metadata names one build of a version (a release a hub built from
 * its checkout, Round 171); it never orders releases and never makes two machines "mixed".
 */
export function releaseVersion(version: string): string {
  return version.split("+", 1)[0]!;
}

/** Order two versions: major.minor.patch as numbers, a prerelease before its release, build metadata ignored. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core, pre] = releaseVersion(v).split(/-(.*)/s, 2) as [string, string | undefined];
    return { nums: core.split(".").map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === undefined) return 1;
  if (y.pre === undefined) return -1;
  // semver §11: dot-separated identifiers, numbers numerically and before words (code review M7).
  const pa = x.pre.split(".");
  const pb = y.pre.split(".");
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if (pa[i] === undefined) return -1;
    if (pb[i] === undefined) return 1;
    const na = /^\d+$/.test(pa[i]!) ? Number(pa[i]) : undefined;
    const nb = /^\d+$/.test(pb[i]!) ? Number(pb[i]) : undefined;
    if (na !== undefined && nb !== undefined) { if (na !== nb) return na - nb; continue; }
    if (na !== undefined) return -1;
    if (nb !== undefined) return 1;
    if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
  }
  return 0;
}

/**
 * Round 172: set in the environment of a failed trial's fallback `execve` (its PID). The launcher's
 * rule 1 and `decideTrial` must not send that process back into the trial, even if the record could not
 * be cleared (code review I2). Deleted at every `daemon run` start, so a later handover never sees it.
 */
export const TRIAL_DONE_ENV = "CAFE_TRIAL_DONE";

/** A release as the "which one runs" rule sees it: its version string and the protocol it speaks. */
export type ReleaseRef = { version: string; protocol: number };

/**
 * Round 172 (#27 A2): should `candidate` run instead of `own`? The one rule both the launcher (this
 * Home's `current` vs this install) and a child's follow trigger (its hub's release vs what it runs)
 * use, so they cannot disagree and a follow is never undone by the next start (no loop): never an older
 * protocol or version, never the same version; a newer version or protocol wins. Another build of the
 * same version (`0.2.0+ab12cd34` vs `0.2.0`) wins only with `builds`: where the hub decides (a follow,
 * and a launcher whose `current` was followed), never over a hub's or a developer's own install.
 */
export function preferRelease(candidate: ReleaseRef, own: ReleaseRef, opts: { builds?: boolean } = {}): boolean {
  if (candidate.protocol < own.protocol || candidate.version === own.version) return false;
  if (candidate.protocol > own.protocol) return true;
  const order = compareVersions(candidate.version, own.version);
  return order > 0 || (order === 0 && !!opts.builds);
}

/** Distinct cafe versions among online Daemons; more than one means the network runs mixed releases. */
export function onlineVersions(daemons: { online: boolean; version?: string }[]): string[] {
  return [...new Set(daemons.filter((d) => d.online).map((d) => (d.version ? releaseVersion(d.version) : "?")))].sort();
}
