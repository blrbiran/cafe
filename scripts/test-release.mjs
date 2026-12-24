#!/usr/bin/env node
// Smoke-test the publishable package the way a user gets it: build release/, `npm pack`,
// install the tarball into a temporary global prefix, and drive the installed `cafe`
// against a scratch CAFE_HOME. No model calls, nothing outside temp dirs is touched.
//
//   npm run test:release                  # skip the optional pi-coding-agent dependency (offline, fast)
//   npm run test:release -- --with-optional   # also install it and check the LLM router loads
//   npm run test:release -- --skip-build      # reuse an existing release/
//   npm run test:release -- --from <tgz>      # test this package instead of building one
//   npm run test:release -- --upgrade-from published   # run everything on a Home the newest npm
//                                             # release made (or --upgrade-from 0.2.0), and check
//                                             # that a Home from before 0.2.0 is refused whole
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const args = new Set(argv);
const withOptional = args.has("--with-optional");
const fromIndex = argv.indexOf("--from");
const from = fromIndex < 0 ? null : argv[fromIndex + 1];
if (fromIndex >= 0 && (!from || !existsSync(from))) {
  console.error("--from needs the .tgz to test");
  process.exit(2);
}
const upgradeIndex = argv.indexOf("--upgrade-from");
const upgradeFrom = upgradeIndex < 0 ? null : argv[upgradeIndex + 1];
if (upgradeIndex >= 0 && (!upgradeFrom || upgradeFrom.startsWith("--"))) {
  console.error("--upgrade-from needs a version or `published` (the newest npm release not newer than this one)");
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), "cafe-release-test-"));
const results = [];
let failed = false;

function check(name, fn) {
  try {
    const note = fn();
    results.push(`ok    ${name}${note ? ` (${note})` : ""}`);
  } catch (err) {
    failed = true;
    results.push(`FAIL  ${name}: ${err.message.split("\n")[0]}`);
  }
}
async function checkAsync(name, fn) {
  try {
    const note = await fn();
    results.push(`ok    ${name}${note ? ` (${note})` : ""}`);
  } catch (err) {
    failed = true;
    results.push(`FAIL  ${name}: ${err.message.split("\n")[0]}`);
  }
}
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const versionParts = (v) => (/^\d+\.\d+\.\d+$/.test(v) ? v.split(".").map(Number) : null);
const olderVersion = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
};
// The release a person upgrades from: the newest published final version not newer than this one. Between
// releases the checkout still carries the last published number.
function previousRelease(name, version) {
  const mine = versionParts(version);
  if (upgradeFrom !== "published") {
    const asked = versionParts(upgradeFrom);
    if (!asked || !mine || olderVersion(mine, asked)) throw new Error(`--upgrade-from ${upgradeFrom} is newer than ${version}`);
    return upgradeFrom;
  }
  const published = JSON.parse(execFileSync("npm", ["view", name, "versions", "--json"], { encoding: "utf8" }));
  const older = [].concat(published).map((v) => [v, versionParts(v)]).filter(([, p]) => p && mine && !olderVersion(mine, p));
  older.sort((x, y) => (olderVersion(x[1], y[1]) ? -1 : 1));
  if (!older.length) throw new Error(`no published ${name} release is as old as ${version}`);
  return older.at(-1)[0];
}

try {
  let tgz = from && realpathSync(from);
  if (!tgz) {
    if (!args.has("--skip-build")) execFileSync("node", [join(root, "scripts/build-release.mjs")], { cwd: root, stdio: "inherit" });
    const packDir = join(work, "pack");
    mkdirSync(packDir);
    execFileSync("npm", ["pack", join(root, "release"), "--pack-destination", packDir], { stdio: "pipe" });
    tgz = join(packDir, readdirSync(packDir).find((f) => f.endsWith(".tgz")));
  }
  const pkg = JSON.parse(execFileSync("tar", ["xOzf", tgz, "package/package.json"], { encoding: "utf8" }));
  const files = execFileSync("tar", ["tzf", tgz], { encoding: "utf8" }).split("\n").filter(Boolean);
  check("tarball contents", () => {
    for (const f of ["bin/cafe.js", "bin/codex-hook.mjs", "dist/cli.js", "dist/launch.js", "dist/pi-extension.js", "dist/proc/guard.mjs", "dist/pi-models-worker.mjs", "connector/package.json", "connector/index.js", "connector/mock.js", "web/index.html", "skills/cafe/SKILL.md", "skills/cafe/references/teams.md", "skills/cafe/references/operate.md", "claude-plugin/.claude-plugin/plugin.json", "claude-plugin/hooks/hooks.json", "claude-plugin/hooks/register.ts", "README.md", "LICENSE"])
      assert(files.includes(`package/${f}`), `missing ${f}`);
    // The Claude Code mod is TypeScript that Claude Code loads itself; nothing else ships as .ts or node_modules.
    const stray = files.filter((f) => /\.ts$|node_modules|\.map$/.test(f) && f !== "package/claude-plugin/hooks/register.ts");
    assert(stray.length === 0, `unexpected files: ${stray.join(", ")}`);
    return `${files.length} files`;
  });

  check("packed READMEs link to their own release tag", () => {
    const base = "https://github.com/blrbiran/cafe";
    for (const [file, alt, suffix] of [["README.md", "README_zh.md", ""], ["README_zh.md", "README.md", "_zh"]]) {
      const text = execFileSync("tar", ["xOzf", tgz, `package/${file}`], { encoding: "utf8" });
      for (const path of [alt, `CONTRIBUTING${suffix}.md`, `GLOSSARY${suffix}.md`, "LICENSE",
        ...["agents", "teams", "network", "connectors", "operations"].map((guide) => `docs/guides/${guide}${suffix}.md`)]) {
        assert(text.includes(`${base}/blob/v${pkg.version}/${path})`), `${file} does not link to tagged ${path}`);
      }
      const customerAnchor = suffix ? "作为-customer" : "as-a-customer";
      assert(text.includes(`${base}/blob/v${pkg.version}/docs/guides/agents${suffix}.md#${customerAnchor})`), `${file} lost its Customer section anchor`);
      assert(text.includes(`${base}/tree/v${pkg.version}/docs/adr/)`), `${file} does not link to tagged architecture decisions`);
      assert(!text.includes("until-published"), `${file} still carries the until-published note`);
      const relative = [...text.matchAll(/\]\(([^)]+)\)/g)].map((match) => match[1]).filter((href) => !/^(?:https?:\/\/|#)/.test(href));
      assert(!relative.length, `${file} has unresolved relative links: ${relative.join(", ")}`);
    }
  });

  const prefix = join(work, "prefix");
  execFileSync("npm", ["i", "-g", "--prefix", prefix, ...(withOptional ? [] : ["--omit=optional"]), tgz], { stdio: "pipe" });
  const cafeBin = join(prefix, "bin", "cafe");
  const home = join(work, "home");
  const fakeHome = join(work, "fakehome");
  mkdirSync(home);
  mkdirSync(fakeHome);
  // OMP does not start without a model. A developer machine may offer one by accident (OMP finds a local
  // Ollama by itself), a clean one has none. Nothing calls this one.
  mkdirSync(join(fakeHome, ".omp", "agent"), { recursive: true });
  writeFileSync(join(fakeHome, ".omp", "agent", "models.yml"), JSON.stringify({ providers: { smoke: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "none", models: [{ id: "none" }] } } }));
  const port = await freePort();
  writeFileSync(join(home, "config.yml"), `port: ${port}\nhost: release-test\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n${withOptional ? "router:\n  model: none/none\n" : ""}`);
  const codexState = join(work, "codex-state");
  mkdirSync(codexState);
  // The fake `codex app-server` from the tests: exercises the native Codex Barista without a model.
  // Keep pi's own config out of the real home: a developer machine may already
  // have the repo extension installed, which would load twice (tool conflicts).
  const runtimePath = (process.env.PATH ?? "").split(delimiter).filter((dir) => dir && !dir.includes(`${sep}node_modules${sep}`)).join(delimiter);
  const env = { ...process.env, PATH: runtimePath, HOME: fakeHome, CAFE_HOME: home, CAFE_DISCOVERY: "0", CAFE_CODEX_BIN: join(root, "tests/fixtures/fake-codex.mjs"), FAKE_CODEX_STATE: codexState };
  delete env.CAFE_DAEMON;
  delete env.CAFE_TOKEN;
  const cafeIn = (cwd, ...a) => execFileSync(cafeBin, a, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const cafe = (...a) => cafeIn(root, ...a);

  // --upgrade-from: the Home below is first made by an older published release (one answered
  // conversation, one Codex agent), and every check after this runs on that upgraded Home.
  let legacy = null;
  if (upgradeFrom) {
    const from = previousRelease(pkg.name, pkg.version);
    const oldPrefix = join(work, "old-prefix");
    execFileSync("npm", ["i", "-g", "--prefix", oldPrefix, "--omit=optional", "--no-audit", "--no-fund", `${pkg.name}@${from}`], { stdio: "pipe" });
    const oldDir = join(work, "legacy");
    mkdirSync(oldDir);
    const old = (...a) => execFileSync(join(oldPrefix, "bin", "cafe"), a, { cwd: oldDir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    check(`a ${from} Home answers a question before the upgrade`, () => {
      old("init", "--yes", "--name", "legacy-agent", "--description", "Answered before the upgrade");
      old("daemon", "start");
      const launch = old("barista", "start", "--agent", "codex");
      assert(launch.includes("registered as legacy-agent#"), launch);
      const answer = old("ask", "--to", "legacy-agent", "asked before the upgrade");
      assert(answer.includes("q=asked before the upgrade"), answer.slice(-200));
      const [thread] = JSON.parse(execFileSync("curl", ["-s", `http://127.0.0.1:${port}/api/threads?limit=1`], { encoding: "utf8" }));
      assert(thread?.threadId && thread.status === "done", `no closed Thread: ${JSON.stringify(thread)}`);
      legacy = { from, threadId: thread.threadId };
      old("daemon", "stop");
      return from;
    });
    let oldGone = false;
    for (let i = 0; i < 100 && !oldGone; i++) {
      try {
        execFileSync("curl", ["-sf", `http://127.0.0.1:${port}/api/health`], { stdio: "ignore" });
        await sleep(100);
      } catch {
        oldGone = true;
      }
    }
    if (!legacy) throw new Error(`could not prepare a ${from} Home to upgrade`);
    // The new daemon must not race the old one for the port and the database.
    if (!oldGone) throw new Error(`the ${from} daemon was still answering 10 s after cafe daemon stop`);
  }

  // A Home from before the bridge release is refused with its content untouched; 0.2.0 still brings it over.
  if (upgradeFrom) {
    const early = "0.1.5", bridge = "0.2.0";
    const earlyHome = join(work, "early-home");
    const earlyPort = await freePort();
    mkdirSync(earlyHome);
    writeFileSync(join(earlyHome, "config.yml"), `host: early\nmode: root\nport: ${earlyPort}\ndiscovery: false\nsecurity:\n  mode: plaintext\n`);
    const at = (version) => {
      const dir = join(work, `cafe-${version}`);
      execFileSync("npm", ["i", "-g", "--prefix", dir, "--omit=optional", "--no-audit", "--no-fund", `${pkg.name}@${version}`], { stdio: "pipe" });
      return join(dir, "bin", "cafe");
    };
    const run = (bin, ...a) => spawnSync(bin, a, { cwd: work, env: { ...env, CAFE_HOME: earlyHome }, encoding: "utf8" });
    // 0.1.5 answers `daemon stop` before it has closed: wait until the process is gone.
    const startAndStop = (bin) => {
      const started = run(bin, "daemon", "start");
      try {
        assert(started.status === 0, `${bin}: ${started.stdout}${started.stderr}`);
        const { pid } = JSON.parse(execFileSync("curl", ["-sf", `http://127.0.0.1:${earlyPort}/api/health`], { encoding: "utf8" }));
        assert(run(bin, "daemon", "stop").status === 0, `${bin} did not stop`);
        for (let i = 0; i < 100; i++) {
          try { process.kill(pid, 0); } catch { return; }
          execFileSync("sleep", ["0.1"]);
        }
        throw new Error(`${bin}: the daemon was still there 10 s after cafe daemon stop`);
      } catch (error) {
        run(bin, "daemon", "stop");
        throw error;
      }
    };
    const digest = () => createHash("sha256").update(readFileSync(join(earlyHome, "cafe.db"))).digest("hex");
    check(`a ${early} Home is refused unchanged, and comes over through ${bridge}`, () => {
      startAndStop(at(early));
      const before = digest();
      const refused = run(cafeBin, "daemon", "start");
      const said = refused.stdout + refused.stderr;
      assert(refused.status !== 0 && said.includes("install cafe 0.2.0"), `not refused with the way on: ${said.slice(-400)}`);
      assert(digest() === before, "the refused database changed");
      startAndStop(at(bridge));
      startAndStop(cafeBin);
    });
  }

  check("cafe --version", () => {
    const v = cafe("--version");
    assert(v === pkg.version, `got ${v}, package is ${pkg.version}`);
    return v;
  });
  check("pi-extension-path points into the package", () => {
    const p = cafe("pi-extension-path");
    assert(p.endsWith(join("dist", "pi-extension.js")) && existsSync(p), p);
  });
  check("daemon start", () => cafe("daemon", "start").replace(/\s+/g, " "));
  if (legacy) {
    check(`the upgraded Home keeps the ${legacy.from} conversation`, () => {
      const threads = JSON.parse(execFileSync("curl", ["-s", `http://127.0.0.1:${port}/api/threads?limit=20`], { encoding: "utf8" }));
      const thread = threads.find((t) => t.threadId === legacy.threadId);
      assert(thread?.status === "done", `earlier Thread ${legacy.threadId}: ${JSON.stringify(thread)}`);
      const shown = cafe("thread", legacy.threadId);
      assert(shown.includes("asked before the upgrade"), shown.slice(-300));
    });
    await checkAsync(`the ${legacy.from} agent comes back and answers on the new release`, async () => {
      for (let i = 0; i < 100 && !cafe("agents").includes("legacy-agent#"); i++) await sleep(200);
      const answer = cafeIn(join(work, "legacy"), "ask", "--to", "legacy-agent", "asked after the upgrade");
      assert(answer.includes("q=asked after the upgrade"), answer.slice(-200));
    });
  }
  check("web UI served", () => {
    const html = execFileSync("curl", ["-s", `http://127.0.0.1:${port}/`], { encoding: "utf8" });
    assert(html.includes("<title>cafe</title>"), "no cafe page");
  });
  check("health reports the package version", () => {
    const h = JSON.parse(execFileSync("curl", ["-s", `http://127.0.0.1:${port}/api/health`], { encoding: "utf8" }));
    assert(h.version === pkg.version, `health version ${h.version}`);
    assert(Number(cafe("protocol-version")) === h.protocolVersion, "packaged updater protocol probe disagrees with health");
    const ceiling = Number(cafe("schema-version"));
    assert(h.schema.version === h.schema.target && ceiling >= h.schema.version, "packaged schema ceiling and startup version disagree with health");
  });

  const baristaDir = join(work, "echo");
  mkdirSync(baristaDir);
  writeFileSync(join(baristaDir, ".cafe"), "name: echo\ndescription: echoes the question for the release test\nrole: barista\n");
  const serve = spawn(cafeBin, ["serve", "--exec", "printf 'echo-ok'", "--dir", baristaDir], { env, stdio: "ignore" });
  for (let i = 0; i < 50 && !cafe("agents").includes("echo#"); i++) await sleep(100);
  check("cafe serve answers an Order", () => {
    const outText = cafe("ask", "--to", "echo", "release smoke");
    assert(outText.includes("echo-ok"), outText.slice(-200));
  });
  serve.kill();

  check("skill install links the packaged skill (through this Home's skill link, Round 171)", () => {
    const outText = execFileSync(cafeBin, ["skill", "install"], { env: { ...env, HOME: fakeHome }, encoding: "utf8" });
    const resolved = realpathSync(join(fakeHome, ".claude", "skills", "cafe"));
    assert(resolved.includes(join("@blrbiran", "cafe", "skills", "cafe")) || resolved.includes(join(pkg.name, "skills", "cafe")), `${resolved}\n${outText}`);
  });

  check("claude install --dry-run finds the packaged Claude Code plugin", () => {
    const outText = execFileSync(cafeBin, ["claude", "install", "--dry-run"], { env, encoding: "utf8" });
    assert(outText.includes(join("cafe", "claude-plugin")) && outText.includes("claude plugin install cafe@cafe-local"), outText);
  });

  const connectorDir = join(work, "connector-src");
  mkdirSync(connectorDir);
  writeFileSync(join(connectorDir, "cafe-connector.json"), JSON.stringify({ name: "smoke", kind: "customer-connector", entry: "./index.ts", permissions: ["orders:write"] }));
  writeFileSync(
    join(connectorDir, "index.ts"),
    'import { defineConnector } from "@cafe/connector";\nconst main = defineConnector(async () => { process.stdout.write(JSON.stringify({ type: "hello" }) + "\\n"); await new Promise(() => {}); });\nawait main.run();\n',
  );
  check("the packaged connector SDK resolves for an installed connector", () => {
    const outText = cafe("connector", "install", connectorDir);
    assert(outText.includes("installed smoke"), outText);
    const link = join(home, "connectors/smoke/node_modules/@cafe/connector/package.json");
    assert(existsSync(link), `missing ${link}`);
  });
  await checkAsync("the installed connector SDK follows a real Thread stream", async () => {
    const require = createRequire(join(home, "connectors/smoke/index.ts"));
    const sdkPath = require.resolve("@cafe/connector/client");
    assert(sdkPath === realpathSync(join(prefix, "lib/node_modules", pkg.name, "connector/index.js")), `not from the installed package: ${sdkPath}`);
    const { CafeHttpClient } = await import(pathToFileURL(sdkPath).href);
    const sdk = new CafeHttpClient({ daemon: `127.0.0.1:${port}` });
    const res = await fetch(`http://127.0.0.1:${port}/api/threads?limit=1`, { signal: AbortSignal.timeout(5000) });
    assert(res.ok, `Thread list HTTP ${res.status}`);
    const [thread] = await res.json();
    assert(thread?.threadId && thread?.orderId && thread.status === "done", "no closed echo Thread");
    const events = [];
    for await (const env of sdk.streamThread(thread.threadId, { orderId: thread.orderId, signal: AbortSignal.timeout(5000) })) events.push(env);
    assert(events.some(({ orderId, event }) => orderId === thread.orderId && event.type === "order.closed" && event.status === "done"), "installed SDK missed the exact close");
  });
  await checkAsync("the supervised connector starts and reports running", async () => {
    cafe("connector", "start", "smoke");
    let ok = false;
    for (let i = 0; i < 60 && !ok; i++) {
      await sleep(150);
      ok = cafe("connector", "status", "smoke").includes("status:    running");
    }
    cafe("connector", "stop", "smoke");
    const log = readFileSync(join(home, "logs", "connector-smoke.log"), "utf8");
    assert(ok, `smoke did not start: ${log.slice(-300)}`);
    assert(log.includes('"type":"hello"'), log.slice(-300));
  });

  check("the packaged Discord connector installs (runtime fetch skipped offline)", () => {
    const outText = execFileSync(cafeBin, ["connector", "install", join(prefix, "lib/node_modules", pkg.name, "connector/discord")], { env: { ...env, CAFE_CONNECTOR_SKIP_RUNTIME: "1" }, encoding: "utf8" });
    assert(outText.includes("installed discord"), outText);
    assert(outText.includes("Message Content intent"), outText);
    const status = execFileSync(cafeBin, ["connector", "status", "discord"], { env, encoding: "utf8" });
    assert(status.includes("status:    stopped"), status);
    assert(existsSync(join(home, "connectors/discord/node_modules/@cafe/connector/package.json")), "SDK not linked for the Discord connector");
  });

  await checkAsync("session-host registers a Claude Code session and says ready", async () => {
    const host = spawn(cafeBin, ["session-host", "--agent", "claude", "--dir", baristaDir], { env, stdio: ["ignore", "pipe", "ignore"] });
    const first = await new Promise((ok) => host.stdout.once("data", (d) => ok(String(d))));
    host.kill();
    const m = JSON.parse(first.split("\n")[0]);
    assert(m.type === "ready" && m.address.startsWith("echo#"), first);
  });

  const codexDir = join(work, "codexdir");
  mkdirSync(codexDir);
  check("README first question round-trips on the scratch daemon with a model-free Codex fixture", () => {
    cafeIn(codexDir, "init", "--yes", "--name", "project-agent", "--description", "Answers questions about this project");
    const launch = cafeIn(codexDir, "barista", "start", "--agent", "codex");
    assert(launch.includes("registered as project-agent#"), launch);
    const question = "Where do this project's tests live?";
    const outText = cafeIn(codexDir, "ask", "--to", "project-agent", question);
    assert(outText.includes(`turn=1 kind=fresh q=${question}`), outText.slice(-200));
  });

  for (const runtime of ["pi", "omp"]) {
    let version;
    try { version = execFileSync(runtime, ["--version"], { env: { ...process.env, PATH: runtimePath }, encoding: "utf8", timeout: 10_000, stdio: "pipe" }).trim(); }
    catch {
      if (process.env.CAFE_RELEASE_SKIP_RUNTIMES === "1") results.push(`skip  packaged read-only ${runtime} (runtime unavailable)`);
      else check(`packaged read-only ${runtime}`, () => { throw new Error(`${runtime} --version did not run`); });
      continue;
    }
    await checkAsync(`packaged read-only ${runtime} registers`, async () => {
      const name = `${runtime}-smoke`;
      const dir = join(work, name);
      mkdirSync(dir);
      writeFileSync(join(dir, ".cafe"), `name: ${name}\ndescription: packaged read-only runtime smoke\nrole: barista\n`);
      try {
        cafe("barista", "start", "--dir", dir, "--agent", runtime);
        const until = Date.now() + 90_000;
        let lastPollError = "";
        while (Date.now() < until) {
          try {
            const res = await fetch(`http://127.0.0.1:${port}/api/agents`, { signal: AbortSignal.timeout(5000) });
            if (!res.ok) lastPollError = `HTTP ${res.status}`;
            else if ((await res.json()).some((agent) => agent.name === name && agent.status !== "offline")) return version;
          } catch (err) {
            lastPollError = err.cause?.code ?? err.message;
          }
          await sleep(250);
        }
        throw new Error(`${name} did not register${lastPollError ? ` (health polling: ${lastPollError})` : ""}: ${cafe("barista", "list").slice(-1500)}`);
      } catch (err) {
        throw new Error(String(err.stderr || err.message).trim().replace(/\s*\n\s*/g, " | ").slice(0, 1000));
      }
    });
  }

  if (withOptional) {
    // The model runtime loads after the daemon answers. `none/none` is looked up only once it has loaded,
    // so "unknown model" is the proof; without the package the daemon reports that instead.
    await checkAsync("LLM router loads from the optional dependency", async () => {
      let h;
      for (let i = 0; i < 60; i++) {
        h = JSON.parse(execFileSync("curl", ["-s", `http://127.0.0.1:${port}/api/health`], { encoding: "utf8" }));
        if (!h.routerLoading) break;
        await sleep(500);
      }
      assert(h.error === "unknown model none/none", `the router reports: ${h.error ?? (h.routerLoading ? "still loading" : h.router)}`);
    });
  }
  // The installed pi/omp depend on the host, so the default `npm test` skips these cases and the
  // release gate runs them with the bundled extension: a model that calls write and MCP tools has no
  // effect in a read-only member, and an open pi loads a new extension by itself. #273: a skipped case is not a pass; a person can opt out with
  // CAFE_RELEASE_SKIP_RUNTIMES=1, which is printed.
  // It tests this checkout's code, so a package from elsewhere (--from) says nothing about it.
  if (!from) check("read-only members and an update on the installed pi/omp", () => {
    const report = join(home, "readonly-runtime.json");
    try {
      execFileSync(process.execPath, [join(root, "scripts/test.mjs"), "tests/readonly-runtime.test.ts", "tests/self-reload-runtime.test.ts"], {
        cwd: root, env: { ...process.env, CAFE_TEST_REAL_RUNTIMES: "1", CAFE_TEST_REPORT_FILE: report }, stdio: "pipe",
      });
    } catch (err) {
      throw new Error(`real-runtime tests failed: ${String(err.stdout ?? "").slice(-2000)}${String(err.stderr ?? "").slice(-2000)}`);
    }
    const cases = JSON.parse(readFileSync(report, "utf8")).testResults.flatMap((f) => f.assertionResults);
    const real = cases.filter((c) => /^real (Pi|OMP)/.test(c.title));
    assert(real.length === 3, `expected the 3 real-runtime cases, found ${real.length}`);
    const notRun = real.filter((c) => c.status !== "passed");
    if (notRun.length && process.env.CAFE_RELEASE_SKIP_RUNTIMES === "1") {
      console.log(`  warning: CAFE_RELEASE_SKIP_RUNTIMES=1 — not run: ${notRun.map((c) => `${c.title} (${c.status})`).join("; ")}`);
      return;
    }
    assert(!notRun.length, `real-runtime cases did not run: ${notRun.map((c) => `${c.title} (${c.status}${c.failureMessages?.length ? `: ${c.failureMessages.join(" ").slice(0, 300)}` : ""})`).join("; ")}; install pi/omp or set CAFE_RELEASE_SKIP_RUNTIMES=1`);
  });
  check("two packed Homes: a machine with its own history joins with one command and keeps it (#519)", () => {
    const ports = execFileSync(process.execPath, ["-e", "const n=require('node:net');const s=[0,0,0,0].map(()=>n.createServer().listen(0,'127.0.0.1'));setTimeout(()=>{console.log(s.map(x=>x.address().port).join(' '));s.forEach(x=>x.close())},50)"], { encoding: "utf8" }).trim().split(" ");
    const homes = ["join-hub", "join-laptop"].map((host, i) => {
      const dir = join(work, host);
      mkdirSync(dir);
      writeFileSync(join(dir, "config.yml"), `host: ${host}\nport: ${ports[2 * i]}\nadvertise: 127.0.0.1\ndiscovery: false\nsecurity:\n  mode: tls\n  tls:\n    port: ${ports[2 * i + 1]}\n`);
      return dir;
    });
    const run = (dir, ...a) => JSON.parse(execFileSync(cafeBin, ["--json", ...a], { cwd: dir, env: { ...env, CAFE_HOME: dir }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
    const [hub, laptop] = homes;
    let server;
    try {
      run(laptop, "daemon", "start");
      const project = join(laptop, "project");
      mkdirSync(project);
      writeFileSync(join(project, ".cafe"), "name: echo\ndescription: answers\nrole: barista\n");
      const serve = () => spawn(cafeBin, ["serve", "--exec", "printf packed-ok", "--dir", project], { env: { ...env, CAFE_HOME: laptop }, stdio: "ignore" });
      const until = (test) => { for (let i = 0; i < 100; i++) { if (test()) return; execFileSync("sleep", ["0.1"]); } throw new Error("timed out"); };
      server = serve();
      until(() => JSON.stringify(run(laptop, "agents")).includes("echo#1"));
      const before = run(laptop, "ask", "--to", "echo", "before joining");
      const id = run(laptop, "host", "identity").hostId;
      const { command } = run(hub, "host", "invite", "--name", "studio");
      const joined = run(laptop, ...command.split(" ").slice(1));
      assert(joined.hostId === id && joined.connected && joined.earlierConversations === 1, JSON.stringify(joined));
      until(() => { try { return run(hub, "thread", before.threadId).meta.status === "done"; } catch { return false; } });
      until(() => JSON.stringify(run(hub, "agents")).includes("echo#1"));
      const answer = run(hub, "ask", "--to", "echo#1@studio", "after joining");
      assert(JSON.stringify(answer).includes("packed-ok"), JSON.stringify(answer).slice(0, 200));
    } finally {
      server?.kill();
      for (const dir of homes) try { run(dir, "daemon", "stop"); } catch { /* not started */ }
    }
  });
  check("daemon stop", () => cafe("daemon", "stop"));
  // Let the daemon and its headless workers finish exiting before the temp dir goes away.
  for (let i = 0; i < 50; i++) {
    try {
      execFileSync("curl", ["-sf", `http://127.0.0.1:${port}/api/health`], { stdio: "ignore" });
      await sleep(100);
    } catch {
      break;
    }
  }
  await sleep(1500);
} catch (err) {
  failed = true;
  results.push(`FAIL  setup: ${err.message.split("\n")[0]}`);
} finally {
  try {
    execFileSync(join(work, "prefix", "bin", "cafe"), ["daemon", "stop"], { env: { ...process.env, CAFE_HOME: join(work, "home") }, stdio: "ignore" });
  } catch {}
  console.log(`\nrelease smoke test (${work})\n${results.join("\n")}`);
  if (!failed) {
    try {
      rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      console.log(`(could not remove ${work}; a process was still writing to it)`);
    }
  }
  process.exit(failed ? 1 : 0);
}
