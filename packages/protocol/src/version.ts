// Dependency-free constants, so the web UI can import them without pulling in zod.
/**
 * One protocol per network (Round 169): every change the other side of a connection can observe
 * bumps it, and every connection (Host link, CLI/Web request, agent client) is refused on another one.
 * There is no feature negotiation inside a protocol.
 */
export const PROTOCOL_VERSION = 9;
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
  return x.pre < y.pre ? -1 : 1;
}

/** Distinct cafe versions among online Daemons; more than one means the network runs mixed releases. */
export function onlineVersions(daemons: { online: boolean; version?: string }[]): string[] {
  return [...new Set(daemons.filter((d) => d.online).map((d) => (d.version ? releaseVersion(d.version) : "?")))].sort();
}
