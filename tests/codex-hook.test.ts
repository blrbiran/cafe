import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { codexHookPlan, codexHookState, installCodexHook, refreshCodexHook, uninstallCodexHook } from "../packages/cli/src/codex-hook.ts";
import { startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

// Round 162 (spec 2026-12-19 codex session join §3.2, §3.4): `cafe codex install` and the hook Codex runs.
const HOOK = resolve(dirname(fileURLToPath(import.meta.url)), "../packages/cli/bin/codex-hook.mjs");
const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures/fake-codex-tui.mjs");
const cleanup = useCleanup();

function homes() {
  const tmp = realpathSync(tempDir(cleanup, "cafe-codex-hook-"));
  const cafe = join(tmp, "cafe");
  const codex = join(tmp, "codex");
  mkdirSync(cafe);
  mkdirSync(codex);
  const env = { ...process.env, CODEX_HOME: codex };
  const plan = codexHookPlan(cafe, [process.execPath, HOOK], env);
  return { tmp, cafe, codex, env, plan };
}

const FOREIGN = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: "node ccmem.mjs session-start", timeout: 5 }] }], Stop: [{ hooks: [{ type: "command", command: "node ccmem.mjs stop" }] }] }, other: 1 };

describe("cafe codex install", () => {
  it("adds one fixed command for SessionStart and SessionEnd, keeps every other hook, and never duplicates", () => {
    const { cafe, plan, env } = homes();
    writeFileSync(plan.hooksFile, JSON.stringify(FOREIGN));
    chmodSync(plan.hooksFile, 0o640);
    installCodexHook(cafe, plan);
    installCodexHook(cafe, plan);
    const doc = JSON.parse(readFileSync(plan.hooksFile, "utf8"));
    expect(doc.other).toBe(1);
    expect(doc.hooks.Stop).toEqual(FOREIGN.hooks.Stop);
    expect(doc.hooks.SessionStart).toEqual([...FOREIGN.hooks.SessionStart, { hooks: [{ type: "command", command: plan.command, timeout: 10 }] }]);
    expect(doc.hooks.SessionEnd).toEqual([{ hooks: [{ type: "command", command: plan.command, timeout: 10 }] }]);
    expect(plan.command).toBe(`/bin/sh '${join(cafe, "codex", "hook.sh")}'`);
    expect(statSync(plan.hooksFile).mode & 0o777).toBe(0o640);
    expect(readFileSync(plan.script, "utf8")).toContain(`exec '${process.execPath}' '${HOOK}'`);
    expect(codexHookState(cafe, env).state).toBe("installed");

    uninstallCodexHook(plan);
    expect(JSON.parse(readFileSync(plan.hooksFile, "utf8"))).toEqual(FOREIGN);
    expect(existsSync(plan.script)).toBe(false);
    expect(codexHookState(cafe, env).state).toBe("absent");
  });

  it("writes a new hooks file, a symlinked one at its target, and refuses an invalid one untouched", () => {
    const { tmp, cafe, plan } = homes();
    installCodexHook(cafe, plan);
    expect(Object.keys(JSON.parse(readFileSync(plan.hooksFile, "utf8")).hooks)).toEqual(["SessionStart", "SessionEnd"]);

    const dotfiles = join(tmp, "dotfiles.json");
    writeFileSync(dotfiles, JSON.stringify(FOREIGN));
    const linked = homes();
    symlinkSync(dotfiles, linked.plan.hooksFile);
    installCodexHook(linked.cafe, linked.plan);
    expect(JSON.parse(readFileSync(dotfiles, "utf8")).hooks.SessionEnd).toHaveLength(1);

    const bad = homes();
    writeFileSync(bad.plan.hooksFile, "{not json");
    expect(() => installCodexHook(bad.cafe, bad.plan)).toThrow(/nothing was changed/);
    expect(readFileSync(bad.plan.hooksFile, "utf8")).toBe("{not json");
    expect(existsSync(bad.plan.script)).toBe(false);
    expect(codexHookState(bad.cafe, bad.env).state).toBe("broken");
  });

  it("--dry-run writes nothing", () => {
    const { cafe, plan } = homes();
    const r = installCodexHook(cafe, plan, true);
    expect(r.text).toContain(plan.command);
    expect(existsSync(plan.hooksFile)).toBe(false);
    expect(existsSync(plan.script)).toBe(false);
  });

  it("the daemon keeps a working node and hook entry, repairs a broken one, and does nothing when not installed", () => {
    const { tmp, cafe, plan, env } = homes();
    expect(refreshCodexHook(cafe, [process.execPath, HOOK])).toBe("absent");
    installCodexHook(cafe, plan);
    expect(refreshCodexHook(cafe, ["/elsewhere/node", "/elsewhere/codex-hook.mjs"])).toBe("unchanged");
    // A node upgrade removed the recorded node: the next daemon start writes its own; the command is the same.
    const oldNode = join(tmp, "old-node");
    writeFileSync(oldNode, "");
    uninstallCodexHook(plan);
    installCodexHook(cafe, codexHookPlan(cafe, [oldNode, HOOK], env));
    const before = readFileSync(plan.hooksFile, "utf8");
    spawnSync("rm", [oldNode]);
    expect(codexHookState(cafe, env).state).toBe("broken");
    expect(refreshCodexHook(cafe, [process.execPath, HOOK])).toBe("updated");
    expect(readFileSync(plan.script, "utf8")).toContain(`exec '${process.execPath}'`);
    expect(readFileSync(plan.hooksFile, "utf8")).toBe(before);
    expect(codexHookState(cafe, env).state).toBe("installed");
  });
});

describe("the Codex session hook", () => {
  async function setup() {
    const tmp = realpathSync(tempDir(cleanup, "cafe-codex-hook-run-"));
    const repo = join(tmp, "repo");
    const state = join(tmp, "state");
    const home = join(tmp, "home");
    for (const d of [repo, state, home]) mkdirSync(d);
    writeFileSync(join(repo, ".cafe"), "name: hooked\nrole: barista\ndescription: answers in the person's Codex session\n");
    writeFileSync(join(state, "threads.json"), JSON.stringify([{ id: "tui-1", cwd: repo }, { id: "exec-1", cwd: repo, originator: "codex_exec" }]));
    process.env.CAFE_CODEX_BIN = FAKE;
    process.env.FAKE_CODEX_STATE = state;
    cleanup.push(() => {
      delete process.env.CAFE_CODEX_BIN;
      delete process.env.FAKE_CODEX_STATE;
    });
    const root = await startDaemon("root", { mode: "root", noSupervisor: false });
    cleanup.push(root.stop);
    const env = { ...process.env, CAFE_HOME: home, CAFE_DAEMON: root.addr, CAFE_TOKEN: "t0k", CAFE_HEADLESS: "" };
    const log = join(home, "codex-hook.log");
    const hook = (input: object, extra: Record<string, string> = {}) => {
      const t0 = Date.now();
      const r = spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env: { ...env, ...extra }, encoding: "utf8" });
      return { status: r.status, ms: Date.now() - t0 };
    };
    const logged = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
    return { repo, root, hook, logged };
  }

  it("a TUI session joins at start and leaves at end; the hook returns before the work is done", async () => {
    const { repo, root, hook, logged } = await setup();
    const r = hook({ hook_event_name: "SessionStart", session_id: "tui-1", cwd: join(repo), source: "startup" });
    expect(r.status).toBe(0);
    await waitFor(() => root.daemon.supervisor!.list().some((w) => w.joinedThread === "tui-1"), 15_000);
    await waitFor(() => logged().includes("start tui-1: joined as hooked"));
    hook({ hook_event_name: "SessionEnd", session_id: "tui-1", cwd: repo, reason: "other" });
    await waitFor(() => root.daemon.supervisor!.list().length === 0, 15_000);
  }, 40_000);

  it("codex exec's threads, cafe's own app-servers, other events and directories without a .cafe do not join", async () => {
    const { repo, root, hook, logged } = await setup();
    hook({ hook_event_name: "SessionStart", session_id: "exec-1", cwd: repo, source: "startup" });
    await waitFor(() => logged().includes("start exec-1: not a Codex TUI session (originator codex_exec); not joining"), 15_000);
    // These never start a child at all, so nothing is logged.
    hook({ hook_event_name: "SessionStart", session_id: "tui-1", cwd: repo }, { CAFE_HEADLESS: "1" });
    hook({ hook_event_name: "Stop", session_id: "tui-1", cwd: repo });
    hook({ hook_event_name: "SessionStart", session_id: "tui-1", cwd: dirname(repo) });
    hook({ hook_event_name: "SessionStart", session_id: "bad id", cwd: repo });
    expect(spawnSync(process.execPath, [HOOK], { input: "not json", encoding: "utf8" }).status).toBe(0);
    await new Promise((r) => setTimeout(r, 1500));
    expect(logged().split("\n").filter(Boolean)).toHaveLength(1);
    expect(root.daemon.supervisor!.list()).toEqual([]);
  }, 40_000);
});
