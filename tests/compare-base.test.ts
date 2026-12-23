import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
// @ts-expect-error plain script without type declarations
import { compareBase, mergeBase } from "../scripts/test-support.mjs";
import { tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

it("finds the base in a checkout of a tag, which has no local main", () => {
  const dir = tempDir(cleanup);
  git(dir, "init", "-q", "-b", "main", "origin");
  const origin = join(dir, "origin");
  git(origin, "commit", "-q", "--allow-empty", "-m", "one");
  const first = git(origin, "rev-parse", "HEAD");
  git(origin, "commit", "-q", "--allow-empty", "-m", "two");
  git(origin, "tag", "v1");
  git(dir, "clone", "-q", "--branch", "v1", origin, "tagged");
  const tagged = join(dir, "tagged");
  expect(git(tagged, "branch", "--list", "main")).toBe("");
  expect(compareBase(tagged)).toBe(first);
  // Any other ref still works as given.
  expect(mergeBase(tagged, first)).toBe(first);
  expect(compareBase(origin)).toBe(first);
});
