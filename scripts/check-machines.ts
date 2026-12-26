/**
 * Round 193: Cafe between machines, on the release built from this checkout, with every step judged.
 *
 *   node scripts/check-machines.ts                                all on this machine
 *   node scripts/check-machines.ts --remote orb:<vm>              the member on an OrbStack machine
 *   node scripts/check-machines.ts --remote ssh:<host>            … or behind ssh
 *     --node <path>       node on the remote machine (default: node)
 *     --address <ip>      this machine's address as the remote one reaches it (default: the first LAN address)
 *     --member-address <ip>  the remote machine's address as this one reaches it (default: what it says; an
 *                         isolated OrbStack machine is reached through this machine's own LAN address)
 *     --keep              leave the scratch directories
 *     --skip-web          use the Web build that is there
 *
 * Three daemons on TLS, joined with one-use invites: the hub and the asker here, the member there. The
 * member is `scripted-member.ts`: no model. Run it when you change links, restarts or queueing; it is not
 * in CI, where the second machine would be the same one.
 * Scratch only: never ~/.cafe, never a service job. It ends what it started, on both machines.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { isQueued, type ThreadMeta } from "../packages/protocol/src/index.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const flag = (name: string) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const remote = flag("--remote");
const lan = Object.values(networkInterfaces()).flat().find((a) => a?.family === "IPv4" && !a.internal && /^(192\.168|10|172\.(1[6-9]|2\d|3[01]))\./.test(a.address))?.address;
const address = remote ? flag("--address") ?? lan : "127.0.0.1";
if (!address) throw new Error("no LAN address found; pass --address");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
// Below 49152, where the ports begin that a system hands out (macOS itself listens on that one).
const port = () => 47_900 + Math.floor(Math.random() * 600) * 2;

/** `out` is everything it printed, for messages; only `stdout` is parsed (ssh may add a warning of its own). */
interface Result { ok: boolean; out: string; stdout: string }
/** A machine is a way to run a shell script on it. */
interface Machine { node: string; work: string; sh(script: string, input?: Buffer): Result }

function machine(target: string | undefined, node: string): Machine {
  const [kind, name] = [target?.slice(0, target.indexOf(":")), target?.slice(target.indexOf(":") + 1) ?? ""];
  const prefix = !target ? ["/bin/bash", "-c"] : kind === "orb" ? ["orb", "-m", name, "bash", "-c"] : kind === "ssh" ? ["ssh", "-o", "BatchMode=yes", name] : undefined;
  if (!prefix) throw new Error(`--remote takes orb:<vm> or ssh:<host>, not ${target}`);
  const sh = (script: string, input?: Buffer): Result => {
    const r = spawnSync(prefix[0]!, [...prefix.slice(1), script], { input: input ?? "", timeout: 90_000, maxBuffer: 64 << 20 });
    return { ok: r.status === 0, stdout: String(r.stdout), out: `${r.stdout}${r.stderr}${r.error ? `\n${r.error.message}` : ""}` };
  };
  return { node, sh, work: "" };
}

/** One Cafe Home on a machine. */
class Home {
  readonly port = port();
  readonly name: string;
  private readonly on: Machine;
  readonly dir: string;
  constructor(on: Machine, name: string, advertise: string) {
    this.on = on;
    this.name = name;
    this.dir = `${on.work}/${name}`;
    const config = `host: check-${name}\nport: ${this.port}\nadvertise: ${advertise}\ndiscovery: false\nsecurity:\n  mode: tls\n  tls:\n    port: ${this.port + 1}\n`;
    must(on.sh(`mkdir -p ${q(this.dir)} && printf %s ${q(config)} > ${q(`${this.dir}/config.yml`)}`), `create ${name}`);
  }
  /** `env -i`: nothing of the caller's shell (an agent's markers, CAFE_*) reaches these commands. systemd needs its directory named. */
  private env(): string {
    return `env -i PATH=/usr/bin:/bin:/usr/sbin:/sbin HOME=${q(`${this.on.work}/user`)} CAFE_SERVICE_ACCOUNT_HOME=${q(`${this.on.work}/user`)} CAFE_HOME=${q(this.dir)} $([ -d /run/user/$(id -u) ] && echo XDG_RUNTIME_DIR=/run/user/$(id -u))`;
  }
  cafe(...args: string[]): Result {
    return this.on.sh(`cd ${q(this.on.work)} && ${this.env()} ${q(this.on.node)} ${q(`${this.on.work}/release/bin/cafe.js`)} ${args.map(q).join(" ")}`);
  }
  json<T>(...args: string[]): T {
    const r = must(this.cafe("--json", ...args), args.join(" "));
    return JSON.parse(r.stdout) as T;
  }
  startMember(): void {
    must(this.on.sh(`cd ${q(this.on.work)} && (${this.env()} ${q(this.on.node)} member.mjs 127.0.0.1:${this.port} ${q(`${this.dir}/member.json`)} > member.log 2>&1 & echo $! > member.pid)`), "start the member");
  }
}

function must(r: Result, what: string): Result {
  if (!r.ok) throw new Error(`${what}: ${r.out.trim().slice(-1_500)}`);
  return r;
}
let failures = 0;
async function check(name: string, fn: () => unknown): Promise<void> {
  const from = Date.now();
  try {
    await fn();
    console.log(`ok   ${name} (${((Date.now() - from) / 1000).toFixed(1)} s)`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${(error as Error).message}`);
  }
}
function same(actual: unknown, expected: unknown, what: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}
async function until<T>(what: string, read: () => T | undefined | false, ms = 45_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for: ${what}`);
    await sleep(400);
  }
}

interface Thread { meta: ThreadMeta; events: { orderId: string; event: { type: string; final?: boolean } }[] }
interface Receipt { threadId: string; orderId: string }
interface Answer { did: string; files: Record<string, string>; past: string[] }

const work = mkdtempSync(join(tmpdir(), "cafe-machines-"));
const here = machine(undefined, process.execPath);
here.work = work;
const there = machine(remote, remote ? flag("--node") ?? "node" : process.execPath);
const homes: Home[] = [];

async function main(): Promise<void> {
  console.log(`here: ${work} at ${address} · member: ${remote ?? "this machine"}`);
  // Both the build and the copy are of one release; the member's machine needs only node.
  execFileSync(process.execPath, [join(repo, "scripts/build-release.mjs"), "--out", join(work, "release"), ...(process.argv.includes("--skip-web") ? ["--skip-web"] : [])], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
  await build({ entryPoints: [join(repo, "scripts/scripted-member.ts")], outfile: join(work, "member.mjs"), bundle: true, platform: "node", format: "esm", target: "node22", logLevel: "warning", banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' }, external: ["bufferutil", "utf-8-validate"] });
  mkdirSync(join(work, "user"));
  writeFileSync(join(work, "spec.txt"), "the spec");
  if (remote) {
    const made = must(there.sh("mktemp -d /tmp/cafe-machines-XXXXXX"), "reach the remote machine");
    const dir = /^\/tmp\/cafe-machines-\w+$/m.exec(made.stdout)?.[0];
    if (!dir) throw new Error(`the remote machine named no scratch directory: ${made.out}`);
    there.work = dir;
    const tar = execFileSync("tar", ["-czf", "-", "-C", work, "release", "member.mjs", "user"], { maxBuffer: 256 << 20, env: { ...process.env, COPYFILE_DISABLE: "1" } });
    must(there.sh(`tar -xzf - -C ${q(there.work)}`, tar), "copy the release");
  } else there.work = work;

  const hub = new Home(here, "hub", address!);
  const asker = new Home(here, "asker", address!);
  const farAddress = flag("--member-address") ?? (!remote ? "127.0.0.1" : must(there.sh("hostname -I 2>/dev/null || ipconfig getifaddr en0"), "remote address").stdout.trim().split(/\s+/)[0]!);
  const far = new Home(there, "far", farAddress);
  homes.push(hub, asker, far);

  const ask = (...args: string[]) => asker.json<Receipt>("ask", "--async", ...args);
  const read = (id: string, home = asker) => { const r = home.cafe("--json", "thread", id); return r.ok ? JSON.parse(r.stdout) as Thread : undefined; };
  const done = async (r: Receipt) => {
    const t = await until(`an answer in ${r.threadId}`, () => { const x = read(r.threadId); return x?.meta.orderId === r.orderId && ["done", "failed", "cancelled"].includes(x.meta.status) && x; });
    same(t.meta.status, "done", "the Order's end");
    return JSON.parse(t.meta.replies[0]!.text) as Answer;
  };
  const queued = (r: Receipt) => until("the request to show as queued", () => { const x = read(r.threadId); return x?.meta.orderId === r.orderId && isQueued(x.meta); });
  const online = (home: Home) => until(`${home.name} to see the member`, () => { const r = home.cafe("--json", "agents"); return r.ok && /"name": ?"far"/.test(r.out) && !/"status": ?"offline"/.test(r.out); });

  await check("two machines join the hub with one-use invites", async () => {
    must(hub.cafe("daemon", "start"), "start the hub");
    for (const home of [asker, far]) {
      const invite = must(hub.cafe("host", "invite", "--name", home.name), "invite").out;
      const connect = /^\s*cafe connect (.+)$/m.exec(invite);
      if (!connect) throw new Error(`no connect command in: ${invite}`);
      must(home.cafe("connect", ...connect[1]!.trim().split(/\s+/)), `${home.name} joins`);
      must(home.cafe("daemon", "start"), `start ${home.name}`);
    }
    far.startMember();
    await online(asker);
    // Without this no machine is told the member's address, and nothing could go direct below.
    await fetch(`http://${farAddress}:${far.port}/`, { signal: AbortSignal.timeout(5_000) }).catch(() => {
      throw new Error(`this machine cannot reach the member's at ${farAddress}:${far.port}; pass --member-address`);
    });
  });
  if (failures) return; // Nothing below means anything without the network.

  await check("a question and its follow-up are answered across machines", async () => {
    const first = ask("--to", "far", "hello");
    same(await done(first), { did: "hello", files: {}, past: [] }, "the answer");
    const next = ask("--thread", first.threadId, "and again");
    const answer = await done(next);
    same([answer.did, answer.past.length], ["and again", 2], "the follow-up");
  });

  await check("an edited queued request is done once, in its new words, with its file", async () => {
    const old = ask("--to", "far", "--attach", join(work, "spec.txt"), "later dark theme");
    await queued(old);
    const edited = ask("--thread", old.threadId, "--replace", "later blue theme");
    await queued(edited);
    same(read(old.threadId)!.meta.summary, "later blue theme", "the title");
    await done(ask("--to", "far", "go"));
    same(await done(edited), { did: "later blue theme", files: { "spec.txt": "the spec" }, past: [] }, "the answer");
    const finals = read(old.threadId)!.events.filter(({ event }) => event.type === "order.final-accepted" || (event.type === "order.replied" && event.final));
    same([...new Set(finals.map((e) => e.orderId))], [edited.orderId], "the Orders that were answered");
  });

  await check("a queued request survives a restart of the member's daemon", async () => {
    const waiting = ask("--to", "far", "later green theme");
    await queued(waiting);
    must(far.cafe("daemon", "restart"), "restart");
    await online(asker);
    same(isQueued(read(waiting.threadId)!.meta), true, "still queued");
    await done(ask("--to", "far", "go"));
    same((await done(waiting)).did, "later green theme", "the answer");
  });

  await check("a queued request survives a restart of the asker's daemon", async () => {
    const waiting = ask("--to", "far", "later red theme");
    await queued(waiting);
    must(asker.cafe("daemon", "restart"), "restart");
    await online(asker);
    await done(ask("--to", "far", "go"));
    same((await done(waiting)).did, "later red theme", "the answer");
  });

  await check("with the hub down the question goes direct, and the hub has it afterwards", async () => {
    must(hub.cafe("daemon", "stop"), "stop the hub");
    const direct = ask("--to", "far", "while the hub is down");
    same((await done(direct)).did, "while the hub is down", "the answer");
    must(hub.cafe("daemon", "start"), "start the hub");
    await until("the conversation on the hub", () => read(direct.threadId, hub)?.meta.status === "done");
  });

  await check("a member whose machine is gone fails at once, with a next step", async () => {
    must(far.cafe("daemon", "stop"), "stop the member's daemon");
    await until("the member to go offline", () => { const r = asker.cafe("agents"); return r.ok && !/far#1\S* .*(idle|online)/.test(r.out); }, 60_000);
    const from = Date.now();
    const r = asker.cafe("ask", "--to", "far", "anyone there?");
    if (r.ok) throw new Error(`the ask succeeded: ${r.out}`);
    if (!/^next: /m.test(r.out)) throw new Error(`no next step in: ${r.out}`);
    if (Date.now() - from > 30_000) throw new Error("it took over 30 s to say so");
  });
}

let ended = false;
function end(): void {
  if (ended) return;
  ended = true;
  // The member first: its client would start nothing, but it holds a log in the scratch directory.
  if (there.work) there.sh(`[ -f ${q(`${there.work}/member.pid`)} ] && kill "$(cat ${q(`${there.work}/member.pid`)})"`);
  for (const home of homes) home.cafe("daemon", "stop");
  for (const m of remote && there.work ? [here, there] : [here]) {
    // The bracket keeps this very command out of its own list. Only this run's processes name its directory.
    const mine = q(`[${m.work[0]}]${m.work.slice(1)}`);
    const left = m.sh(`pgrep -fl ${mine}`).stdout.trim();
    if (left) { failures++; console.log(`FAIL processes left behind (ending them):\n${left}`); m.sh(`pkill -f ${mine}`); }
    if (!process.argv.includes("--keep")) m.sh(`rm -rf ${q(m.work)}`);
  }
  console.log(failures ? `${failures} check(s) failed` : "all checks passed");
  process.exit(failures ? 1 : 0);
}
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => { failures++; console.log(`stopped by ${signal}`); end(); });

main().catch((error: unknown) => { failures++; console.error(error); }).finally(end);
