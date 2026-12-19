import { describe, expect, it } from "vitest";
import { runtimeVersionCheck } from "../packages/cli/src/doctor.ts";

// r48: at load 100+ `claude --version` timed out and doctor said "claude not on PATH".
describe("doctor runtime version line (r48)", () => {
  const err = (code: string) => Object.assign(new Error(`spawnSync claude ${code}`), { code });
  it("says missing only when the binary is not found", () => {
    expect(runtimeVersionCheck("claude", "--agent claude", { error: err("ENOENT"), status: null })).toMatchObject({ level: "warn", detail: "claude not on PATH (an Agent here runs --agent claude)" });
  });
  it("calls a runtime this Home does not use optional, not a warning (Round 164)", () => {
    expect(runtimeVersionCheck("codex", "--agent codex", { error: err("ENOENT"), status: null }, false))
      .toMatchObject({ level: "ok", detail: "codex is not installed (optional: only for --agent codex)", next: "install codex and sign in", missing: true });
  });
  it("says slow, not missing, on a timeout", () => {
    const line = runtimeVersionCheck("claude", "--agent claude", { error: err("ETIMEDOUT"), status: null });
    expect(line).toMatchObject({ level: "warn" });
    expect(line.detail).toMatch(/did not answer within 3 s/);
    expect(line.detail).not.toMatch(/not on PATH/);
  });
  it("reports the version when it answers", () => {
    expect(runtimeVersionCheck("claude", "--agent claude", { status: 0, stdout: "2.1.332 (Claude Code)\n" })).toMatchObject({ level: "ok", detail: "2.1.332 (Claude Code)" });
  });
});
