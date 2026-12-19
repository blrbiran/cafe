import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LABEL, assertServiceInstallable, installManagedService, installService, retargetInstalledService, serviceFile, servicePath, startOrRunDaemon, uninstallService } from "../packages/cli/src/service.ts";
import { lockServiceJob, serviceJob } from "../packages/cli/src/service-job.ts";
import type { ServiceJobRunner, ServiceJobRunnerResult } from "../packages/cli/src/service-job.ts";
import { readFileImage } from "../packages/daemon/src/proc/file-image.ts";

const spec = { node: "/opt/node/bin/node", bin: "/repo/packages/cli/bin/cafe.js", cafeHome: "/u/.cafe", path: "/opt/node/bin:/usr/bin", home: "/u" };

const ok = (stdout = ""): ServiceJobRunnerResult => ({ ok: true, stdout, stderr: "" });
const missing = (): ServiceJobRunnerResult => ({ ok: false, stdout: "", stderr: "Could not find service" });

/** A stateful launchd double: the file is real, the loaded definition is what the test says. */
function fakeLaunchd(file: string, home: string, initial?: { home: string; node: string; path: string; bin?: string; active?: boolean }, opts: { disabled?: boolean } = {}) {
  let loaded = initial;
  let disabled = opts.disabled === true;
  const commands: string[][] = [];
  const target = `gui/${process.getuid?.() ?? 501}/${LABEL}`;
  const runner = (cmd: string[]): ServiceJobRunnerResult => {
    commands.push(cmd);
    if (cmd[0] !== "launchctl") return { ok: false, stdout: "", stderr: "unexpected command" };
    if (cmd[1] === "print" && cmd[2] === `gui/${process.getuid?.() ?? 501}`) return ok("domain");
    if (cmd[1] === "print" && cmd[2] === target) {
      if (!loaded) return missing();
      const bin = loaded.bin ?? spec.bin;
      return ok(`${loaded.active ? "state = running\npid = 4242" : "state = not running"}\nprogram = ${loaded.node}\narguments = {\n\t${loaded.node}\n\t${bin}\n\tdaemon\n\trun\n}\npath = ${file}\nCAFE_HOME => ${loaded.home}`);
    }
    if (cmd[1] === "bootout") { loaded = undefined; return ok(); }
    if (cmd[1] === "print-disabled") return ok(`disabled services = {\n${disabled ? `\t"${LABEL}" => disabled\n` : ""}}`);
    if (cmd[1] === "enable" && cmd[2] === target) { disabled = false; return ok(); }
    // Real launchd refuses to load a disabled label this way.
    if (cmd[1] === "bootstrap" && disabled) return { ok: false, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
    if (cmd[1] === "bootstrap") {
      const content = readFileSync(file, "utf8");
      const args = [...(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(content)?.[1] ?? "").matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => m[1]!);
      loaded = {
        home: /<key>CAFE_HOME<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(content)![1]!,
        node: args[0]!,
        bin: args[1]!,
        path: /<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(content)![1]!,
      };
      return ok();
    }
    if (cmd[1] === "kickstart") return ok();
    return { ok: false, stdout: "", stderr: `unexpected launchctl ${cmd.slice(1).join(" ")}` };
  };
  return { runner, commands, file, home, loaded: () => loaded, disabled: () => disabled };
}

describe("guarded idle launchd start", () => {
  it.each([
    { state: "not running", overrides: '"someone.else" => disabled', expected: true },
    { state: "not running", overrides: `"${LABEL}" => enabled`, expected: true },
    { state: "waiting", overrides: '', expected: false },
    { state: "not running\npid = 123", overrides: '', expected: false },
    { state: "not running", overrides: `"${LABEL}" => disabled`, expected: "disabled" },
    { state: "not running", overrides: `"${LABEL}" => unknown`, expected: "readback" },
    { state: "not running", overrides: '', change: true, expected: "changed" },
    { state: "not running", overrides: '', disabledAfterReadback: true, expected: "disabled" },
    { state: "not running", overrides: '', budgetExpires: true, expected: "deadline" },
  ])("uses only affirmative idle and override evidence ($state, $expected)", ({ state, overrides, expected, change, disabledAfterReadback, budgetExpires }) => {
    const home = mkdtempSync(join(tmpdir(), "cafe-guarded-job-"));
    const f = serviceFile({ ...spec, home, cafeHome: home, platform: "darwin" });
    mkdirSync(dirname(f.file), { recursive: true });
    writeFileSync(f.file, f.content);
    const original = readFileImage(f.file)!;
    const fake = fakeLaunchd(f.file, home, { home, node: spec.node, bin: spec.bin, path: spec.path });
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    let disabled = false;
    const opts = { platform: "darwin" as const, accountHome: home, lockDir: join(home, "locks"), runner: (cmd: string[]) => {
      if (cmd[1] === "print-disabled") {
        if (change) writeFileSync(f.file, f.content + "\n");
        if (disabledAfterReadback) disabled = true;
        if (budgetExpires) clock.mockReturnValue(1000);
        return ok(`disabled services = {\n\t${overrides}\n\t}`);
      }
      const result = fake.runner(cmd);
      return { ...result, stdout: result.stdout.replace("state = not running", `state = ${state}${disabled ? "\ndisabled = true" : ""}`) };
    } };
    const { locked, release } = lockServiceJob(serviceJob(home, opts)!, opts);
    try {
      const start = () => locked.startIdleLaunchd(home, original, () => {}, 1000);
      if (typeof expected === "boolean") expect(start()).toBe(expected);
      else expect(start).toThrow(new RegExp(expected));
    } finally {
      release();
      clock.mockRestore();
      rmSync(home, { recursive: true, force: true });
      expect(fake.commands.filter((cmd) => cmd[1] === "kickstart")).toHaveLength(expected === true ? 1 : 0);
    }
  });
});

describe("autostart service files", () => {
  it("writes a launchd agent that restarts only after a crash", () => {
    const f = serviceFile({ ...spec, platform: "darwin" });
    expect(f.file).toBe(`/u/Library/LaunchAgents/${LABEL}.plist`);
    expect(f.content).toContain("<string>/opt/node/bin/node</string>\n    <string>/repo/packages/cli/bin/cafe.js</string>\n    <string>daemon</string>\n    <string>run</string>");
    expect(f.content).toContain("<key>SuccessfulExit</key><false/>");
    expect(f.content).toContain("<key>CAFE_HOME</key><string>/u/.cafe</string>");
    // Raw stdout/stderr goes to its own file; daemon.log is written by the daemon itself (#66).
    expect(f.content).toContain("<string>/u/.cafe/daemon.stdout.log</string>");
    expect(f.load[0]!.slice(0, 2)).toEqual(["launchctl", "bootstrap"]);
  });

  it("writes a systemd user unit on Linux", () => {
    const f = serviceFile({ ...spec, platform: "linux" });
    expect(f.file).toBe("/u/.config/systemd/user/cafe.service");
    expect(f.content).toContain('ExecStart="/opt/node/bin/node" "/repo/packages/cli/bin/cafe.js" daemon run');
    expect(f.content).toContain("Restart=on-failure");
    expect(f.load).toEqual([
      ["systemctl", "--user", "daemon-reload"],
      ["systemctl", "--user", "enable", "cafe.service"],
      ["systemctl", "--user", "start", "cafe.service"],
    ]);
  });

  it("keeps PATH entries that outlive the terminal session", () => {
    const p = servicePath(
      "/u/.cmuxterm/cmux-cli-shims/020F/:/opt/node/bin:/tmp/x:/var/folders/ab/T/y:/gone:/usr/bin:/opt/node/bin",
      (d) => d !== "/gone",
      "/var/folders/ab/T",
    );
    expect(p).toBe("/opt/node/bin:/usr/bin");
  });

  it("starts the daemon through the service only when it is installed for this CAFE_HOME", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const file = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    let manualStarts = 0;
    const start = (runner: ServiceJobRunner) =>
      startOrRunDaemon("/u/.cafe", { platform: "darwin", accountHome: home, runner }, () => { manualStarts++; });
    expect(start(fakeLaunchd(file, "/u/.cafe").runner).kind).toBe("manual");

    const f = serviceFile({ ...spec, home, platform: "darwin" });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, f.content);
    const loaded = fakeLaunchd(file, "/u/.cafe", { home: "/u/.cafe", node: spec.node, path: spec.path });
    expect(start(loaded.runner).kind).toBe("managed");
    expect(loaded.commands.map((c) => c[1]).filter((name) => name !== "print")).toEqual(["kickstart"]);

    // A job for another Home is never started; the observation is foreign.
    const foreign = fakeLaunchd(file, "/other/.cafe", { home: "/other/.cafe", node: spec.node, path: spec.path });
    writeFileSync(file, serviceFile({ ...spec, cafeHome: "/other/.cafe", home, platform: "darwin" }).content);
    expect(start(foreign.runner).kind).toBe("manual");
    expect(foreign.commands.every((cmd) => cmd[1] === "print")).toBe(true);

    // A matching job that refuses to start is an error, not a silent fallback.
    const failing = fakeLaunchd(file, "/u/.cafe", { home: "/u/.cafe", node: spec.node, path: spec.path });
    writeFileSync(file, f.content);
    const refuse = (cmd: string[]): ServiceJobRunnerResult => cmd[1] === "kickstart"
      ? { ok: false, stdout: "", stderr: "not loaded" }
      : failing.runner(cmd);
    expect(() => start(refuse)).toThrow(/kickstart/);
    expect(manualStarts).toBe(2);
  });

  it("refuses other platforms with a hint", () => {
    expect(() => serviceFile({ ...spec, platform: "win32" })).toThrow(/cafe daemon start/);
  });

  it("retargets an installed service at current/ so the first update starts the new code", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const file = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const entry = "/u/.cafe/current/bin/cafe.js";
    const opts = { platform: "darwin" as const, home, node: spec.node, path: spec.path };

    // Nothing installed for this CAFE_HOME: the caller spawns the release itself.
    const absent = fakeLaunchd(file, "/u/.cafe");
    expect(retargetInstalledService("/u/.cafe", entry, { ...opts, runner: absent.runner })).toBe("absent");

    const old = serviceFile({ ...spec, home, platform: "darwin" });
    mkdirSync(dirname(old.file), { recursive: true });
    writeFileSync(old.file, old.content);
    // A service installed for another CAFE_HOME is refused.
    const foreign = fakeLaunchd(file, "/other/.cafe", { home: "/other/.cafe", node: spec.node, path: spec.path });
    writeFileSync(file, serviceFile({ ...spec, cafeHome: "/other/.cafe", home, platform: "darwin" }).content);
    expect(() => retargetInstalledService("/u/.cafe", entry, { ...opts, runner: foreign.runner })).toThrow(/service_job_foreign/);

    // Old entry installed: rewrite it to current/bin/cafe.js and reload.
    writeFileSync(file, old.content);
    const fake = fakeLaunchd(file, "/u/.cafe", { home: "/u/.cafe", node: spec.node, path: spec.path });
    expect(retargetInstalledService("/u/.cafe", entry, { ...opts, runner: fake.runner })).toBe("retargeted");
    expect(readFileSync(old.file, "utf8")).toContain(`<string>${entry}</string>`);
    expect(fake.commands.map((c) => c[1]).filter((name) => name !== "print")).toEqual(["bootout", "bootstrap"]);

    // Already pointed at current: only restart, so it loads the new release.
    fake.commands.length = 0;
    expect(retargetInstalledService("/u/.cafe", entry, { ...opts, runner: fake.runner })).toBe("retargeted");
    expect(fake.commands.map((c) => c[1]).filter((name) => name !== "print")).toEqual(["kickstart"]);
  });

  it("keeps the installed service's PATH and node when retargeting", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const file = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const old = serviceFile({ ...spec, home, platform: "darwin" });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, old.content);
    const fake = fakeLaunchd(file, "/u/.cafe", { home: "/u/.cafe", node: spec.node, path: spec.path });
    expect(retargetInstalledService("/u/.cafe", "/u/.cafe/current/bin/cafe.js", { platform: "darwin", home, runner: fake.runner })).toBe("retargeted");
    const written = readFileSync(file, "utf8");
    expect(written).toContain("<string>/opt/node/bin/node</string>");
    expect(written).toContain("<key>PATH</key><string>/opt/node/bin:/usr/bin</string>");
  });

  it("checks ownership before the role, shutdown or the service write", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const file = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const f = serviceFile({ ...spec, home, platform: "darwin" });
    const fake = fakeLaunchd(file, "/u/.cafe");
    let touched = 0;
    await expect(installManagedService(f, {
      verifyRunning: async () => { throw new Error("the daemon belongs to another CAFE_HOME"); },
      shutdown: async () => { touched++; },
      waitStopped: async () => { touched++; },
      prepare: () => { touched++; },
    }, { platform: "darwin", accountHome: home, runner: fake.runner })).rejects.toThrow(/another CAFE_HOME/);
    expect(touched).toBe(0);
    expect(existsSync(file)).toBe(false);
  });

  it("prepares the role once every check passed, before the old daemon stops or the definition changes (#386)", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-prepare-"));
    const f = serviceFile({ ...spec, home, cafeHome: home, platform: "darwin" });
    const fake = fakeLaunchd(f.file, home);
    const order: string[] = [];
    let running = true;
    await installManagedService(f, {
      verifyRunning: async () => { order.push("verify"); return running; },
      shutdown: async () => { order.push("shutdown"); running = false; },
      waitStopped: async () => {},
      prepare: () => { order.push(`prepare:${existsSync(f.file) ? "definition" : "none"}`); },
    }, { runner: fake.runner });
    expect(order.indexOf("prepare:none")).toBeGreaterThan(order.indexOf("verify"));
    expect(order.indexOf("prepare:none")).toBeLessThan(order.indexOf("shutdown"));
    expect(order.filter((step) => step.startsWith("prepare"))).toHaveLength(1);
    expect(fake.loaded()).toMatchObject({ home, bin: spec.bin });
  });

  it.each(["unchanged", "loaded"])("handles a fresh bootstrap failure with %s state and never undoes the prepared role (#386)", async (state) => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-recover-"));
    const f = serviceFile({ ...spec, home, cafeHome: home, platform: "darwin" });
    const cfg = join(home, "config.yml");
    writeFileSync(cfg, "# keep the operator's comment\nmode: daemon\n", { mode: 0o640 });
    const fake = fakeLaunchd(f.file, home);
    const runner: ServiceJobRunner = (cmd) => {
      if (cmd[1] !== "bootstrap") return fake.runner(cmd);
      if (state === "loaded") fake.runner(cmd);
      return { ok: false, stdout: "", stderr: "bootstrap refused" };
    };
    await expect(installManagedService(f, {
      verifyRunning: async () => false,
      shutdown: async () => { throw new Error("unexpected shutdown"); },
      waitStopped: async () => {},
      prepare: () => writeFileSync(cfg, "mode: root\n"),
    }, { runner })).rejects.toMatchObject({
      code: state === "unchanged" ? "service_install_failed" : "service_install_recovery_required",
      message: expect.stringContaining("bootstrap refused"),
    });
    expect(readFileSync(cfg, "utf8")).toBe("mode: root\n");
    expect(existsSync(f.file)).toBe(state !== "unchanged");
    expect(readdirSync(home).some((entry) => entry.startsWith("install-recovery-"))).toBe(false);
  });

  it.each(["active", "starting", "idle", "unloaded", "restart-fails", "unload-fails"] as const)("recovers a rejected launchd replacement from %s", async (state) => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-owned-recovery-"));
    const old = serviceFile({ ...spec, home, cafeHome: home, platform: "darwin" });
    const candidate = serviceFile({ ...spec, home, cafeHome: home, platform: "darwin", bin: "/candidate/cafe.js" });
    const priorDefinition = `${old.content}\n<!-- installed by the owner -->\n`;
    const priorConfig = "# keep the original bytes\nmode: daemon\n";
    const cfg = join(home, "config.yml");
    mkdirSync(dirname(old.file), { recursive: true });
    writeFileSync(old.file, priorDefinition, { mode: 0o640 });
    writeFileSync(cfg, priorConfig, { mode: 0o600 });
    const active = state !== "idle" && state !== "unloaded";
    const fake = fakeLaunchd(old.file, home, state === "unloaded" ? undefined : { ...spec, home, active: active && state !== "starting" });
    const pids: number[] = [];
    const runner: ServiceJobRunner = (cmd) => {
      if (cmd[1] === "bootout" && state === "unload-fails") return { ok: false, stdout: "", stderr: "unload refused" };
      if (cmd[1] !== "bootstrap") return fake.runner(cmd);
      if (readFileSync(old.file, "utf8") === candidate.content) {
        return { ok: false, stdout: "", stderr: "candidate bootstrap refused" };
      }
      expect(readFileSync(cfg, "utf8")).toBe(priorConfig);
      expect(readFileSync(old.file, "utf8")).toBe(priorDefinition);
      if (state === "restart-fails") return { ok: false, stdout: "", stderr: "previous bootstrap refused" };
      const result = fake.runner(cmd);
      fake.loaded()!.active = true;
      return result;
    };
    await expect(installManagedService(candidate, {
      verifyRunning: async (pid?: number) => {
        if (state === "starting" && fake.loaded() && pid === undefined) fake.loaded()!.active = true;
        if (pid !== undefined) pids.push(pid);
        return !!fake.loaded()?.active;
      },
      shutdown: async () => { if (state !== "unload-fails") fake.loaded()!.active = false; },
      waitStopped: async () => {},
    }, { runner })).rejects.toMatchObject({
      code: ["restart-fails", "idle"].includes(state) ? "service_install_recovery_required" : "service_install_failed",
      message: expect.stringContaining(state.startsWith("unload-") ? "unload refused" : "candidate bootstrap refused"),
    });
    // #386: the install transaction never reads or writes config.yml.
    expect(readFileSync(cfg, "utf8")).toBe(priorConfig);
    expect(readFileSync(old.file, "utf8")).toBe(priorDefinition);
    expect(statSync(old.file).mode & 0o777).toBe(0o640);
    if (state === "active" || state === "starting" || state === "unload-fails") {
      expect(fake.loaded()).toMatchObject({ bin: spec.bin, active: true });
      expect(pids).toContain(4242);
    } else expect(fake.loaded()).toBeUndefined();
  });

  it("never stops a job whose final manager read no longer agrees with its definition", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-replacement-"));
    const f = serviceFile({ ...spec, home, cafeHome: home, platform: "darwin" });
    mkdirSync(dirname(f.file), { recursive: true });
    writeFileSync(f.file, f.content);
    const fake = fakeLaunchd(f.file, home, { ...spec, home, active: true });
    let afterHealth: number | undefined;
    const runner: ServiceJobRunner = (cmd) => {
      if (cmd[1] === "print" && cmd[2]?.endsWith(`/${LABEL}`) && afterHealth !== undefined && ++afterHealth === 3) {
        fake.loaded()!.home = "/another-home";
      }
      return fake.runner(cmd);
    };
    await expect(installManagedService(f, {
      verifyRunning: async () => { afterHealth = 0; return false; },
      shutdown: async () => { throw new Error("unexpected shutdown"); }, waitStopped: async () => {},
    }, { runner })).rejects.toMatchObject({ code: "service_install_recovery_required" });
    expect(fake.commands.some((cmd) => cmd[1] === "bootout")).toBe(false);
    expect(readFileSync(f.file, "utf8")).toBe(f.content);
    expect(existsSync(join(home, "config.yml"))).toBe(false);
  });

  it("installs without changing or requiring a regular config when the role is left alone", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-config-link-"));
    writeFileSync(join(home, "settings.yml"), "mode: daemon\n");
    symlinkSync("settings.yml", join(home, "config.yml"));
    const f = serviceFile({ ...spec, home, cafeHome: home, platform: "darwin" });
    const fake = fakeLaunchd(f.file, home);
    await installManagedService(f, {
      verifyRunning: async () => false, shutdown: async () => { throw new Error("unexpected shutdown"); }, waitStopped: async () => {},
    }, { runner: fake.runner });
    expect(fake.loaded()).toMatchObject({ home, bin: spec.bin });
    expect(readFileSync(join(home, "settings.yml"), "utf8")).toBe("mode: daemon\n");
  });

  it("lifts a launchd disable override when installing, and only when one is there (Round 164)", async () => {
    const hooks = { verifyRunning: async () => false, shutdown: async () => { throw new Error("unexpected shutdown"); }, waitStopped: async () => {} };
    for (const disabled of [true, false]) {
      const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
      const f = serviceFile({ ...spec, home, cafeHome: home, platform: "darwin" });
      const fake = fakeLaunchd(f.file, home, undefined, { disabled });
      await expect(installManagedService(f, hooks, { runner: fake.runner })).resolves.toEqual({ reenabled: disabled });
      expect(fake.loaded()).toMatchObject({ home });
      expect(fake.disabled()).toBe(false);
      const verbs = fake.commands.map((c) => c[1]);
      expect(verbs.includes("enable")).toBe(disabled);
      if (disabled) expect(verbs.indexOf("enable")).toBeLessThan(verbs.indexOf("bootstrap"));
    }
  });

  it("starts an installed launchd job that is not loaded, but never one the person disabled (Round 164)", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const f = serviceFile({ ...spec, home, platform: "darwin" });
    mkdirSync(dirname(f.file), { recursive: true });
    writeFileSync(f.file, f.content);
    const opts = { platform: "darwin" as const, accountHome: home };
    const spawn = () => { throw new Error("unexpected manual spawn"); };
    const unloaded = fakeLaunchd(f.file, spec.cafeHome);
    expect(startOrRunDaemon(spec.cafeHome, { ...opts, runner: unloaded.runner }, spawn)).toEqual({ kind: "managed" });
    expect(unloaded.loaded()).toMatchObject({ home: spec.cafeHome });
    expect(unloaded.commands.some((c) => c[1] === "kickstart")).toBe(false);

    const disabled = fakeLaunchd(f.file, spec.cafeHome, undefined, { disabled: true });
    expect(() => startOrRunDaemon(spec.cafeHome, { ...opts, runner: disabled.runner }, spawn)).toThrow(/service_job_disabled[\s\S]*next: cafe daemon install/);
    expect(disabled.loaded()).toBeUndefined();
    expect(disabled.commands.some((c) => c[1] === "bootstrap" || c[1] === "enable")).toBe(false);
  });

  it("previews only an absent or owned job without writing a definition or lock (#386)", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const f = serviceFile({ ...spec, home, platform: "darwin" });
    const lockDir = join(home, "job-locks");
    const absent = fakeLaunchd(f.file, spec.cafeHome);
    const opts = { accountHome: home, lockDir };
    expect(() => assertServiceInstallable(f, { ...opts, runner: absent.runner })).not.toThrow();
    expect(existsSync(f.file)).toBe(false);
    expect(existsSync(lockDir)).toBe(false);

    mkdirSync(dirname(f.file), { recursive: true });
    const foreign = serviceFile({ ...spec, cafeHome: "/other/.cafe", home, platform: "darwin" });
    writeFileSync(f.file, foreign.content);
    expect(() => assertServiceInstallable(f, { ...opts, runner: absent.runner })).toThrow(/service_job_foreign/);
    expect(readFileSync(f.file, "utf8")).toBe(foreign.content);

    writeFileSync(f.file, f.content);
    expect(() => assertServiceInstallable(f, { ...opts, runner: absent.runner })).not.toThrow();
    const unreadable = (): ServiceJobRunnerResult => ({ ok: false, stdout: "", stderr: "operation not permitted" });
    expect(() => assertServiceInstallable(f, { ...opts, runner: unreadable })).toThrow(/service_job_unknown/);
    expect(readFileSync(f.file, "utf8")).toBe(f.content);
    expect(existsSync(lockDir)).toBe(false);
    expect(absent.commands.every((command) => command[1] === "print")).toBe(true);
  });

  it("decides and spawns under the same service-job lock", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const file = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const opts = { platform: "darwin" as const, accountHome: home, label: LABEL };
    const fake = fakeLaunchd(file, "/u/.cafe");
    const job = serviceJob("/u/.cafe", { ...opts, file })!;
    let spawns = 0;
    const spawn = () => {
      // The critical section must extend through the actual launch callback, not just inspect().
      expect(() => lockServiceJob(job, opts).release()).toThrow(/service_job_busy/);
      spawns++;
      return "manual-child";
    };
    const launchOptions = { ...opts, runner: (command: string[]) => {
      expect(() => lockServiceJob(job, opts).release()).toThrow(/service_job_busy/);
      return fake.runner(command);
    } };
    expect(startOrRunDaemon("/u/.cafe", launchOptions, spawn)).toEqual({ kind: "manual", started: "manual-child" });
    expect(spawns).toBe(1);

    const observations = fake.commands.length;
    expect(observations).toBeGreaterThan(0);
    const held = lockServiceJob(job, opts);
    try {
      expect(() => startOrRunDaemon("/u/.cafe", launchOptions, spawn)).toThrow(/service_job_busy/);
    } finally {
      held.release();
    }
    expect(fake.commands.length).toBe(observations);
    expect(spawns).toBe(1);

    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, serviceFile({ ...spec, home, platform: "darwin" }).content);
    const loaded = fakeLaunchd(file, "/u/.cafe", { home: "/u/.cafe", node: spec.node, path: spec.path });
    expect(startOrRunDaemon("/u/.cafe", { ...opts, runner: loaded.runner }, spawn)).toEqual({ kind: "managed" });
    expect(spawns).toBe(1);
  });

  it("never launches manually when the manager still has a job but its file is missing", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const file = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const loaded = fakeLaunchd(file, "/u/.cafe", { home: "/u/.cafe", node: spec.node, path: spec.path });
    let spawns = 0;
    expect(() => startOrRunDaemon("/u/.cafe", { platform: "darwin", accountHome: home, runner: loaded.runner }, () => { spawns++; })).toThrow(/service_job_unknown/);
    expect(spawns).toBe(0);
  });

  it.each([
    "Failed to connect to bus: No medium found",
    "Failed to connect to user scope bus via local transport: $DBUS_SESSION_BUS_ADDRESS and $XDG_RUNTIME_DIR not defined (try using --machine=…)",
    "Failed to connect to user scope bus via local transport: No such file or directory",
  ])("preserves standalone startup for a standard session without a bus: %s", (stderr) => {
    const accountHome = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const opts = { platform: "linux" as const, accountHome, uid: 2_147_483_646 };
    const job = serviceJob("/u/.cafe", opts)!;
    const disconnected = () => ({ ok: false, stdout: "", stderr });
    const launch = () => startOrRunDaemon("/u/.cafe", { ...opts, runner: disconnected }, () => "child");
    vi.stubEnv("XDG_RUNTIME_DIR", undefined);
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", undefined);
    try {
      expect(launch()).toEqual({ kind: "manual", started: "child" });
      // Installing from such a login says why and what to do instead of "check CAFE_HOME" (Round 164).
      const unit = serviceFile({ ...spec, cafeHome: "/u/.cafe", home: accountHome, platform: "linux" });
      expect(() => assertServiceInstallable(unit, { ...opts, runner: disconnected })).toThrow(/systemd --user is not running for this login[\s\S]*enable-linger/);
      vi.stubEnv("XDG_RUNTIME_DIR", join(accountHome, "unverified-session"));
      expect(launch).toThrow(/service_job_unknown/);
      vi.stubEnv("XDG_RUNTIME_DIR", undefined);
      mkdirSync(dirname(job.file), { recursive: true });
      writeFileSync(job.file, '[Service]\nEnvironment="CAFE_HOME=/u/.cafe"\n');
      expect(launch).toThrow(/service_job_unknown/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("installs and uninstalls through the job lock, keeping the definition when the stop is unverified", () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const file = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const f = serviceFile({ ...spec, home, platform: "darwin" });
    const fake = fakeLaunchd(file, "/u/.cafe");
    installService(f, { platform: "darwin", accountHome: home, runner: fake.runner });
    expect(existsSync(file)).toBe(true);
    expect(fake.loaded()?.home).toBe("/u/.cafe");
    expect(uninstallService(f, { platform: "darwin", accountHome: home, runner: fake.runner })).toBe(true);
    expect(existsSync(file)).toBe(false);

    // A manager that never drops the job must not lose its definition.
    writeFileSync(file, f.content);
    const stuck = fakeLaunchd(file, "/u/.cafe", { home: "/u/.cafe", node: spec.node, path: spec.path });
    const unverifiable = (cmd: string[]): ServiceJobRunnerResult => cmd[1] === "bootout" ? ok() : stuck.runner(cmd);
    expect(() => uninstallService(f, { platform: "darwin", accountHome: home, runner: unverifiable })).toThrow(/service_stop_unverified/);
    expect(existsSync(file)).toBe(true);
  });
});
