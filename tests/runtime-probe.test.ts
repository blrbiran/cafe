import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, sep } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import cafe from "@cafe/pi-extension";
import { expectedReadonlyTools, probeReadonlyRuntime, readonlyToolArgs } from "../packages/daemon/src/proc/runtime-probe.ts";

// #295: a real runtime on a cold profile (the test home is always new) takes ~12 s before the
// extension loads (omp 19.4: model discovery). Give it the probe script's own ceiling, the same
// one the supervisor's retries reach; a write tool still fails as `tool_leak`, never as a timeout.
const REAL_RUNTIME_DEADLINE_MS = 30_000;
const root = mkdtempSync(join(tmpdir(), "cafe-runtime-probe-unit-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const PROBE = new URL("../scripts/readonly-runtime-probe.mjs", import.meta.url).pathname;
const SOURCE_EXTENSION = new URL("../packages/pi-extension/src/cafe.ts", import.meta.url).pathname;
const BUNDLED_EXTENSION = new URL("../release/dist/pi-extension.js", import.meta.url).pathname;
// #232: the cases below that run the person's installed pi/omp depend on the host (PATH order,
// terminal shims that re-resolve `pi`, whichever version is installed), so the default suite stays
// hermetic and they run only on request: `CAFE_TEST_REAL_RUNTIMES=1` (npm run test:release sets it).
const REAL_RUNTIMES = process.env.CAFE_TEST_REAL_RUNTIMES === "1";
// #265: a probe that is expected to PASS gets a deadline that grows with CAFE_TEST_TIME_SCALE; the
// silent-runtime case keeps its short deadline because it is expected to time out.
// Only bounds runtimes that DO answer (the silent case has its own 600 ms), so a generous value costs
// nothing on success and removes a spawn-under-load race (seen once at 1500 ms with the real probes).
const PASS_DEADLINE_MS = Math.round(5000 * Math.max(1, Number(process.env.CAFE_TEST_TIME_SCALE) || 1));

// The real extension writes the probe document atomically (tmp + rename); the fakes do too,
// or the probe can read a half-written file under load (r47 flake).
function fakeRuntime(name: string, script: string): string {
  const bin = join(root, name);
  writeFileSync(bin, `#!${process.execPath}\n${script}\n`, "utf8");
  chmodSync(bin, 0o755);
  return bin;
}

/** Writes the probe document for the last `--tools` value; the marker file adds a leaked tool. */
function runtime(name: string, version: string, options: { silent?: boolean; broken?: boolean; versionFails?: boolean; agent?: "pi" | "omp"; /** The profile file whose provider and model it must be started with, as real runtimes are. */ needsModel?: string } = {}): string {
  mkdirSync(join(root, name), { recursive: true });
  return fakeRuntime(join(name, "pi"), `
const fs = require("node:fs");
const a = process.argv.slice(2);
if (a.includes("--version")) { ${options.versionFails ? "process.exit(1);" : ""} console.log(${JSON.stringify(version)}); process.exit(0); }
if (!process.env.CAFE_PROBE_OUT) { setInterval(() => {}, 1000); }
else if (${options.silent ? "true" : "false"}) { process.stdin.resume(); setInterval(() => {}, 1000); }
else {
  ${options.needsModel ? `const last = (flag) => a[a.lastIndexOf(flag) + 1];
  const known = JSON.parse(fs.readFileSync(process.env.HOME + ${JSON.stringify(`/${options.needsModel}`)}, "utf8")).providers[last("--provider")];
  if (!known?.models.some((m) => m.id === last("--model"))) process.exit(1);` : ""}
  const at = a.lastIndexOf("--tools");
  const tools = at >= 0 ? a[at + 1].split(",") : [];
  if (fs.existsSync(${JSON.stringify(join(root, "leak-marker"))})) tools.push("mcp__fake__write");
  fs.writeFileSync(process.env.CAFE_PROBE_OUT + ".tmp", ${options.broken ? '"not json"' : `JSON.stringify({ protocol: 1, agent: ${JSON.stringify(options.agent ?? "pi")}, tools, all: tools })`}, { mode: 0o600 }); fs.renameSync(process.env.CAFE_PROBE_OUT + ".tmp", process.env.CAFE_PROBE_OUT);
  process.stdin.on("data", () => console.log(JSON.stringify({ id: 1, type: "response", command: "get_state", success: true, data: {} })));
  setInterval(() => {}, 1000);
}
`);
}

const extension = (() => {
  const path = join(root, "cafe-ext.js");
  writeFileSync(path, "export default () => {};");
  return path;
})();

describe("read-only runtime probe", () => {
  it("reports the model-facing and registered tool sets from probe mode", async () => {
    const handlers = new Map<string, Function[]>();
    const pi = {
      on(event: string, handler: Function) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); return () => {}; },
      registerTool() {}, registerCommand() {}, registerMessageRenderer() {}, sendMessage() {},
      getActiveTools: () => ["read", "cafe_ask"],
      getAllTools: () => [{ name: "read" }, { name: "cafe_ask" }],
    };
    const out = join(root, "extension-probe.json");
    process.env.CAFE_PROBE = "1";
    process.env.CAFE_PROBE_OUT = out;
    try {
      cafe(pi as never);
      for (const handler of handlers.get("session_start") ?? []) await handler({}, { cwd: "/definitely/not/a/cafe/dir" });
      const doc = JSON.parse(readFileSync(out, "utf8"));
      const { cafeToolParams, ...rest } = doc;
      expect(rest).toEqual({
        protocol: 1, agent: "pi", tools: ["cafe_ask", "read"], all: ["cafe_ask", "read"],
      });
      // #284: each cafe tool's parameter names ride along; no toolProblem when they are known.
      expect(cafeToolParams.cafe_ask).toContain("body");
      expect(cafeToolParams.cafe_agents).toEqual([]);
    } finally {
      delete process.env.CAFE_PROBE;
      delete process.env.CAFE_PROBE_OUT;
    }
  });

  it("fails when the runtime does not expose tool introspection", async () => {
    const handlers = new Map<string, Function[]>();
    const pi = {
      on(event: string, handler: Function) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); return () => {}; },
      registerTool() {}, registerCommand() {}, registerMessageRenderer() {}, sendMessage() {},
    };
    const out = join(root, "extension-no-introspection.json");
    process.env.CAFE_PROBE = "1";
    process.env.CAFE_PROBE_OUT = out;
    try {
      cafe(pi as never);
      for (const handler of handlers.get("session_start") ?? []) await handler({}, { cwd: "/tmp" });
      expect(existsSync(out)).toBe(false);
      expect(readFileSync(`${out}.error`, "utf8")).toMatch(/introspection/);
    } finally {
      delete process.env.CAFE_PROBE;
      delete process.env.CAFE_PROBE_OUT;
    }
  });

  it("tests version and tool isolation in the same private profile and cwd", async () => {
    const observed = join(root, "version-profile.json");
    const bin = fakeRuntime("profile-sensitive", `
const fs = require("node:fs");
const profile = JSON.stringify([process.cwd(), process.env.HOME, process.env.XDG_CONFIG_HOME, process.env.XDG_DATA_HOME]);
if (process.argv.includes("--version")) {
  fs.writeFileSync(${JSON.stringify(observed)}, profile);
  console.log("1.7.0");
  process.exit(0);
}
if (fs.readFileSync(${JSON.stringify(observed)}, "utf8") !== profile) process.exit(9);
const tools = process.argv[process.argv.indexOf("--tools") + 1].split(",");
const out = process.env.CAFE_PROBE_OUT;
fs.writeFileSync(out + ".tmp", JSON.stringify({ protocol: 1, agent: "pi", tools, all: tools }));
fs.renameSync(out + ".tmp", out);
setInterval(() => {}, 1000);
`);
    const result = await probeReadonlyRuntime(bin, "pi", extension, { home: join(root, "parity-home"), probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS });
    expect(result, JSON.stringify(result)).toMatchObject({ supported: true });
  });

  it("tests the current tool surface even when command and version have not changed", async () => {
    const home = join(root, "cache-home");
    const bin = runtime("cache-pi", "1.6.0");
    const options = { home, probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS };
    const result = await probeReadonlyRuntime(bin, "pi", extension, options);
    expect(result).toMatchObject({ supported: true, protocol: 1 });
    const marker = join(root, "leak-marker");
    writeFileSync(marker, "1");
    try {
      expect(await probeReadonlyRuntime(bin, "pi", extension, options)).toMatchObject({ supported: false, code: "tool_leak" });
    } finally {
      rmSync(marker);
    }
    // Extra arguments still cannot widen the tool surface.
    const changedArgs = await probeReadonlyRuntime(bin, "pi", extension, {
      ...options,
      args: ["--mode", "rpc", "--no-session", "--tools", "bash,write", "--no-extensions", "-e", extension],
    });
    expect(changedArgs.supported).toBe(false);
    expect(changedArgs.code).toBe("tool_leak");
  });

  it("retries when the extension changes after the version command starts", async () => {
    const changing = join(root, "changing-extension.js");
    writeFileSync(changing, "export default () => {};");
    const bin = fakeRuntime("changes-extension", `
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  fs.appendFileSync(${JSON.stringify(changing)}, "\\n// new content");
  console.log("1.6.0");
  process.exit(0);
}
const tools = process.argv[process.argv.indexOf("--tools") + 1].split(",");
const out = process.env.CAFE_PROBE_OUT;
fs.writeFileSync(out + ".tmp", JSON.stringify({ protocol: 1, agent: "pi", tools, all: tools }));
fs.renameSync(out + ".tmp", out);
setInterval(() => {}, 1000);
`);
    const result = await probeReadonlyRuntime(bin, "pi", changing, { home: join(root, "identity-home"), probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS });
    expect(result).toMatchObject({ supported: false, code: "probe_unavailable", reason: expect.stringMatching(/extension.*changed/) });
  });

  it("stops an in-flight runtime when the caller cancels", async () => {
    const pidFile = join(root, "cancelled-rpc-pid");
    const bin = fakeRuntime("cancelled-runtime", `
if (process.argv.includes("--version")) { console.log("1.7.0"); process.exit(0); }
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
    const abort = new AbortController();
    const result = probeReadonlyRuntime(bin, "pi", extension, { home: join(root, "abort-home"), probeScript: PROBE, signal: abort.signal, deadlineMs: 5000 });
    try {
      const until = performance.now() + 4000;
      while (!existsSync(pidFile) && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
      const pid = Number(readFileSync(pidFile, "utf8"));
      abort.abort();
      await expect(result).resolves.toMatchObject({ supported: false, code: "probe_unavailable", reason: expect.stringMatching(/cancel/i) });
      const cleanupDeadline = performance.now() + 1500;
      while (true) {
        try { process.kill(pid, 0); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") break; throw error; }
        if (performance.now() >= cleanupDeadline) throw new Error("isolated runtime still running after cancellation");
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    } finally {
      abort.abort();
      await result;
    }
  });

  it("reports an extension's load-time problem without waiting for the full budget", async () => {
    const bin = fakeRuntime("reported-problem", `
if (process.argv.includes("--version")) { console.log("1.7.0"); process.exit(0); }
require("node:fs").writeFileSync(process.env.CAFE_PROBE_OUT + ".error", "cannot inspect this tool surface");
setInterval(() => {}, 1000);
`);
    const result = await probeReadonlyRuntime(bin, "pi", extension, { home: join(root, "reported-home"), probeScript: PROBE, deadlineMs: 650 });
    expect(result).toMatchObject({ supported: false, code: "probe_protocol_error", reason: expect.stringMatching(/cannot inspect this tool surface/) });
  });

  it("classifies a leaked tool, a wrong version, a silent runtime and a broken document", async () => {
    const home = join(root, "failure-home");
    writeFileSync(join(root, "leak-marker"), "1");
    expect(await probeReadonlyRuntime(runtime("leak-pi", "1.6.0"), "pi", extension, { home, probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS }))
      .toMatchObject({ supported: false, code: "tool_leak" });
    // #230: a leaking runtime is a tool leak whether or not its version is tested; the probe runs first.
    expect(await probeReadonlyRuntime(runtime("leak-future-pi", "1.7.0"), "pi", extension, { home, probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS }))
      .toMatchObject({ supported: false, code: "tool_leak" });
    rmSync(join(root, "leak-marker"));
    // #230: a different MAJOR is fail-closed even when isolation passes (a new major may ship a
    // write tool the probe cannot see), and the reason names the binary and the tested major.
    const future = await probeReadonlyRuntime(runtime("future-pi", "2.0.0"), "pi", extension, { home, probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS });
    expect(future).toMatchObject({ supported: false, code: "unsupported_runtime" });
    expect(future.binary).toContain("future-pi/pi");
    expect(future.reason).toContain("future-pi/pi");
    // Round 172: a --version that did not answer (a timeout on a busy machine) is transient, retried
    // like a probe timeout, never reported as an untested major.
    expect(await probeReadonlyRuntime(runtime("slow-version-pi", "1.7.0", { versionFails: true }), "pi", extension, { home, probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS }))
      .toMatchObject({ supported: false, code: "probe_timeout", reason: expect.stringMatching(/--version.*elapsed .*ms.*exit 1/) });
    // #230: a bump within the tested major (pi 1.6 → 1.7, omp 19.0 → 19.1) passes — the isolation
    // probe already proved the tool surface, so only a new major stays fail-closed.
    expect(await probeReadonlyRuntime(runtime("minor-pi", "1.6.9"), "pi", extension, { home, probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS }))
      .toMatchObject({ supported: true, protocol: 1 });
    expect(await probeReadonlyRuntime(runtime("minor-pi", "1.7.0"), "pi", extension, { home, probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS }))
      .toMatchObject({ supported: true, protocol: 1 });
    expect(await probeReadonlyRuntime(runtime("silent-pi", "1.6.0", { silent: true }), "pi", extension, { home, probeScript: PROBE, deadlineMs: 600 }))
      .toMatchObject({ supported: false, code: "probe_timeout", reason: expect.stringMatching(/awaiting extension.*elapsed .*ms.*budget 600 ms/) });
    expect(await probeReadonlyRuntime(runtime("broken-pi", "1.6.0", { broken: true }), "pi", extension, { home, probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS }))
      .toMatchObject({ supported: false, code: "probe_protocol_error" });
    expect(await probeReadonlyRuntime(runtime("missing-ext", "1.6.0"), "pi", join(root, "absent.js"), { home, probeScript: PROBE }))
      .toMatchObject({ supported: false, code: "extension_not_found" });
  });

  it("does not interpret the tail of oversized output as a version", async () => {
    const bin = fakeRuntime("noisy-version", `
const fs = require("node:fs");
if (process.argv.includes("--version")) {
  fs.writeSync(1, "unrecognized version\\n" + " ".repeat(100_000) + "1.7.0\\n");
  process.exit(0);
}
const tools = process.argv[process.argv.indexOf("--tools") + 1].split(",");
const out = process.env.CAFE_PROBE_OUT;
fs.writeFileSync(out + ".tmp", JSON.stringify({ protocol: 1, agent: "pi", tools, all: tools }));
fs.renameSync(out + ".tmp", out);
setInterval(() => {}, 1000);
`);
    const result = await probeReadonlyRuntime(bin, "pi", extension, { home: join(root, "noisy-home"), probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS });
    expect(result).toMatchObject({ supported: false, code: "probe_protocol_error", reason: expect.stringMatching(/--version.*exceeded/) });
  });

  it("does not block the event loop while a runtime is probed", async () => {
    const home = join(root, "nonblocking-home");
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 25);
    try {
      const result = await probeReadonlyRuntime(runtime("nonblocking-pi", "1.6.0", { silent: true }), "pi", extension, { home, probeScript: PROBE, deadlineMs: 600 });
      expect(result).toMatchObject({ supported: false, code: "probe_timeout" });
    } finally {
      clearInterval(timer);
    }
    // The silent probe lasts at least its 600 ms deadline; a blocking probe lets at most one tick through.
    expect(ticks).toBeGreaterThanOrEqual(5);
  });

  it("keeps the expected set in one table", () => {
    expect(readonlyToolArgs("pi", "/x")).toContain(expectedReadonlyTools("pi").join(","));
    expect(readonlyToolArgs("omp", "/x")).toContain(expectedReadonlyTools("omp").join(","));
    // v4-21: a read-only member reads a clipped answer in full through cafe_result (no shell).
    expect(expectedReadonlyTools("pi")).toContain("cafe_result");
    expect(expectedReadonlyTools("omp")).toContain("cafe_result");
  });

  it.each([["pi", ".pi/agent/models.json"], ["omp", ".omp/agent/models.yml"]] as const)(
    "gives %s a model of its own in the empty profile and leaves the worker's own model choice alone (#473)", async (agent, file) => {
      const bin = runtime(`model-${agent}`, agent === "pi" ? "1.7.0" : "19.4.1", { agent, needsModel: file });
      const args = ["--mode", "rpc", "--no-session", ...readonlyToolArgs(agent, extension), "--provider", "mycorp", "--model", "foo"];
      const result = await probeReadonlyRuntime(bin, agent, extension, { home: join(root, `model-home-${agent}`), probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS, args });
      expect(result, JSON.stringify(result)).toMatchObject({ supported: true });
      expect(result.launch?.args).toEqual(args);

      // A settings directory that leads elsewhere is refused, and nothing is written there.
      const home = join(root, `model-link-${agent}`);
      const outside = join(root, `model-outside-${agent}`);
      mkdirSync(join(home, "runtime-probe-home"), { recursive: true, mode: 0o700 });
      mkdirSync(outside);
      symlinkSync(outside, join(home, "runtime-probe-home", `.${agent}`));
      expect(await probeReadonlyRuntime(bin, agent, extension, { home, probeScript: PROBE, deadlineMs: PASS_DEADLINE_MS, args }))
        .toMatchObject({ supported: false, reason: expect.stringContaining("symlink") });
      expect(readdirSync(outside)).toEqual([]);
    });

  it.runIf(REAL_RUNTIMES)("passes the real Pi runtime when it is installed", async (ctx) => {
    // #232: npx/vitest put node_modules/.bin first on PATH, where an older pi (1.5.2) shadows the
    // installed one and made this a stable red. #273: the fix is to take node_modules out of the
    // PATH the runtime sees — then a launcher script (pi's own managed launcher, a terminal shim
    // that re-resolves `pi`) can only reach an installed pi, so it no longer has to be skipped, and
    // the first candidate on PATH is never the end of the search.
    const cleanPath = (process.env.PATH ?? "").split(delimiter).filter((dir) => dir && !dir.includes(`${sep}node_modules${sep}`)).join(delimiter);
    let realPi: string | undefined;
    for (const dir of cleanPath.split(delimiter)) {
      try { accessSync(join(dir, "pi"), constants.X_OK); realPi = realpathSync(join(dir, "pi")); break; } catch { /* next */ }
    }
    if (!realPi) return ctx.skip(`no installed pi on PATH outside node_modules (${cleanPath})`);
    const savedPath = process.env.PATH;
    process.env.PATH = cleanPath;
    try {
      const version = spawnSync(realPi, ["--version"], { encoding: "utf8", timeout: 5000 });
      expect(version.status, `${realPi} --version: ${version.stderr}`).toBe(0);
      const match = /\b(\d+\.\d+)\.\d+\b/.exec(`${version.stdout}${version.stderr}`);
      expect(match?.[1]).toBeDefined();
      const result = await probeReadonlyRuntime(realPi, "pi", SOURCE_EXTENSION, {
        home: join(root, "real-pi-home"), probeScript: PROBE, deadlineMs: REAL_RUNTIME_DEADLINE_MS, path: cleanPath,
        // #473: a model only the person's own profile knows does not fail the isolated check.
        args: ["--mode", "rpc", "--no-session", ...readonlyToolArgs("pi", SOURCE_EXTENSION), "--model", "mycorp/foo"],
      });
      expect(result, JSON.stringify(result)).toMatchObject({ supported: true, protocol: 1, binary: realPi, runtimeVersion: match![1] });
      expect(result.tools?.sort()).toEqual(expectedReadonlyTools("pi").sort());
      // #284: the cafe tools know their own parameters on the installed pi.
      expect(result.toolProblem).toBeUndefined();
      expect(result.cafeToolParams?.cafe_ask).toContain("body");
      expect(result.cafeToolParams?.cafe_reply).toContain("finalResult");
    } finally {
      process.env.PATH = savedPath;
    }
  }, 75_000);

  // #287: omp 19.4 loads the extension (no pi-tui import) and, with the allowlist, registers exactly
  // the read-only tools, so it passes. An omp that still registers a write tool (19.0) stays
  // fail-closed. Either way the verdict must follow the tool set the runtime reported.
  it.runIf(REAL_RUNTIMES)("judges a real OMP by the tool set it registers (pass only on exactly the allowlist)", async (ctx) => {
    // #273: a missing precondition is a SKIP, never an early return (vitest books that as passed).
    if (!existsSync(BUNDLED_EXTENSION)) return ctx.skip(`${BUNDLED_EXTENSION} is missing; run npm run build:release first`);
    const version = spawnSync("omp", ["--version"], { encoding: "utf8" });
    if (version.status !== 0) return ctx.skip(`omp is not runnable (${version.error?.message ?? `exit ${version.status}`})`);
    const result = await probeReadonlyRuntime("omp", "omp", BUNDLED_EXTENSION, {
      home: join(root, "real-omp-home"), probeScript: PROBE, deadlineMs: REAL_RUNTIME_DEADLINE_MS,
      args: ["--mode", "rpc", "--no-session", ...readonlyToolArgs("omp", BUNDLED_EXTENSION), "--model", "mycorp/foo"],
    });
    if (result.supported) expect([...(result.tools ?? [])].sort()).toEqual([...expectedReadonlyTools("omp")].sort());
    else expect(result, JSON.stringify(result)).toMatchObject({ code: "tool_leak" });
    expect(result.code, JSON.stringify(result)).not.toBe("probe_protocol_error");
    // #284: omp maps `typebox` to its own Type, whose objects have no `properties`; the cafe tools
    // must still know their parameter names there (they come from the shape cafe wrote). The
    // read-only argv above may stop omp before the extension reports, so load it once without the
    // tool allowlist: that run is a tool leak by design, but the extension's report rides along.
    const loaded = await probeReadonlyRuntime("omp", "omp", BUNDLED_EXTENSION, {
      home: join(root, "real-omp-home"), probeScript: PROBE, deadlineMs: REAL_RUNTIME_DEADLINE_MS,
      args: ["--mode", "rpc", "--no-session", "--no-extensions", "-e", BUNDLED_EXTENSION],
    });
    expect(loaded, JSON.stringify(loaded)).toMatchObject({ supported: false, code: "tool_leak" });
    expect(loaded.toolProblem).toBeUndefined();
    expect(loaded.cafeToolParams?.cafe_ask).toContain("body");
    expect(loaded.cafeToolParams?.cafe_reply).toContain("finalResult");
  }, 100_000);
});
