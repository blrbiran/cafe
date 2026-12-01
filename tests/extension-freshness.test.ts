import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { extensionFreshness, freshnessAdvice, loadsExtension, memberFreshnessNote } from "../packages/cli/src/extension.ts";

// #222: `cafe extension status` said only installed / not installed. A terminal running an extension
// older than the CLI is the common cause of "my member behaves like the old build", and nothing said
// so. The status now reports the extension file's build time and flags an older copy.
const dir = () => mkdtempSync(join(tmpdir(), "cafe-ext-"));

describe("extension freshness (#222)", () => {
  it("reports the extension mtime and size", () => {
    const d = dir();
    const file = join(d, "index.ts");
    writeFileSync(file, "export {};\n");
    const f = extensionFreshness(file);
    expect(f.size).toBeGreaterThan(0);
    expect(f.mtime).toBeGreaterThan(0);
  });

  it("flags an extension file older than the running CLI", () => {
    const d = dir();
    const file = join(d, "index.ts");
    writeFileSync(file, "export {};\n");
    const f = extensionFreshness(file, { newerThan: Date.now() + 60_000 });
    expect(f.stale).toBe(true);
  });

  it("does not flag a current extension", () => {
    const d = dir();
    const file = join(d, "index.ts");
    writeFileSync(file, "x");
    expect(extensionFreshness(file, { newerThan: 0 }).stale).toBe(false);
  });

  it("reports a missing file instead of throwing", () => {
    const f = extensionFreshness(join(dir(), "gone.ts"));
    expect(f).toMatchObject({ missing: true });
  });

  // #222: the advice is only correct when it compares the extension's mtime with the PROCESS start.
  // A reconnect moves registeredAt, so a member restarted after a daemon restart looked "newer than
  // the extension" and the warning disappeared — the exact false-green the issue describes.
  it("judges freshness by the process start, so a reconnect does not hide an old member", () => {
    const mtime = 1_000_000;
    const fresh = { mtime };
    // A process that started before the file: warn.
    expect(freshnessAdvice(fresh, [{ mode: "tui", startedAt: mtime - 60_000 }])).toMatch(/restart/);
    // The same process after a reconnect (registeredAt moved forward): the caller passes
    // processStartedAt, so the advice is unchanged.
    expect(freshnessAdvice(fresh, [{ mode: "tui", startedAt: mtime - 60_000 }])).toMatch(/restart/);
  });

  // #268: an older client does not report processStartedAt. Falling back to registeredAt made it
  // look "just started" after every daemon restart — a false green for exactly the member most
  // likely to run an old extension. Unknown is reported as unknown.
  it("never treats a member without a process start as fresh (#268)", () => {
    const fresh = { mtime: 1_000_000 };
    const advice = freshnessAdvice(fresh, [{ mode: "tui", startedAt: undefined }]);
    expect(advice).toMatch(/unknown/);
    expect(advice).toMatch(/restart/);
    // A fresh process is still silent.
    expect(freshnessAdvice(fresh, [{ mode: "tui", startedAt: 2_000_000 }])).toBeUndefined();
  });

  it("only judges Agents that load the pi/omp extension (#268)", () => {
    expect(loadsExtension({ role: "barista", agent: "omp", status: "idle" })).toBe(true);
    expect(loadsExtension({ role: "barista", status: "idle" })).toBe(true);
    expect(loadsExtension({ role: "barista", agent: "codex", status: "idle" })).toBe(false);
    expect(loadsExtension({ role: "barista", agent: "pi", status: "offline" })).toBe(false);
    expect(loadsExtension({ role: "customer", agent: "pi", status: "idle" })).toBe(false);
  });

  it("team status judges a member by its process start, never by registeredAt (#268)", () => {
    const mtime = 1_000_000;
    // Started before the extension, reconnected after it: still stale.
    expect(memberFreshnessNote({ status: "idle", mode: "tui", agent: "omp", processStartedAt: mtime - 1, registeredAt: mtime + 1 }, mtime)).toMatch(/stale extension: restart this terminal/);
    // An older client (no process start) that reconnected after the extension changed: unknown, not fresh.
    expect(memberFreshnessNote({ status: "idle", mode: "tui", registeredAt: mtime + 1 }, mtime)).toMatch(/unknown/);
    expect(memberFreshnessNote({ status: "idle", mode: "headless", agent: "pi", processStartedAt: mtime - 1 }, mtime)).toMatch(/respawn/);
    expect(memberFreshnessNote({ status: "idle", mode: "tui", agent: "omp", processStartedAt: mtime + 1 }, mtime)).toBe("");
    expect(memberFreshnessNote({ status: "idle", mode: "headless", agent: "codex" }, mtime)).toBe("");
    expect(memberFreshnessNote({ status: "offline", mode: "tui" }, mtime)).toBe("");
  });
});
