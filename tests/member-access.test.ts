import { describe, expect, it } from "vitest";
import { memberAccess, type AccessMember } from "../packages/protocol/src/index.ts";

// v4-24 (#282): a working member with a directory of its own can run commands by default; the front
// door, observers, terminals and members sharing a directory keep today's behavior.
const m = (name: string, over: Partial<AccessMember> = {}): AccessMember => ({ name, mode: "headless", dir: ".", ...over });

describe("memberAccess (v4-24)", () => {
  it("resolves each structural role", () => {
    const orch = m("orch", { duty: "orchestrator" });
    const mon = m("mon", { observer: true, dir: "ledger" });
    const dev = m("dev", { dir: "worktrees/dev" });
    const tui = m("arch", { mode: "tui", dir: "../arch" });
    const ro = m("rev", { dir: "worktrees/rev", access: "read-only" });
    const roster = [orch, mon, dev, tui, ro];
    expect(memberAccess(orch, roster)).toEqual({ access: "read-only", why: "front-door" });
    expect(memberAccess(mon, roster)).toEqual({ access: "read-only", why: "observer" });
    expect(memberAccess(dev, roster)).toEqual({ access: "write", why: "own-directory" });
    expect(memberAccess(tui, roster)).toEqual({ access: "host-managed", why: "terminal" });
    expect(memberAccess(ro, roster)).toEqual({ access: "read-only", why: "explicit" });
  });

  it("an explicit write wins even when it shares a directory", () => {
    const a = m("a", { access: "write" });
    const b = m("b");
    expect(memberAccess(a, [a, b])).toEqual({ access: "write", why: "explicit" });
    expect(memberAccess(b, [a, b])).toEqual({ access: "read-only", why: "shared", with: "a" });
  });

  it("two working members in one directory are both read-only, whatever the order", () => {
    const a = m("a");
    const b = m("b", { dir: "./" });
    for (const roster of [[a, b], [b, a]]) {
      expect(memberAccess(a, roster)).toMatchObject({ access: "read-only", why: "shared", with: "b" });
      expect(memberAccess(b, roster)).toMatchObject({ access: "read-only", why: "shared", with: "a" });
    }
  });

  it("a member nested in a terminal's directory stays read-only (TUI front door at the root)", () => {
    const orch = m("orch", { duty: "orchestrator", mode: "tui" });
    const dev = m("dev", { dir: "worktrees/dev" });
    expect(memberAccess(dev, [orch, dev])).toEqual({ access: "read-only", why: "shared", with: "orch" });
  });

  it("a read-only front door or observer does not claim its directory", () => {
    const orch = m("orch", { duty: "orchestrator" });
    const mon = m("mon", { observer: true });
    const dev = m("dev", { dir: "worktrees/dev" });
    expect(memberAccess(dev, [orch, mon, dev])).toEqual({ access: "write", why: "own-directory" });
  });

  it("compares directories lexically: siblings and parents outside do not overlap", () => {
    const a = m("a", { dir: "../repo-a" });
    const b = m("b", { dir: "." });
    const c = m("c", { dir: "worktrees/../worktrees/c" });
    const d = m("d", { dir: "worktrees/cd" });
    const roster = [a, b, c, d];
    expect(memberAccess(a, roster).access).toBe("write");
    // b at the root contains c and d
    expect(memberAccess(b, roster)).toMatchObject({ access: "read-only", why: "shared" });
    expect(memberAccess(c, roster)).toMatchObject({ access: "read-only", with: "b" });
    // "worktrees/c" and "worktrees/cd" are siblings, not nested
    expect(memberAccess(d, [c, d]).access).toBe("write");
  });

  it("the README example gives dev1 and t1 commands, keeps orch read-only", () => {
    const roster = [
      m("orch", { duty: "orchestrator", dir: "." }),
      m("arch", { duty: "architect", mode: "tui", dir: "../myproj-arch" }),
      m("dev1", { duty: "developer", dir: "../myproj-dev1" }),
      m("t1", { duty: "tester", dir: "../myproj-t1" }),
      m("watch", { duty: "monitor", observer: true, mode: "tui" }),
    ];
    expect(roster.map((x) => memberAccess(x, roster).access)).toEqual(["read-only", "host-managed", "write", "write", "host-managed"]);
  });
});
