import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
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

it("tells a default member in a nested git worktree to add access: write, not to find a directory", () => {
  const root = roster();
  const dev2 = { name: "dev2", duty: "developer", dir: "worktrees/dev2" };
  expect(defaultAccessNotice([orch, dev2], root)).toMatch(/Read-only by default because its directory is shared: dev2/);
  writeFileSync(join(root, "worktrees/dev2/.git"), "gitdir: x\n");
  expect(nestedGitTree(root, ".", "worktrees/dev2")).toBe(true);
  expect(nestedGitTree(root, ".", ".")).toBe(false);
  expect(defaultAccessNotice([orch, dev2], root)).toMatch(/its own git worktree: dev2\. Add access: write/);
});

it("warns when an explicit writer's worktree is not ignored by the outer repository", () => {
  const root = roster();
  writeFileSync(join(root, "worktrees/dev2/.git"), "gitdir: x\n");
  const dev2 = { name: "dev2", duty: "developer", dir: "worktrees/dev2", access: "write" as const };
  expect(defaultAccessNotice([orch, dev2], root)).toMatch(/warning: dev2's worktree worktrees\/dev2 is inside orch's repository and not ignored/);
  writeFileSync(join(root, ".gitignore"), "worktrees/\n");
  expect(defaultAccessNotice([orch, dev2], root) ?? "").not.toMatch(/not ignored/);
});
