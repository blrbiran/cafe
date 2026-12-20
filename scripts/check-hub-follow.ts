/**
 * Round 171 (#27): a child follows its hub across a protocol change, end to end, on real releases.
 *
 *   node scripts/check-hub-follow.ts [--keep]
 *
 * 1. Build release R (this checkout, stamped) and make R+1 and R+2 from it (the protocol constant and
 *    `cafe.protocol` raised; R+2 also cannot start its daemon). The hub serves R+1/R+2 from a release
 *    tree; the checkout path is covered by tests/release-route.test.ts.
 * 2. A TLS hub on R+1 invites a child on R (two scratch Homes, scratch HOME, no service job).
 * 3. The child is refused for its protocol; `cafe update follow` on the child installs R+1.
 * 4. The child reconnects; its R `cafe` runs R+1 through the launcher; its extension link points into
 *    R+1; a question from the hub reaches a `cafe serve --exec` agent on the child.
 * 5. The hub moves to R+2, whose daemon cannot start on the child: the child's follow fails, falls back
 *    to R+1 (its last good release), and the CLI keeps working.
 *
 * Scratch only: never ~/.cafe, never a launchd/systemd job. Spends no model calls.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "cafe-hub-follow-"));
const keep = process.argv.includes("--keep");
const kids: ChildProcess[] = [];
let failures = 0;

function check(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${(error as Error).message}`);
  }
}
function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

/** A release one or two protocols ahead of `base`, made by raising the constant in its bundles. */
function bumped(base: string, dir: string, step: number, opts: { cannotStart?: boolean } = {}): string {
  cpSync(base, dir, { recursive: true });
  const from = JSON.parse(readFileSync(join(base, "package.json"), "utf8")) as { version: string; cafe: { protocol: number } };
  const to = from.cafe.protocol + step;
  for (const f of ["dist/cli.js", "dist/launch.js", "dist/pi-extension.js"]) {
    const path = join(dir, f);
    const text = readFileSync(path, "utf8");
    assert(text.includes(`PROTOCOL_VERSION = ${from.cafe.protocol};`), `${f} has no protocol constant to raise`);
    writeFileSync(path, text.replace(`PROTOCOL_VERSION = ${from.cafe.protocol};`, `PROTOCOL_VERSION = ${to};`));
  }
  if (opts.cannotStart) {
    // Only on the child's Home: the hub must run (and serve) this release.
    const cli = join(dir, "dist/cli.js");
    const text = readFileSync(cli, "utf8");
    const at = text.startsWith("#!") ? text.indexOf("\n") + 1 : 0;
    const guard = `if (process.argv.includes("run") && /[\\\\/]child$/.test(process.env.CAFE_HOME ?? "")) { process.stderr.write("this test release cannot start here\\n"); process.exit(3); }\n`;
    writeFileSync(cli, text.slice(0, at) + guard + text.slice(at));
  }
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, any>;
  pkg.version = `${from.version.split("+")[0]}+p${to}test`;
  pkg.cafe = { protocol: to };
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  return dir;
}

async function main(): Promise<void> {
  console.log(`work: ${work}`);
  const r = join(work, "r");
  execFileSync(process.execPath, [join(repo, "scripts/build-release.mjs"), "--build-id", "--out", r], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
  const r1 = bumped(r, join(work, "r1"), 1);
  const r2 = bumped(r, join(work, "r2"), 2, { cannotStart: true });
  const version = (dir: string) => (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { version: string }).version;

  const userHome = join(work, "user");
  mkdirSync(userHome);
  const homes = { hub: join(work, "hub"), child: join(work, "child") };
  const base: Record<string, string | undefined> = { ...process.env, HOME: userHome, CAFE_SERVICE_ACCOUNT_HOME: userHome };
  delete base.CAFE_DAEMON;
  delete base.CAFE_TOKEN;
  const env = (home: string) => ({ ...base, CAFE_HOME: home });
  const cafe = (bin: string, home: string, ...args: string[]) =>
    execFileSync(process.execPath, [join(bin, "bin/cafe.js"), ...args], { env: env(home), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
  const tryCafe = (bin: string, home: string, ...args: string[]) => {
    try { return { ok: true, out: cafe(bin, home, ...args) }; } catch (e) { const x = e as { stdout?: string; stderr?: string }; return { ok: false, out: `${x.stdout ?? ""}${x.stderr ?? ""}` }; }
  };
  for (const home of Object.values(homes)) {
    mkdirSync(home);
    const [port, tls] = [await freePort(), await freePort()];
    writeFileSync(join(home, "config.yml"), `port: ${port}\nadvertise: 127.0.0.1\nsecurity:\n  mode: tls\n  tls:\n    port: ${tls}\n`);
  }

  // 2. The hub (R+1) invites the child (R).
  const invite = cafe(r1, homes.hub, "host", "invite", "--name", "child");
  const connect = /^\s*cafe connect (.+)$/m.exec(invite);
  assert(connect, `no connect command in: ${invite}`);
  cafe(r, homes.child, "connect", ...connect[1]!.trim().split(/\s+/));
  cafe(r, homes.child, "daemon", "start");

  // 3. Refused for its protocol, then the follow.
  let status = "";
  for (let i = 0; i < 50; i++) {
    status = tryCafe(r, homes.child, "daemon", "status").out;
    if (/protocol/.test(status) && /cafe update follow/.test(status)) break;
    await sleep(200);
  }
  check("the child is refused for its protocol and told to follow", () => assert(/cafe update follow/.test(status), status));
  const followed = tryCafe(r, homes.child, "update", "follow");
  check("cafe update follow installs the hub's release", () => assert(followed.ok && followed.out.includes(`→ ${version(r1)}`), followed.out));

  // 4. Every entry point on the child runs R+1.
  check("the child's own cafe runs the hub's release through the launcher", () => {
    assert(cafe(r, homes.child, "--version").trim() === version(r1), cafe(r, homes.child, "--version"));
  });
  check("the child's extension link points into the hub's release", () => {
    const target = realpathSync(join(homes.child, "extension", "cafe.js"));
    assert(target.startsWith(realpathSync(join(homes.child, "releases", version(r1)))), `${target}`);
  });
  let online = false;
  for (let i = 0; i < 100 && !online; i++) {
    online = /root:\s+online|hub link: online|online/.test(tryCafe(r, homes.child, "root", "test").out);
    if (!online) await sleep(200);
  }
  check("the child reconnects to its hub", () => assert(online, tryCafe(r, homes.child, "root", "test").out));
  const agentDir = join(work, "agent");
  mkdirSync(agentDir);
  writeFileSync(join(agentDir, ".cafe"), "name: follower\ndescription: answers for the follow check\nrole: barista\n");
  const serve = spawn(process.execPath, [join(r, "bin/cafe.js"), "serve", "--exec", "printf 'follow-ok'", "--dir", agentDir], { env: env(homes.child), stdio: "ignore" });
  kids.push(serve);
  for (let i = 0; i < 100 && !tryCafe(r1, homes.hub, "agents").out.includes("follower#"); i++) await sleep(200);
  check("a question from the hub is answered on the child", () => {
    const answer = cafe(r1, homes.hub, "ask", "--to", "follower", "are you there");
    assert(answer.includes("follow-ok"), answer.slice(-300));
  });
  serve.kill();

  // 5. The hub moves to R+2, whose daemon cannot start on the child: the follow falls back to R+1.
  cafe(r1, homes.hub, "daemon", "stop");
  cafe(r2, homes.hub, "daemon", "start");
  for (let i = 0; i < 50 && !/protocol/.test(tryCafe(r, homes.child, "daemon", "status").out); i++) await sleep(200);
  const failed = tryCafe(r, homes.child, "update", "follow");
  check("a follow whose candidate cannot start fails and says so", () => assert(!failed.ok && /follow FAILED/.test(failed.out), failed.out));
  check("after the failed follow the child still runs its last good release", () => {
    assert(cafe(r, homes.child, "--version").trim() === version(r1), cafe(r, homes.child, "--version"));
    const st = tryCafe(r, homes.child, "update", "status");
    assert(st.ok && /follow failed/.test(st.out), st.out);
  });
  console.log(failures ? `${failures} check(s) failed` : "all checks passed");
}

main()
  .catch((error) => {
    failures++;
    console.error(error);
  })
  .finally(() => {
    for (const k of kids) k.kill();
    for (const home of [join(work, "child"), join(work, "hub")]) {
      try { execFileSync(process.execPath, [join(work, "r", "bin/cafe.js"), "daemon", "stop"], { env: { ...process.env, CAFE_HOME: home, HOME: join(work, "user"), CAFE_SERVICE_ACCOUNT_HOME: join(work, "user"), CAFE_DAEMON: undefined }, stdio: "ignore", timeout: 30_000 }); } catch { /* already stopped */ }
    }
    if (!keep) rmSync(work, { recursive: true, force: true });
    process.exit(failures ? 1 : 0);
  });
