import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readCafeFile } from "@cafe/protocol/cafe-file";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const dirs: string[] = [];
function temp(prefix = "cafe-init-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function cafe(cwd: string, ...args: string[]) {
  return spawnSync(process.execPath, [BIN, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, CAFE_HOME: join(cwd, ".home"), CAFE_DAEMON: "", CAFE_TOKEN: "" },
  });
}

describe("cafe init", () => {
  it("creates a .cafe the protocol can read" , () => {
    const dir = temp();
    const r = cafe(dir, "init", "--yes", "--name", "widgets", "--description", "owns widgets");
    expect(r.status).toBe(0);
    const file = join(dir, ".cafe");
    const id = readCafeFile(file);
    expect(id).toMatchObject({ name: "widgets", description: "owns widgets", role: "barista", concurrency: 1 });
    expect(readFileSync(file, "utf8")).toContain("#");
    expect(r.stdout).toContain(`cafe barista start --dir ${realpathSync(dir)}`);
  });

  it("defaults the name to the directory and works without a TTY", () => {
    const dir = temp("cafe-widgets-");
    const r = cafe(dir, "init");
    expect(r.status).toBe(0);
    expect(readCafeFile(join(dir, ".cafe")).name).toBe(dir.split("/").pop());
  });

  it("refuses to overwrite an existing .cafe without --force", () => {
    const dir = temp();
    writeFileSync(join(dir, ".cafe"), "name: keep-me\n");
    const r = cafe(dir, "init", "--yes");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--force");
    expect(readFileSync(join(dir, ".cafe"), "utf8")).toBe("name: keep-me\n");
  });

  it("keeps a separate byte-identical backup for each explicit replacement", () => {
    const dir = temp();
    const file = join(dir, ".cafe");
    const original = "# hand-written identity\nname: keep-me\ndescription: billing\n";
    writeFileSync(file, original);
    const replace = (name: string) => {
      const result = cafe(dir, "init", "--yes", "--force", "--name", name);
      expect(result.status).toBe(0);
      expect(readCafeFile(file).name).toBe(name);
      const backup = result.stdout.match(/^backup: (.+)$/m)?.[1];
      expect(backup).toBeDefined();
      return backup!;
    };
    const first = replace("new-name");
    const secondOriginal = readFileSync(file);
    const second = replace("another-name");
    expect(first).not.toBe(second);
    expect(readFileSync(first, "utf8")).toBe(original);
    expect(readFileSync(second)).toEqual(secondOriginal);
  });

  it("preserves a YAML-like name as a string during replacement", () => {
    const dir = temp();
    const file = join(dir, ".cafe");
    writeFileSync(file, "name: keep-me\n");
    const r = cafe(dir, "init", "--force", "--yes", "--name", "true");
    expect(r.status).toBe(0);
    expect(readCafeFile(file).name).toBe("true");
  });

  it.each([
    ["team roster", "name: keep-me\nteam:\n  members:\n    - name: lead\n      duty: orchestrator\n"],
    ["malformed roster", "name: keep-me\nteam: [\n"],
  ])("preserves an existing %s even with --force", (_kind, contents) => {
    const dir = temp();
    const file = join(dir, ".cafe");
    writeFileSync(file, contents);
    const r = cafe(dir, "init", "--force", "--yes");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/edit|repair/i);
    expect(readFileSync(file, "utf8")).toBe(contents);
  });

  it("points a team operator to status when init refuses to replace the roster", () => {
    const dir = join(temp(), "team space's roster");
    mkdirSync(dir);
    const file = join(dir, ".cafe");
    const contents = "name: repo\nteam:\n  members:\n    - { name: lead, duty: orchestrator }\n    - { name: reviewer }\n";
    writeFileSync(file, contents);
    const r = cafe(temp(), "init", dir, "--force", "--yes");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/team roster.*2 members/);
    expect(r.stderr).toContain(`cafe team status --dir '${dir.replace("'", "'\"'\"'")}'`);
    expect(readFileSync(file, "utf8")).toBe(contents);
  });

  it("never overwrites the ~/.cafe data directory", () => {
    const dir = temp();
    mkdirSync(join(dir, ".cafe"));
    const r = cafe(dir, "init", "--yes", "--force");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/directory/);
  });

  it("hints that a new Git roster should be ignored without changing .gitignore by default (#191)", () => {
    const dir = temp();
    const git = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    expect(git("init", "-q").status).toBe(0);
    const result = cafe(dir, "init", "--yes");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/runtime roster.*\.gitignore/i);
    expect(result.stdout).toContain("cafe init --gitignore");
    expect(existsSync(join(dir, ".gitignore"))).toBe(false);
    expect(git("status", "--short", "--", ".cafe").stdout.trim()).toBe("?? .cafe");
  });

  it("honors --gitignore for a newly generated .cafe", () => {
    const dir = temp();
    const git = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    expect(git("init", "-q").status).toBe(0);
    const result = cafe(dir, "init", "--yes", "--gitignore");
    expect(result.status).toBe(0);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".cafe");
    expect(git("check-ignore", ".cafe").status).toBe(0);
  });

  it("offers the hub as an optional next step, not a first-run requirement (#384)", () => {
    const dir = temp();
    const r = cafe(dir, "init", "--yes");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Optional for a multi-machine setup.");
    expect(r.stdout).toContain("run `cafe daemon start --root` if the daemon is stopped");
    expect(r.stdout).toContain("If it is running, run `cafe config set mode root` followed by `cafe daemon restart`");
    expect(existsSync(join(dir, ".home"))).toBe(false);
  });

  it("explains how to apply saved hub mode if the daemon is still standalone (#384)", () => {
    const dir = temp();
    const cafeHome = join(dir, ".home");
    mkdirSync(cafeHome);
    writeFileSync(join(cafeHome, "config.yml"), "mode: root\n");
    const result = cafe(dir, "init", "--yes");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("If `cafe daemon status` still shows `mode: daemon`, run `cafe daemon restart`");
    expect(result.stdout).not.toContain("cafe daemon start --root");
  });

  it.each(["mode: daemon\nroot: hub:4777\n", "security:\n  tls:\n    rootHostId: hub\n"])("omits hub setup advice for a Home joined to another hub (%j)", (config) => {
    const dir = temp();
    const cafeHome = join(dir, ".home");
    mkdirSync(cafeHome);
    writeFileSync(join(cafeHome, "config.yml"), config);
    const result = cafe(dir, "init", "--yes");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("cafe daemon start --root");
  });

  it("rejects an invalid name before writing", () => {
    const dir = temp();
    const r = cafe(dir, "init", "--yes", "--name", "bad name!");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("name");
    expect(() => readCafeFile(join(dir, ".cafe"))).toThrow();
  });
});

describe("help", () => {
  it("explains that init --force preserves team rosters", () => {
    const result = cafe(temp(), "init", "--help");
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/--force\s+replace a standalone identity after saving a backup\s+\(preserves team rosters\)/);
  });

  it("shows a quick start and the init command", () => {
    const dir = temp();
    const r = cafe(dir, "--help");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Quick start");
    expect(r.stdout).toContain("cafe init");
  });

  it("gives every documented subcommand a description", () => {
    const dir = temp();
    for (const [cmd, needle] of [
      [["barista", "start"], "directory"],
      [["barista", "stop"], "stop"],
      [["barista", "list"], "list"],
      [["config", "get"], "value"],
      [["root", "show"], "root"],
      [["skill", "install"], "~/.claude/skills/cafe"],
    ] as const) {
      const r = cafe(dir, ...cmd, "--help");
      expect(r.status, `${cmd.join(" ")} --help`).toBe(0);
      expect(r.stdout, `${cmd.join(" ")} --help`).toMatch(new RegExp(needle, "i"));
    }
  });

  it("fails an unknown command even with --help", () => {
    const dir = temp();
    const r = cafe(dir, "frobnicate", "--help");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown command 'frobnicate'");
  });
});

describe("cafe init and git-tracked rosters (#191)", () => {
  it("warns when .cafe is tracked and adds it to .gitignore only on request", () => {
    const dir = temp();
    const git = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    git("init", "-q");
    writeFileSync(join(dir, ".cafe"), "name: tracked\n");
    git("add", ".cafe");

    const warned = cafe(dir, "init", "--force", "--yes");
    expect(warned.status).toBe(0);
    expect(warned.stdout).toMatch(/tracked by git/);
    expect(warned.stdout).toContain("cafe init --gitignore");

    const added = cafe(dir, "init", "--force", "--yes", "--gitignore");
    expect(added.status).toBe(0);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".cafe");
    expect(added.stdout).toContain("git rm --cached .cafe");

    // A second run does not duplicate the entry.
    cafe(dir, "init", "--force", "--yes", "--gitignore");
    expect(readFileSync(join(dir, ".gitignore"), "utf8").match(/^\.cafe$/gm)).toHaveLength(1);
  });

  it("only adds .gitignore when .cafe already exists, without --force (#231)", () => {
    const dir = temp();
    const git = (...args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
    git("init", "-q");
    const original = "name: tracked\n";
    writeFileSync(join(dir, ".cafe"), original);
    git("add", ".cafe");

    // The "tracked by git" warning tells the person to run exactly this.
    const r = cafe(dir, "init", "--gitignore");
    expect(r.status).toBe(0);
    expect(readFileSync(join(dir, ".gitignore"), "utf8")).toContain(".cafe");
    // The identity is untouched: this was a .gitignore-only action.
    expect(readFileSync(join(dir, ".cafe"), "utf8")).toBe(original);
    expect(r.stdout).not.toMatch(/already exists/);
  });
});
