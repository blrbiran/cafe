import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installManagedService, serviceFile } from "../packages/cli/src/service.ts";
import type { ServiceJobRunner } from "../packages/cli/src/service-job.ts";

beforeEach(() => {
  vi.stubEnv("XDG_RUNTIME_DIR", undefined);
  vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", undefined);
});
afterEach(() => vi.unstubAllEnvs());

function fixture(options: { prepare?: boolean; prior?: boolean; fault?: "reload" | "enable-before" | "enable-after" | "start" | "edited" | "enable-ran" | "changed-pid"; queued?: boolean; enablement?: string } = {}) {
  const home = mkdtempSync(join(tmpdir(), "cafe-linux-install-"));
  const common = { platform: "linux" as const, node: "/node", cafeHome: home, home, path: "/usr/bin:/bin" };
  const old = serviceFile({ ...common, bin: "/old/cafe.js" });
  const next = serviceFile({ ...common, bin: "/new/cafe.js" });
  const config = join(home, "config.yml");
  const oldConfig = "# original bytes\nmode: daemon\n";
  writeFileSync(config, oldConfig);
  chmodSync(config, 0o640);
  if (options.prior) {
    mkdirSync(dirname(old.file), { recursive: true });
    writeFileSync(old.file, old.content);
    chmodSync(old.file, 0o640);
  }
  let loaded = options.prior ? old.content : undefined;
  let pid = options.prior ? 17 : 0;
  let enablement = options.enablement;
  let failed = false;
  const commands: string[] = [];
  const matchedPids: number[] = [];
  const ok = (stdout = "") => ({ ok: true, stdout, stderr: "" });
  const fail = (stderr: string) => ({ ok: false, stdout: "", stderr });
  const file = () => existsSync(next.file) ? readFileSync(next.file, "utf8") : undefined;
  const enabled = () => enablement ?? (file() ? "disabled" : "not-found");
  const runner: ServiceJobRunner = (cmd) => {
    const op = cmd[2]!;
    if (cmd[0] === "busctl") {
      const argv = [common.node, loaded === next.content ? "/new/cafe.js" : "/old/cafe.js", "daemon", "run"];
      return ok(`${JSON.stringify({ type: "a(sasbttttuii)", data: [[common.node, argv, false, 0, 0, 0, 0, 0, 0, 0]] })}\n${JSON.stringify({ type: "as", data: [`CAFE_HOME=${home}`, `PATH=${common.path}`] })}`);
    }
    if (op === "is-enabled") return { ok: !!enablement, stdout: `${enabled()}\n`, stderr: "" };
    if (op === "show") {
      const state = ["Id=cafe.service", `LoadState=${loaded ? "loaded" : "not-found"}`, `ActiveState=${pid ? "active" : "inactive"}`,
        `MainPID=${pid}`, `UnitFileState=${loaded ? enabled() : ""}`, `FragmentPath=${loaded ? next.file : ""}`, "DropInPaths=",
        `NeedDaemonReload=${loaded && loaded !== file() ? "yes" : "no"}`, `Job=${options.queued ? "981" : ""}`];
      if (options.fault === "enable-ran" && pid === 42) pid = 0;
      return ok(`${state.join("\n")}\n`);
    }
    commands.push(op);
    if (op === "stop") { pid = 0; return ok(); }
    if (op === "daemon-reload") {
      if ((options.fault === "reload" || options.fault === "changed-pid") && !failed) { failed = true; return fail("reload refused"); }
      loaded = file();
      return ok();
    }
    if (op === "enable") {
      if (options.fault === "enable-before") return fail("enable refused");
      enablement = "enabled";
      if (options.fault === "enable-ran") { pid = 42; writeFileSync(join(home, "candidate-wrote"), "retained"); }
      if (options.fault === "edited") {
        writeFileSync(config, "mode: root\n# concurrent edit\n");
        return fail("enable refused");
      }
      return options.fault === "enable-after" ? fail("enable refused after applying") : ok();
    }
    if (op === "disable") { enablement = undefined; return ok(); }
    if (op === "start") {
      pid = 42;
      if (options.fault === "start") { writeFileSync(join(home, "candidate-wrote"), "retained"); return fail("start not confirmed"); }
      return ok();
    }
    return fail(`unexpected systemd command: ${cmd.join(" ")}`);
  };
  let prepared = 0;
  const install = () => installManagedService(next, {
    prepare: options.prepare ? () => { prepared++; writeFileSync(config, "mode: root\n"); } : undefined,
    verifyRunning: async (expected) => {
      if (expected !== undefined) matchedPids.push(expected);
      const found = pid > 0 && (expected === undefined || expected === pid);
      if (options.fault === "changed-pid" && expected === 42) pid = 43;
      return found;
    },
    shutdown: async () => { pid = 0; }, waitStopped: async () => {},
  }, { runner });
  return { home, old, next, config, oldConfig, install, commands, matchedPids, file, enabled, pid: () => pid, prepared: () => prepared };
}

it.each(["enable-before", "enable-after"] as const)("restores a first Linux installation when %s fails", async (fault) => {
  const f = fixture({ fault });
  await expect(f.install()).rejects.toMatchObject({ code: "service_install_failed", message: expect.stringContaining("enable refused") });
  expect(readFileSync(f.config, "utf8")).toBe(f.oldConfig);
  expect(statSync(f.config).mode & 0o777).toBe(0o640);
  expect(f.file()).toBeUndefined();
  expect(f.enabled()).toBe("not-found");
  expect(f.commands).not.toContain("start");
  expect(f.commands.includes("disable")).toBe(fault === "enable-after");
});

it("restarts the old running disabled unit after a pre-start reload failure", async () => {
  const f = fixture({ prior: true, fault: "reload" });
  await expect(f.install()).rejects.toMatchObject({ code: "service_install_failed", message: expect.stringContaining("reload refused") });
  expect(f.file()).toBe(f.old.content);
  expect(statSync(f.old.file).mode & 0o777).toBe(0o640);
  expect(readFileSync(f.config, "utf8")).toBe(f.oldConfig);
  expect(f.enabled()).toBe("disabled");
  expect(f.pid()).toBe(42);
  expect(f.matchedPids).toEqual([17, 42]);
  expect(f.commands).not.toContain("enable");
});

it.each(["disabled", "enabled-runtime"])("starts an originally running replacement without changing %s", async (state) => {
  const f = fixture({ prior: true, enablement: state });
  await f.install();
  expect(f.file()).toBe(f.next.content);
  expect(f.enabled()).toBe(state);
  expect(f.pid()).toBe(42);
  expect(f.commands).not.toContain("enable");
});

it("keeps a candidate that may have written data before the failed start returned", async () => {
  const f = fixture({ fault: "start" });
  await expect(f.install()).rejects.toMatchObject({ code: "service_install_recovery_required", message: expect.stringContaining("start not confirmed") });
  expect(f.file()).toBe(f.next.content);
  expect(readFileSync(f.config, "utf8")).toBe(f.oldConfig);
  expect(readFileSync(join(f.home, "candidate-wrote"), "utf8")).toBe("retained");
  expect(f.commands).not.toContain("disable");
});

it("keeps a candidate observed running even when it exits before compensation", async () => {
  const f = fixture({ fault: "enable-ran" });
  await expect(f.install()).rejects.toMatchObject({ code: "service_install_recovery_required" });
  expect(f.pid()).toBe(0);
  expect(f.file()).toBe(f.next.content);
  expect(readFileSync(f.config, "utf8")).toBe(f.oldConfig);
  expect(readFileSync(join(f.home, "candidate-wrote"), "utf8")).toBe("retained");
  expect(f.commands).not.toContain("disable");
});

it("does not certify a restored unit whose PID changed after Health", async () => {
  const f = fixture({ prior: true, fault: "changed-pid" });
  await expect(f.install()).rejects.toMatchObject({ code: "service_install_recovery_required" });
  expect(f.file()).toBe(f.old.content);
  expect(f.pid()).toBe(43);
  expect(f.matchedPids).toEqual([17, 42]);
});

it("neither checks nor undoes a config edit made during the install (#386: config is not part of it)", async () => {
  const f = fixture({ fault: "edited" });
  await expect(f.install()).rejects.toMatchObject({ code: "service_install_failed", message: expect.stringContaining("enable refused") });
  expect(readFileSync(f.config, "utf8")).toContain("# concurrent edit");
  expect(f.file()).toBeUndefined();
  expect(f.enabled()).toBe("not-found");
});

it("keeps the prepared role while a failed first install is removed (#386)", async () => {
  const f = fixture({ prepare: true, fault: "enable-before" });
  await expect(f.install()).rejects.toMatchObject({ code: "service_install_failed", message: expect.stringContaining("enable refused") });
  expect(f.prepared()).toBe(1);
  expect(readFileSync(f.config, "utf8")).toBe("mode: root\n");
  expect(f.file()).toBeUndefined();
  expect(f.enabled()).toBe("not-found");
});

it("does not change the Home when an inactive unit already has a queued job", async () => {
  const f = fixture({ queued: true, prepare: true });
  await expect(f.install()).rejects.toThrow(/queued|transitional/i);
  expect(f.prepared()).toBe(0);
  expect(f.commands).toEqual([]);
  expect(readFileSync(f.config, "utf8")).toBe(f.oldConfig);
  expect(f.file()).toBeUndefined();
});
