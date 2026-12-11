import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeServiceJob, serviceJob, unitObjectPath, type ServiceJobIdentity, type ServiceJobRunner } from "../packages/cli/src/service-job.ts";
import { serviceFile, startOrRunDaemon } from "../packages/cli/src/service.ts";

const HOME = "/Users/me/.cafe";

beforeEach(() => {
  vi.stubEnv("XDG_RUNTIME_DIR", undefined);
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", undefined);
});
afterEach(() => vi.unstubAllEnvs());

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

const SHOW_PROPS = " --no-pager -p Id -p LoadState -p ActiveState -p MainPID -p UnitFileState -p FragmentPath -p DropInPaths -p NeedDaemonReload";
const showCommand = (label: string) => `systemctl --user show ${label}${SHOW_PROPS}`;
const busctlCommand = (label: string, json = true) =>
  `busctl --user ${json ? "--json=short " : ""}get-property org.freedesktop.systemd1 ${unitObjectPath(label)} org.freedesktop.systemd1.Service ExecStart Environment`;
const execJson = (argv: string[], records = 1) => JSON.stringify({
  type: "a(sasbttttuii)",
  data: Array.from({ length: records }, () => [argv[0], argv, false, 1, 2, 0, 0, 0, 0, 0]),
});
const envJson = (env: string[]) => JSON.stringify({ type: "as", data: env });

/** `systemctl show` text for a loaded unit; the effective definition comes from busctl. */
function show(load: string, extra = ""): string {
  return `Id=cafe.service\nLoadState=${load}\nActiveState=active\nMainPID=7\nUnitFileState=enabled\nDropInPaths=\nNeedDaemonReload=no\n${extra}`;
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
    const absent = runnerOf({ [showCommand(j.label)]: { ok: true, stdout: "Id=cafe.service\nLoadState=not-found\nActiveState=inactive\nMainPID=0\nFragmentPath=\nUnitFileState=\nDropInPaths=\nNeedDaemonReload=no\n" } });
    expect(observeServiceJob(j, HOME, absent).kind).toBe("absent");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\nEnvironment="PATH=/opt/node/bin:/usr/bin"\n`);
    const disabled = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: `Id=cafe.service\nLoadState=loaded\nActiveState=inactive\nMainPID=0\nUnitFileState=disabled\nFragmentPath=${file}\nDropInPaths=\nNeedDaemonReload=no\n` },
      [busctlCommand(j.label)]: { ok: true, stdout: `${execJson(["/opt/node", "/x/cafe.js", "daemon", "run"])}\n${envJson([`CAFE_HOME=${HOME}`, "PATH=/opt/node/bin:/usr/bin"])}` },
    });
    expect(observeServiceJob(j, HOME, disabled)).toMatchObject({ kind: "owned", active: false, enabled: false });
    const failed = runnerOf({ [showCommand(j.label)]: { ok: false, stdout: "", stderr: "Failed to connect to bus" } });
    expect(observeServiceJob(j, HOME, failed).kind).toBe("unknown");
  });

  it("round-trips a Home with spaces through the generated unit", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    const home = "/tmp/cafe fixture & probe";
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${home}"\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({ [showCommand(j.label)]: { ok: true, stdout: "Id=cafe.service\nLoadState=not-found\nActiveState=inactive\nMainPID=0\nFragmentPath=\nUnitFileState=\nDropInPaths=\nNeedDaemonReload=no\n" } });
    expect(observeServiceJob(j, home, runner)).toMatchObject({ kind: "owned", home });
  });

  it("a loaded job without its persistent definition is unknown, not owned", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: `Id=cafe.service\nLoadState=loaded\nActiveState=inactive\nMainPID=0\nUnitFileState=disabled\nFragmentPath=${file}\nDropInPaths=\nNeedDaemonReload=no\n` },
      [busctlCommand(j.label)]: { ok: true, stdout: `${execJson(["/opt/node", "/x/cafe.js", "daemon", "run"])}\n${envJson([`CAFE_HOME=${HOME}`])}` },
    });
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
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: `Id=cafe.service\nLoadState=loaded\nActiveState=active\nMainPID=7\nUnitFileState=enabled\nFragmentPath=${file}\nDropInPaths=\nNeedDaemonReload=yes\n` },
    });
    expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
  });
});

describe("linux effective definition", () => {
  it("uses systemd's canonical label encoding", () => {
    expect(unitObjectPath("9_unit.service")).toBe("/org/freedesktop/systemd1/unit/_39_5funit_2eservice");
  });

  it("does not trust a generated path that systemd can substitute at launch", () => {
    const d = dir();
    const f = serviceFile({ home: d, platform: "linux", node: "/opt/node", bin: "/x/${RELEASE}/cafe.js", cafeHome: HOME, path: "/usr/bin" });
    const file = join(d, "cafe.service");
    writeFileSync(file, f.content);
    const j = job("linux", { file, accountHome: d });
    expect(observeServiceJob(j, HOME, loaded(j, file, ["/opt/node", "/x/${RELEASE}/cafe.js", "daemon", "run"], [`CAFE_HOME=${HOME}`, "PATH=/usr/bin"])).kind).toBe("unknown");
  });

  it.each([
    `[Unit]\nExecStart=/opt/node /x/cafe.js daemon run\nEnvironment=CAFE_HOME=${HOME}\n`,
    `[Service]\nExecStart=/opt/node /x/cafe.js daemon stop\nEnvironment=CAFE_HOME=${HOME}\n`,
    `[Service]\nEnvironment=CAFE_HOME=${HOME}\n`,
  ])("does not claim an unloaded file without a supported service definition", (content) => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, content);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({ [showCommand(j.label)]: { ok: true, stdout: "Id=cafe.service\nLoadState=not-found\nActiveState=inactive\nMainPID=0\nUnitFileState=\nFragmentPath=\nDropInPaths=\nNeedDaemonReload=no\n" } });
    expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
  });

  it.each(["MainPID=7", "DropInPaths=", "NeedDaemonReload=no"])("refuses incomplete manager state without %s", (field) => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart=/opt/node /x/cafe.js daemon run\nEnvironment=CAFE_HOME=${HOME}\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`).replace(`${field}\n`, "") },
      [busctlCommand(j.label)]: { ok: true, stdout: `${execJson(["/opt/node", "/x/cafe.js", "daemon", "run"])}\n${envJson([`CAFE_HOME=${HOME}`])}` },
    });
    expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
  });

  function loaded(j: ServiceJobIdentity, file: string, execStart: string[], environment: string[], extra = "") {
    return runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n${extra}`) },
      [busctlCommand(j.label)]: { ok: true, stdout: `${execJson(execStart)}\n${envJson(environment)}` },
    });
  }

  it("preserves spaces inside an argument", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe install/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const argv = ["/opt/node", "/x/cafe install/cafe.js", "daemon", "run"];
    expect(observeServiceJob(j, HOME, loaded(j, file, argv, [`CAFE_HOME=${HOME}`]))).toMatchObject({
      kind: "owned", bin: "/x/cafe install/cafe.js",
    });
  });

  it("treats an empty or multi-record ExecStart as unverifiable", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const empty = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`) },
      [busctlCommand(j.label)]: { ok: true, stdout: `{"type":"a(sasbttttuii)","data":[]}\n${envJson([`CAFE_HOME=${HOME}`])}` },
    });
    expect(observeServiceJob(j, HOME, empty).kind).toBe("unknown");
    const many = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`) },
      [busctlCommand(j.label)]: { ok: true, stdout: `${execJson(["/opt/node", "/x/cafe.js", "daemon", "run"], 2)}\n${envJson([`CAFE_HOME=${HOME}`])}` },
    });
    expect(observeServiceJob(j, HOME, many).kind).toBe("unknown");
  });

  it("falls back to typed property text when busctl does not support --json", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`) },
      [busctlCommand(j.label, true)]: { ok: false, stderr: "Unknown option --json (see --help)" },
      [busctlCommand(j.label, false)]: {
        ok: true,
        stdout: `a(sasbttttuii) 1 "/opt/node" 4 "/opt/node" "/x/cafe.js" "daemon" "run" false 1 2 0 0 0 0 0\nas 1 "CAFE_HOME=${HOME}"\n`,
      },
    });
    expect(observeServiceJob(j, HOME, runner)).toMatchObject({ kind: "owned", home: HOME });
  });

  it("refuses an alias before reading the service definition", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`).replace("Id=cafe.service", "Id=alias.service") },
    });
    expect(observeServiceJob(j, HOME, runner)).toMatchObject({ kind: "unknown", detail: expect.stringContaining("alias") });
  });

  it("a bus failure is unverifiable and never authorizes a manual launch", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`) },
      [busctlCommand(j.label)]: { ok: false, stderr: "Failed to connect to bus: No such file or directory" },
    });
    expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
    let spawns = 0;
    expect(() => startOrRunDaemon(HOME, { platform: "linux", accountHome: d, uid: 501, file, runner }, () => { spawns++; })).toThrow(/service_job_unknown/);
    expect(spawns).toBe(0);
  });

  it("keeps a Home with spaces and an empty argument exactly", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    const home = "/tmp/cafe fixture & probe";
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${home}"\n`);
    const j = job("linux", { file, accountHome: d });
    expect(observeServiceJob(j, home, loaded(j, file, ["/opt/node", "/x/cafe.js", "daemon", "run"], [`CAFE_HOME=${home}`]))).toMatchObject({ kind: "owned", home });
    // An empty argument that is only on disk is a real drift, not noise.
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" "daemon" "run" ""\nEnvironment="CAFE_HOME=${home}"\n`);
    expect(observeServiceJob(j, home, loaded(j, file, ["/opt/node", "/x/cafe.js", "daemon", "run"], [`CAFE_HOME=${home}`])).kind).toBe("unknown");
  });

  it("does not use the displayed Environment text as the definition", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: `${show("loaded", `FragmentPath=${file}\n`)}Environment="CAFE_HOME=/other/.cafe"\n` },
      [busctlCommand(j.label)]: { ok: true, stdout: `${execJson(["/opt/node", "/x/cafe.js", "daemon", "run"])}\n${envJson([`CAFE_HOME=${HOME}`])}` },
    });
    expect(observeServiceJob(j, HOME, runner)).toMatchObject({ kind: "owned", home: HOME });
  });

  it("rejects malformed typed property text instead of slicing it", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const cases = [
      // two records
      `a(sasbttttuii) 2 "/p" 4 "/opt/node" "/x/cafe.js" "daemon" "run" false 1 2 3 4 5 6 7\nas 1 "CAFE_HOME=${HOME}"`,
      // truncated scalar tail
      `a(sasbttttuii) 1 "/opt/node" 4 "/opt/node" "/x/cafe.js" "daemon" "run"\nas 1 "CAFE_HOME=${HOME}"`,
      // count does not match the tokens
      `a(sasbttttuii) 1 "/opt/node" 5 "/opt/node" "/x/cafe.js" "daemon" "run" false 1 2 3 4 5 6 7\nas 1 "CAFE_HOME=${HOME}"`,
      // unterminated quote
      `a(sasbttttuii) 1 "/opt/node" 4 "/opt/node" "/x/cafe.js" "daemon" "run false 1 2 3 4 5 6 7\nas 1 "CAFE_HOME=${HOME}"`,
      // an extra property type we never asked for
      `a(sasbttttuii) 1 "/opt/node" 4 "/opt/node" "/x/cafe.js" "daemon" "run" false 1 2 3 4 5 6 7\na{sv} 0`,
    ];
    for (const stdout of cases) {
      const runner = runnerOf({
        [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`) },
        [busctlCommand(j.label, true)]: { ok: false, stderr: "Unknown option --json (see --help)" },
        [busctlCommand(j.label, false)]: { ok: true, stdout },
      });
      expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
    }
  });

  it("decodes escapes once, left to right", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`) },
      [busctlCommand(j.label, true)]: { ok: false, stderr: "Unknown option --json (see --help)" },
      [busctlCommand(j.label, false)]: {
        ok: true,
        stdout: `a(sasbttttuii) 1 "/opt/node" 4 "\\x2fopt\\x2fnode" "/x/cafe.js" "daemon" "run" false 1 2 3 4 5 6 7\nas 1 "CAFE_HOME=${HOME}"`,
      },
    });
    expect(observeServiceJob(j, HOME, runner)).toMatchObject({ kind: "owned", node: "/opt/node" });
    const literalHome = String.raw`/tmp/cafe \x41 = `;
    writeFileSync(file, String.raw`[Service]
ExecStart="/opt/node" "/x/cafe.js" daemon run
Environment="CAFE_HOME=/tmp/old"
Environment="CAFE_HOME=/tmp/cafe \\x41 = "
`);
    const literal = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`) },
      [busctlCommand(j.label, true)]: { ok: false, stderr: "busctl: unrecognized option '--json=short'" },
      [busctlCommand(j.label, false)]: {
        ok: true,
        stdout: String.raw`a(sasbttttuii) 1 "/opt/node" 4 "/opt/node" "/x/cafe.js" "daemon" "run" false 1 2 3 4 5 6 7
as 1 "CAFE_HOME=/tmp/cafe \\x41 = "`,
      },
    });
    expect(observeServiceJob(j, literalHome, literal)).toMatchObject({ kind: "owned", home: literalHome });
  });

  it("treats a loaded unit without FragmentPath as unverifiable", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=${HOME}"\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded") },
      [busctlCommand(j.label)]: { ok: true, stdout: `${execJson(["/opt/node", "/x/cafe.js", "daemon", "run"])}\n${envJson([`CAFE_HOME=${HOME}`])}` },
    });
    expect(observeServiceJob(j, HOME, runner).kind).toBe("unknown");
  });

  it("a foreign job with drifted arguments is still foreign", () => {
    const d = dir();
    const file = join(d, "cafe.service");
    writeFileSync(file, `[Service]\nExecStart="/opt/node" "/x/cafe.js" daemon run\nEnvironment="CAFE_HOME=/other/.cafe"\n`);
    const j = job("linux", { file, accountHome: d });
    const runner = runnerOf({
      [showCommand(j.label)]: { ok: true, stdout: show("loaded", `FragmentPath=${file}\n`) },
      [busctlCommand(j.label)]: { ok: true, stdout: `${execJson(["/opt/node", "/x/cafe.js", "daemon", "run", "--root"])}\n${envJson([`CAFE_HOME=/other/.cafe`])}` },
    });
    expect(observeServiceJob(j, HOME, runner)).toMatchObject({ kind: "foreign", home: "/other/.cafe" });
  });
});