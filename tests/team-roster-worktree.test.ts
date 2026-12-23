import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { memberAccess } from "@cafe/protocol";
import { readCafeFile } from "@cafe/protocol/cafe-file";
import { defaultAccessNotice, nestedGitTree } from "../packages/cli/src/team-roster.ts";

/** #288: the CLI says what is missing for a writer in a nested git worktree, and warns about gitlinks. */
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function roster(): string {
  const root = mkdtempSync(join(tmpdir(), "cafe-wt-"));
  dirs.push(root);
  execFileSync("git", ["init", "-q", root]);
  mkdirSync(join(root, "worktrees/dev2"), { recursive: true });
  return root;
}
const orch = { name: "orch", duty: "orchestrator", mode: "tui" as const, dir: "." };

it("v4-27: a default member in its own nested git worktree can write; a plain nested dir stays read-only", () => {
  const root = roster();
  const write = (members: string) => writeFileSync(join(root, ".cafe"), `name: lab\nteam:\n  members:\n    - { name: orch, duty: orchestrator, mode: tui, dir: . }\n${members}`);
  const members = () => readCafeFile(join(root, ".cafe")).team!.members;
  write("    - { name: dev2, duty: developer, dir: worktrees/dev2, gitTree: true }\n");
  // gitTree is read from the disk; it is not a field of the file.
  expect(members).toThrow(/team\.members\.1\.gitTree: unknown field/);
  write("    - { name: dev2, duty: developer, dir: worktrees/dev2 }\n");
  expect(members().find((m) => m.name === "dev2")!.gitTree).toBeUndefined();
  expect(memberAccess(members()[1]!, members())).toMatchObject({ access: "read-only", why: "shared" });
  expect(defaultAccessNotice(members(), root)).toMatch(/Read-only by default because its directory is shared: dev2/);
  writeFileSync(join(root, "worktrees/dev2/.git"), "gitdir: x\n");
  expect(members().find((m) => m.name === "dev2")!.gitTree).toBe(true);
  expect(memberAccess(members()[1]!, members())).toMatchObject({ access: "write", why: "own-directory" });
  expect(defaultAccessNotice(members(), root)).toMatch(/default for a working member\): dev2\./);
  // The same directory spelled twice is still one directory; `sub/..` is the root.
  write("    - { name: dev2, duty: developer, dir: worktrees/dev2 }\n    - { name: dev3, duty: developer, dir: ./worktrees/dev2/ }\n");
  expect(memberAccess(members()[1]!, members())).toMatchObject({ access: "read-only", why: "shared" });
  mkdirSync(join(root, "sub"), { recursive: true });
  write("    - { name: dev4, duty: developer, dir: sub/.. }\n");
  expect(members().find((m) => m.name === "dev4")!.gitTree).toBeUndefined();
  expect(memberAccess(members()[1]!, members())).toMatchObject({ access: "read-only", why: "shared" });
});

it("v4-27: a .git between the two (not at the member's own dir) keeps the lexical default and says so", () => {
  const root = roster();
  mkdirSync(join(root, "worktrees/repo/dev5"), { recursive: true });
  writeFileSync(join(root, "worktrees/repo/.git"), "gitdir: x\n");
  const dev5 = { name: "dev5", duty: "developer", dir: "worktrees/repo/dev5" };
  expect(nestedGitTree(root, ".", dev5.dir)).toBe(true);
  expect(defaultAccessNotice([orch, dev5], root)).toMatch(/dev5 sits inside its own git repository one level up\. Set access: write/);
});

it("warns when an explicit writer's worktree is not ignored by the outer repository", () => {
  const root = roster();
  writeFileSync(join(root, "worktrees/dev2/.git"), "gitdir: x\n");
  const dev2 = { name: "dev2", duty: "developer", dir: "worktrees/dev2", access: "write" as const };
  expect(defaultAccessNotice([orch, dev2], root)).toMatch(/warning: dev2's worktree worktrees\/dev2 is inside orch's repository and not ignored/);
  writeFileSync(join(root, ".gitignore"), "worktrees/\n");
  expect(defaultAccessNotice([orch, dev2], root) ?? "").not.toMatch(/not ignored/);
});
