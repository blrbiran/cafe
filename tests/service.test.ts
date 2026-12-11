import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LABEL, installManagedService, installService, retargetInstalledService, serviceFile, servicePath, startInstalledService, uninstallService } from "../packages/cli/src/service.ts";
import type { ServiceJobRunnerResult } from "../packages/cli/src/service-job.ts";

const spec = { node: "/opt/node/bin/node", bin: "/repo/packages/cli/bin/cafe.js", cafeHome: "/u/.cafe", path: "/opt/node/bin:/usr/bin", home: "/u" };

const ok = (stdout = ""): ServiceJobRunnerResult => ({ ok: true, stdout, stderr: "" });
const missing = (): ServiceJobRunnerResult => ({ ok: false, stdout: "", stderr: "Could not find service" });

/** A stateful launchd double: the file is real, the loaded definition is what the test says. */
function fakeLaunchd(file: string, home: string, initial?: { home: string; node: string; path: string; active?: boolean }) {
  let loaded = initial;
  const commands: string[][] = [];
  const target = `gui/${process.getuid?.() ?? 501}/${LABEL}`;
  const runner = (cmd: string[]): ServiceJobRunnerResult => {
    commands.push(cmd);
    if (cmd[0] !== "launchctl") return { ok: false, stdout: "", stderr: "unexpected command" };
    if (cmd[1] === "print" && cmd[2] === `gui/${process.getuid?.() ?? 501}`) return ok("domain");
    if (cmd[1] === "print" && cmd[2] === target) {
      return loaded ? ok(`${loaded.active ? "state = running\npid = 4242" : "state = not running"}\nprogram = ${loaded.node}\npath = ${file}\nCAFE_HOME => ${loaded.home}`) : missing();
    }
    if (cmd[1] === "bootout") { loaded = undefined; return ok(); }
    if (cmd[1] === "bootstrap") {
      const content = readFileSync(file, "utf8");
      loaded = {
        home: /<key>CAFE_HOME<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(content)![1]!,
        node: /<key>ProgramArguments<\/key>\s*<array>\s*<string>([\s\S]*?)<\/string>/.exec(content)![1]!,
        path: /<key>PATH<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(content)![1]!,
      };
      return ok();
    }
    if (cmd[1] === "kickstart") return ok();
    return { ok: false, stdout: "", stderr: `unexpected launchctl ${cmd.slice(1).join(" ")}` };
  };
  return { runner, commands, file, home, loaded: () => loaded };
}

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
    expect(f.load.at(-1)).toEqual(["systemctl", "--user", "enable", "--now", "cafe.service"]);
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
    const fake = fakeLaunchd(file, "/u/.cafe");
    expect(startInstalledService("/u/.cafe", "darwin", home, fake.runner)).toBe("absent");

    const f = serviceFile({ ...spec, home, platform: "darwin" });
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, f.content);
    fake.loaded();
    const loaded = fakeLaunchd(file, "/u/.cafe", { home: "/u/.cafe", node: spec.node, path: spec.path });
    expect(startInstalledService("/u/.cafe", "darwin", home, loaded.runner)).toBe("started");
    expect(loaded.commands.map((c) => c[1]).filter((name) => name !== "print")).toEqual(["kickstart"]);

    // A job for another Home is never started; the observation is foreign.
    const foreign = fakeLaunchd(file, "/other/.cafe", { home: "/other/.cafe", node: spec.node, path: spec.path });
    writeFileSync(file, serviceFile({ ...spec, cafeHome: "/other/.cafe", home, platform: "darwin" }).content);
    expect(startInstalledService("/u/.cafe", "darwin", home, foreign.runner)).toBe("foreign");
    expect(foreign.commands.every((cmd) => cmd[1] === "print")).toBe(true);

    // A matching job that refuses to start is an error, not a silent fallback.
    const failing = fakeLaunchd(file, "/u/.cafe", { home: "/u/.cafe", node: spec.node, path: spec.path });
    writeFileSync(file, f.content);
    const refuse = (cmd: string[]): ServiceJobRunnerResult => cmd[1] === "kickstart"
      ? { ok: false, stdout: "", stderr: "not loaded" }
      : failing.runner(cmd);
    expect(() => startInstalledService("/u/.cafe", "darwin", home, refuse)).toThrow(/kickstart/);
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

  it("checks ownership before config, shutdown or the service write", async () => {
    const home = mkdtempSync(join(tmpdir(), "cafe-svc-"));
    const file = join(home, "Library", "LaunchAgents", `${LABEL}.plist`);
    const f = serviceFile({ ...spec, home, platform: "darwin" });
    const fake = fakeLaunchd(file, "/u/.cafe");
    let touched = 0;
    await expect(installManagedService(f, {
      verifyRunning: async () => { throw new Error("the daemon belongs to another CAFE_HOME"); },
      shutdown: async () => { touched++; },
      waitStopped: async () => { touched++; },
      setRoot: () => { touched++; },
    }, { platform: "darwin", accountHome: home, runner: fake.runner })).rejects.toThrow(/another CAFE_HOME/);
    expect(touched).toBe(0);
    expect(existsSync(file)).toBe(false);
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
