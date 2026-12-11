import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { observeServiceJob, serviceJob, type ServiceJobIdentity, type ServiceJobRunner } from "../packages/cli/src/service-job.ts";

const HOME = "/Users/me/.cafe";

function job(platform: "darwin" | "linux", files: { file: string; accountHome: string }): ServiceJobIdentity {
  return serviceJob(HOME, { platform, accountHome: files.accountHome, uid: 501, file: files.file })!;
}

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), "cafe-job-"));
  return d;
}

function runnerOf(responses: Record<string, { ok: boolean; stdout?: string; stderr?: string }>): ServiceJobRunner {
  return (cmd) => {
    const hit = responses[cmd.join(" ")];
    if (!hit) return { ok: false, stdout: "", stderr: `unexpected command: ${cmd.join(" ")}` };
    return { ok: hit.ok, stdout: hit.stdout ?? "", stderr: hit.stderr ?? "" };
  };
}

describe("service job observation", () => {
  it("a missing job is absent only when the manager is readable and says it does not exist", () => {
    const d = dir();
    const j = job("darwin", { file: join(d, "missing.plist"), accountHome: d });
    const runner = runnerOf({
      "launchctl print gui/501": { ok: true, stdout: "domain" },
      "launchctl print gui/501/dev.cafe.daemon": { ok: false, stderr: "Could not find service" },
    });
    expect(observeServiceJob(j, HOME, runner)).toMatchObject({ kind: "absent" });
  });

  it("a manager error is unknown even when the definition file is missing", () => {
    const d = dir();
    const j = job("darwin", { file: join(d, "missing.plist"), accountHome: d });
    const runner = runnerOf({
      "launchctl print gui/501": { ok: true, stdout: "domain" },
      "launchctl print gui/501/dev.cafe.daemon": { ok: false, stderr: "Bad request" },
    });
    expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
    const unreadable = runnerOf({ "launchctl print gui/501": { ok: false, stderr: "denied" } });
    expect(observeServiceJob(j, HOME, unreadable).kind).toBe("unknown");
  });

  it("an installed but unloaded definition is still owned, not absent", () => {
    const d = dir();
    const file = join(d, "dev.cafe.daemon.plist");
    writeFileSync(file, `<key>Label</key><string>dev.cafe.daemon</string><key>EnvironmentVariables</key><dict><key>CAFE_HOME</key><string>${HOME}</string></dict>`);
    const j = job("darwin", { file, accountHome: d });
    const runner = runnerOf({
      "launchctl print gui/501": { ok: true, stdout: "domain" },
      "launchctl print gui/501/dev.cafe.daemon": { ok: false, stderr: "Could not find service" },
    });
    expect(observeServiceJob(j, HOME, runner)).toMatchObject({ kind: "owned", home: HOME, active: false, enabled: false });
  });

  it("loaded and on-disk definitions that disagree are unknown", () => {
    const d = dir();
    const file = join(d, "dev.cafe.daemon.plist");
    writeFileSync(file, `<key>CAFE_HOME</key><string>${HOME}</string>`);
    const j = job("darwin", { file, accountHome: d });
    const runner = runnerOf({
      "launchctl print gui/501": { ok: true, stdout: "domain" },
      "launchctl print gui/501/dev.cafe.daemon": { ok: true, stdout: "state = running\npid = 42\nCAFE_HOME => /other/.cafe" },
    });
    expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
  });

  it("a job for another Home is foreign, loaded or unloaded", () => {
    const d = dir();
    const file = join(d, "dev.cafe.daemon.plist");
    writeFileSync(file, `<key>CAFE_HOME</key><string>/other/.cafe</string>`);
    const j = job("darwin", { file, accountHome: d });
    const unloaded = runnerOf({
      "launchctl print gui/501": { ok: true, stdout: "domain" },
      "launchctl print gui/501/dev.cafe.daemon": { ok: false, stderr: "Could not find service" },
    });
    expect(observeServiceJob(j, HOME, unloaded)).toMatchObject({ kind: "foreign", home: "/other/.cafe" });
  });

  it("linux tells not-found, disabled and manager failure apart", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    const j = job("linux", { file, accountHome: d });
    const base = `systemctl --user show ${j.label}`;
    const props = " --no-pager -p LoadState -p ActiveState -p SubState -p MainPID -p UnitFileState -p FragmentPath -p DropInPaths -p NeedDaemonReload -p Environment -p ExecStart";
    const absent = runnerOf({ [`${base}${props}`]: { ok: true, stdout: "LoadState=not-found\nActiveState=inactive\nMainPID=0\nFragmentPath=\nUnitFileState=\nNeedDaemonReload=no\nEnvironment=\n" } });
    expect(observeServiceJob(j, HOME, absent).kind).toBe("absent");
    const disabled = (() => {
      writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\nEnvironment="PATH=/opt/node/bin:/usr/bin"\n`);
      return runnerOf({ [`${base}${props}`]: { ok: true, stdout: `LoadState=loaded\nActiveState=inactive\nMainPID=0\nUnitFileState=disabled\nFragmentPath=${file}\nDropInPaths=\nNeedDaemonReload=no\nEnvironment="CAFE_HOME=${HOME}"\nExecStart={ path=/opt/node ; argv[]=/opt/node /x/cafe.js daemon run }\n` } });
    })();
    expect(observeServiceJob(j, HOME, disabled)).toMatchObject({ kind: "owned", active: false, enabled: false });
    const failed = runnerOf({ [`${base}${props}`]: { ok: false, stdout: "", stderr: "Failed to connect to bus" } });
    expect(observeServiceJob(j, HOME, failed).kind).toBe("unknown");
  });

  it("round-trips a Home with spaces through the generated unit", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    const home = "/tmp/cafe fixture & probe";
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${home}"\n`);
    const j = job("linux", { file, accountHome: d });
    const command = `systemctl --user show ${j.label} --no-pager -p LoadState -p ActiveState -p SubState -p MainPID -p UnitFileState -p FragmentPath -p DropInPaths -p NeedDaemonReload -p Environment -p ExecStart`;
    const runner = runnerOf({ [command]: { ok: true, stdout: "LoadState=not-found\nActiveState=inactive\nMainPID=0\nFragmentPath=\nUnitFileState=\nNeedDaemonReload=no\nEnvironment=\n" } });
    expect(observeServiceJob(j, home, runner)).toMatchObject({ kind: "owned", home });
  });

  it("a loaded job without its persistent definition is unknown, not owned", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    const j = job("linux", { file, accountHome: d });
    const command = `systemctl --user show ${j.label} --no-pager -p LoadState -p ActiveState -p SubState -p MainPID -p UnitFileState -p FragmentPath -p DropInPaths -p NeedDaemonReload -p Environment -p ExecStart`;
    const runner = runnerOf({ [command]: { ok: true, stdout: `LoadState=loaded\nActiveState=inactive\nMainPID=0\nUnitFileState=disabled\nFragmentPath=${file}\nDropInPaths=\nNeedDaemonReload=no\nEnvironment="CAFE_HOME=${HOME}"\nExecStart={ path=/opt/node ; argv[]=/opt/node /x/cafe.js daemon run }\n` } });
    expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
  });

  it.each([
    { description: "the generated argument vector", bin: "/x/cafe install/cafe.js", loadedBin: "/x/cafe install/cafe.js", diskTail: [], loadedTail: [], expected: "owned" },
    { description: "a different executable argument", bin: "/x/cafe.js", loadedBin: "/other/cafe.js", diskTail: [], loadedTail: [], expected: "unknown" },
    { description: "an extra loaded flag", bin: "/x/cafe.js", loadedBin: "/x/cafe.js", diskTail: [], loadedTail: ["--root"], expected: "unknown" },
    { description: "an extra flag in the plist", bin: "/x/cafe.js", loadedBin: "/x/cafe.js", diskTail: ["--root"], loadedTail: [], expected: "unknown" },
    { description: "an extra empty argument", bin: "/x/cafe.js", loadedBin: "/x/cafe.js", diskTail: [], loadedTail: [""], expected: "unknown" },
    { description: "trailing whitespace inside the command argument", bin: "/x/cafe.js", loadedBin: "/x/cafe.js", diskTail: [], loadedTail: [], run: "run ", expected: "unknown" },
  ])("checks the complete launchd argument vector: $description", ({ bin, loadedBin, diskTail, loadedTail, run, expected }) => {
    const d = dir();
    const file = join(d, "dev.cafe.daemon.plist");
    const node = "/opt/node";
    const declared = [node, bin, "daemon", "run", ...diskTail].map((arg) => `<string>${arg}</string>`).join("");
    const effective = [node, loadedBin, "daemon", run ?? "run", ...loadedTail].map((arg) => `\t\t${arg}`).join("\n");
    writeFileSync(file, `<key>ProgramArguments</key><array>${declared}</array><key>CAFE_HOME</key><string>${HOME}</string>`);
    const j = job("darwin", { file, accountHome: d });
    const runner = runnerOf({
      "launchctl print gui/501": { ok: true, stdout: "domain" },
      "launchctl print gui/501/dev.cafe.daemon": { ok: true, stdout: `state = not running\nprogram = ${node}\n\targuments = {\n${effective}\n\t}\npath = ${file}\nCAFE_HOME => ${HOME}` },
    });
    expect(observeServiceJob(j, HOME, runner).kind).toBe(expected);
  });

  it("linux reports an unreloaded definition as unknown", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    const j = job("linux", { file, accountHome: d });
    const command = `systemctl --user show ${j.label} --no-pager -p LoadState -p ActiveState -p SubState -p MainPID -p UnitFileState -p FragmentPath -p DropInPaths -p NeedDaemonReload -p Environment -p ExecStart`;
    const runner = runnerOf({ [command]: { ok: true, stdout: `LoadState=loaded\nActiveState=active\nMainPID=7\nUnitFileState=enabled\nFragmentPath=${file}\nDropInPaths=\nNeedDaemonReload=yes\nEnvironment="CAFE_HOME=${HOME}"\n` } });
    expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
  });
});