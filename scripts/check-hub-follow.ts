/**
 * Round 171/172 (#27): a child follows its hub's release by itself, end to end, on real releases.
 *
 *   node scripts/check-hub-follow.ts [--keep]
 *
 * 1. Build release R (this checkout, stamped); make R+1 (protocol + 1), R+1b (another build of R+1, the
 *    same protocol) and R+2 (protocol + 2, whose daemon cannot start on the child). The hub serves them
 *    from release trees; the checkout path is covered by tests/release-route.test.ts.
 * 2. A TLS hub on R+1 invites a child on R (two scratch Homes, scratch HOME, no service job; the child's
 *    daemon is started by its CLI, detached).
 * 3. Refused for its protocol, the child installs R+1 with no command, in the same process (same PID).
 * 4. Its R `cafe` runs R+1 through the launcher; its extension link points into R+1; it reconnects; a
 *    question from the hub reaches a `cafe serve --exec` agent on the child.
 * 5. The hub moves to R+1b: the child follows (same protocol, idle), still the same PID.
 * 6. `cafe update rollback` returns to R+1; a hub restart does not bring R+1b back (held); a manual
 *    `cafe update follow` racing a `cafe daemon restart` leaves one healthy daemon.
 * 7. The hub moves to R+2, which cannot start on the child: the child is back on its last good release,
 *    R+2 is held, and the CLI keeps working.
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
function bumped(base: string, dir: string, step: number, opts: { cannotStart?: boolean; build?: string } = {}): string {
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
  pkg.version = `${from.version.split("+")[0]}+p${to}${opts.build ?? "test"}`;
  pkg.cafe = { ...pkg.cafe, protocol: to };
  writeFileSync(join(dir, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  return dir;
}

async function main(): Promise<void> {
  console.log(`work: ${work}`);
  const r = join(work, "r");
  execFileSync(process.execPath, [join(repo, "scripts/build-release.mjs"), "--build-id", "--out", r], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
  const r1 = bumped(r, join(work, "r1"), 1);
  const r1b = bumped(r, join(work, "r1b"), 1, { build: "b" });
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
    execFileSync(process.execPath, [join(bin, "bin/cafe.js"), ...args], { env: env(home), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300_000 });
  const tryCafe = (bin: string, home: string, ...args: string[]) => {
    try { return { ok: true, out: cafe(bin, home, ...args) }; } catch (e) { const x = e as { stdout?: string; stderr?: string }; return { ok: false, out: `${x.stdout ?? ""}${x.stderr ?? ""}` }; }
  };
  const childPid = () => { try { return Number(readFileSync(join(homes.child, "daemon.lock"), "utf8")); } catch { return undefined; } };
  const updateJson = () => { try { return JSON.parse(readFileSync(join(homes.child, "update.json"), "utf8")) as { current?: string; hold?: { version: string; reason: string }; trial?: unknown }; } catch { return {}; } };
  /** Wait until the child's healthy release is `v` (by its own daemon's health, no CLI start). */
  const childRuns = async (v: string, ms = 180_000) => {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (updateJson().current === v && !updateJson().trial) {
        const h = tryCafe(r, homes.child, "--json", "update", "status");
        if (h.ok && h.out.includes(`"version": "${v}"`)) return true;
      }
      await sleep(500);
    }
    return false;
  };
  for (const home of Object.values(homes)) {
    mkdirSync(home);
    const [port, tls] = [await freePort(), await freePort()];
    writeFileSync(join(home, "config.yml"), `port: ${port}\nadvertise: 127.0.0.1\nsecurity:\n  mode: tls\n  tls:\n    port: ${tls}\n`);
  }

  // 2. The hub (R+1) invites the child (R); the child's CLI starts its daemon (detached, review N1).
  const invite = cafe(r1, homes.hub, "host", "invite", "--name", "child");
  const connect = /^\s*cafe connect (.+)$/m.exec(invite);
  assert(connect, `no connect command in: ${invite}`);
  cafe(r, homes.child, "connect", ...connect[1]!.trim().split(/\s+/));
  cafe(r, homes.child, "daemon", "start");
  const pid = childPid();

  // 3. Refused for its protocol, the child installs the hub's release by itself, in place.
  const auto = await childRuns(version(r1));
  check("the child installs its hub's release with no command", () => assert(auto, `${JSON.stringify(updateJson())}\n${tryCafe(r, homes.child, "update", "status").out}`));
  check("the update kept the daemon's process (same PID)", () => assert(pid && childPid() === pid, `${pid} → ${childPid()}`));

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
    online = /online/.test(tryCafe(r, homes.child, "root", "test").out);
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

  // 5. Another build of the same protocol: followed once the child is idle, in place again.
  cafe(r1, homes.hub, "daemon", "stop");
  cafe(r1b, homes.hub, "daemon", "start");
  const same = await childRuns(version(r1b));
  check("a same-protocol build is followed by itself too", () => assert(same, JSON.stringify(updateJson())));
  check("still the same daemon process", () => assert(childPid() === pid, `${pid} → ${childPid()}`));

  // 6. Rollback, not undone by the hub; a manual follow racing a restart.
  const back = tryCafe(r, homes.child, "update", "rollback");
  check("cafe update rollback returns to the previous release", () => assert(back.ok && back.out.includes(`→ ${version(r1)}`) && updateJson().current === version(r1), back.out));
  cafe(r1b, homes.hub, "daemon", "restart");
  await sleep(8_000);
  check("a hub restart does not bring the rolled-back release back", () => {
    const u = updateJson();
    assert(u.current === version(r1) && u.hold?.version === version(r1b) && u.hold.reason === "rolled_back", JSON.stringify(u));
  });
  const follow = spawn(process.execPath, [join(r, "bin/cafe.js"), "update", "follow"], { env: env(homes.child), stdio: "ignore" });
  kids.push(follow);
  // Listen before anything else can let it exit: a missed exit would leave nothing to wait on.
  const followed = new Promise((done) => follow.once("exit", done));
  await sleep(300);
  tryCafe(r, homes.child, "daemon", "restart");
  await followed;
  let healthy = false;
  for (let i = 0; i < 300 && !healthy; i++) {
    const st = tryCafe(r, homes.child, "--json", "update", "status");
    healthy = st.ok && /"running": \{/.test(st.out) && !updateJson().trial;
    if (!healthy) await sleep(500);
  }
  check("a follow racing a restart leaves one healthy daemon on a good release", () => {
    const u = updateJson();
    assert(healthy && [version(r1), version(r1b)].includes(u.current ?? ""), `${JSON.stringify(u)}\n${tryCafe(r, homes.child, "update", "status").out}`);
  });

  // 7. R+2 cannot start on the child: it returns to its last good release and holds R+2.
  const good = updateJson().current!;
  cafe(r1b, homes.hub, "daemon", "stop");
  cafe(r2, homes.hub, "daemon", "start");
  let held = false;
  for (let i = 0; i < 360 && !held; i++) {
    // A detached daemon whose trial died is started again by the next command (here: an explicit start).
    tryCafe(r, homes.child, "daemon", "start");
    held = updateJson().hold?.version === version(r2) && !updateJson().trial;
    if (!held) await sleep(500);
  }
  check("a hub release that cannot start here is held", () => assert(held, JSON.stringify(updateJson())));
  check("after the failed update the child still runs its last good release", () => {
    assert(cafe(r, homes.child, "--version").trim() === good, cafe(r, homes.child, "--version"));
    const st = tryCafe(r, homes.child, "update", "status");
    assert(st.ok && st.out.includes(version(r2)) && /failed/.test(st.out), st.out);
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
