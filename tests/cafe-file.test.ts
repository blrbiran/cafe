import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CafeFileError, findCafeFile, loadIdentity, parseCafeFile, readCafeFile } from "@cafe/protocol/cafe-file";

const dirs: string[] = [];
function temp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("findCafeFile", () => {
  it("skips a directory named .cafe and keeps walking up", () => {
    const home = temp("cafe-home-");
    mkdirSync(join(home, ".cafe")); // the data directory, not an identity file
    const project = join(home, "project", "sub");
    mkdirSync(project, { recursive: true });

    expect(findCafeFile(project)).toBeUndefined();
    const id = loadIdentity(project);
    expect(id.file).toBeUndefined();
    expect(id.cafe).toMatchObject({ name: "sub", role: "customer" });
  });

  it("still finds a real .cafe file in a parent directory", () => {
    const home = temp("cafe-home-");
    writeFileSync(join(home, ".cafe"), "name: parent\ndescription: parent identity\n");
    mkdirSync(join(home, "project", ".cafe"), { recursive: true });
    const project = join(home, "project", "sub");
    mkdirSync(project, { recursive: true });

    expect(findCafeFile(project)).toBe(join(home, ".cafe"));
    expect(loadIdentity(project).cafe.name).toBe("parent");
  });
});

describe("readCafeFile", () => {
  it("explains that a .cafe directory is not an identity file", () => {
    const dir = temp("cafe-dir-");
    const path = join(dir, ".cafe");
    mkdirSync(path);
    expect(() => readCafeFile(path)).toThrow(new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*expected a YAML file`));
  });

  it("reports the field and a minimal template for an empty file", () => {
    const dir = temp("cafe-empty-");
    const path = join(dir, ".cafe");
    writeFileSync(path, "");
    expect(() => readCafeFile(path)).toThrow(/name.*minimal file|minimal file[\s\S]*name/is);
  });
});

describe("shipped .cafe examples (#204)", () => {
  it("parses the bilingual agent and team guides and the packaged skill", async () => {
    const { parseCafeFile } = await import("@cafe/protocol/cafe-file");
    const root = new URL("..", import.meta.url).pathname;
    for (const file of ["docs/guides/agents.md", "docs/guides/agents_zh.md", "docs/guides/teams.md", "docs/guides/teams_zh.md", "skills/cafe/references/operate.md"]) {
      const text = (await import("node:fs")).readFileSync(join(root, file), "utf8");
      // Take every ```yaml block that reads like an identity (has a top-level name:).
      const blocks = [...text.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!).filter((b) => /^name:/m.test(b));
      expect(blocks.length, `${file} should include a .cafe example`).toBeGreaterThan(0);
      for (const block of blocks) {
        expect(() => parseCafeFile(block, file)).not.toThrow();
      }
    }
  });

  it("names the quoting fix when a value has an unquoted colon", async () => {
    const { parseCafeFile } = await import("@cafe/protocol/cafe-file");
    expect(() => parseCafeFile("name: x\ndescription: owns billing: invoices\n", "t")).toThrow(/quoted/);
  });
});

// #170: `collect` is the asker's choice (`cafe ask --collect`). A roster member writing it looked
// like a working setting but nothing ever read it, so the config silently did nothing.
describe("member-level collect is rejected (#170)", () => {
  it("fails a roster member that sets collect, naming the real setting", async () => {
    const { parseCafeFile } = await import("@cafe/protocol/cafe-file");
    const roster = [
      "name: lab",
      "team:",
      "  members:",
      "    - name: orch",
      "      duty: orchestrator",
      "    - name: tester",
      "      duty: tester",
      "      collect: all",
      "",
    ].join("\n");
    expect(() => parseCafeFile(roster, "roster")).toThrow(/collect.*asker.*cafe ask --collect/i);
  });
});

// Round 186 (#540, #541): a dropped field changed what a member may do, and one mistake was reported at a time.
describe("a .cafe file is valid or it is not", () => {
  const failure = (source: string): CafeFileError => {
    try { parseCafeFile(source, "/x/.cafe"); } catch (error) { return error as CafeFileError; }
    throw new Error("the file was accepted");
  };
  const paths = (source: string) => (failure(source).issues as Array<{ path: string }>).map((issue) => issue.path);

  it.each([
    ["name: x\ndescripton: y\n", "descripton", "description"],
    ["name: x\nteam:\n  agentt: claude\n  members:\n    - { name: o, duty: orchestrator }\n", "team.agentt", "agent"],
    ["name: x\nteam:\n  members:\n    - { name: o, duty: orchestrator, acess: read-only }\n", "team.members.0.acess", "access"],
    ["name: x\nteam:\n  members:\n    - { name: o, duty: orchestrator, observr: true }\n", "team.members.0.observr", "observer"],
  ])("refuses an unknown field and names the known one", (source, path, known) => {
    const error = failure(source);
    expect(error).toBeInstanceOf(CafeFileError);
    expect(error).toMatchObject({ code: "bad_request", problem: "invalid", issues: [{ path, message: `unknown field (did you mean ${known}?)` }] });
    expect(error.message).toMatch(/\nnext: fix the file/);
  });

  it("reports every mistake of a file at once, whatever their kind", () => {
    expect(paths([
      "name: x", "color: red", "team:", "  members:",
      "    - { name: a, mode: heedless, dir: /abs }",
      "    - { name: a, channels: [other] }",
    ].join("\n")).sort()).toEqual(["color", "team.members", "team.members.0.dir", "team.members.0.mode", "team.members.1.channels", "team.members.1.name"]);
  });

  it("gives a YAML error the same shape", () => {
    expect(failure("name: [x\n")).toMatchObject({ code: "bad_request", problem: "invalid", message: expect.stringMatching(/line \d+[\s\S]*\nnext: /) });
  });
});
