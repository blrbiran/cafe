import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { resumeCommand, startAgentNext, startFailureStep } from "../packages/cli/src/start-next.ts";
import { tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

// #458/#461: the one "how do I get an agent to answer" rule for `cafe agents` and `cafe ask`.
describe("startAgentNext", () => {
  const project = () => {
    const dir = tempDir(cleanup, "cafe-start-next-");
    writeFileSync(join(dir, ".cafe"), "name: project-agent\n");
    mkdirSync(join(dir, "src"));
    return dir;
  };

  it("resumes a stopped agent by the asked name, from anywhere, without --agent", async () => {
    const dir = project();
    const elsewhere = tempDir(cleanup, "cafe-start-next-");
    const stopped = async () => [{ dir, cafe: realpathSync(join(dir, ".cafe")), name: "project-agent", agent: "codex", access: "workspace-write" as const }];
    expect(await startAgentNext(stopped, { target: "project-agent#1@mac", cwd: elsewhere })).toEqual({
      stopped: true,
      next: `start project-agent again as it last ran (codex, may edit files): cafe barista start --dir ${dir}`,
    });
  });

  it("resumes this directory's stopped agent when no name is given, also from a subdirectory", async () => {
    const dir = project();
    const stopped = async () => [{ dir: join(dir, "src"), cafe: realpathSync(join(dir, ".cafe")), name: "project-agent", agent: "claude" }];
    expect(await startAgentNext(stopped, { cwd: join(dir, "src") })).toEqual({ stopped: true, next: "start project-agent again as it last ran (claude): cafe barista start" });
    expect((await startAgentNext(stopped, { cwd: dir }))?.next).toBe("start project-agent again as it last ran (claude): cafe barista start");
  });

  it("never suggests cafe init where a .cafe exists, and has nothing to add where none does", async () => {
    const dir = project();
    const none = async () => [];
    expect((await startAgentNext(none, { cwd: join(dir, "src") }))?.next).toBe(`start project-agent, this directory's agent: cafe barista start --dir ${dir} --agent codex (or --agent claude, pi, omp)`);
    expect((await startAgentNext(none, { cwd: dir, target: "other" }))?.next).toContain("other is not running; start it in its own directory");
    expect(await startAgentNext(none, { cwd: tempDir(cleanup, "cafe-start-next-") })).toBeUndefined();
    // An older daemon has no stopped list: the directory rules still apply.
    expect((await startAgentNext(() => Promise.reject(new Error("404")), { cwd: dir }))?.stopped).toBe(false);
  });

  // Review I2: `cafe agents` run elsewhere still finds the agent a person stopped.
  it("points at the stopped agents when nothing here says who to start", async () => {
    const dir = project();
    const elsewhere = tempDir(cleanup, "cafe-start-next-");
    const one = { dir, cafe: realpathSync(join(dir, ".cafe")), name: "project-agent", agent: "codex" };
    expect(await startAgentNext(async () => [one], { cwd: elsewhere })).toEqual({ stopped: true, next: `start project-agent again as it last ran (codex): cafe barista start --dir ${dir}` });
    expect((await startAgentNext(async () => [one, { ...one, name: "b", cafe: "/b/.cafe" }], { cwd: elsewhere }))?.next).toBe("2 agents are stopped: cafe barista list shows them, each with the command that starts it again");
    // A name that is not a stopped agent is not answered with someone else.
    expect(await startAgentNext(async () => [one], { cwd: elsewhere, target: "other" })).toBeUndefined();
  });

  // #469: `cafe barista list`, `cafe agents` and `cafe ask` give one command; `--dir` only locates.
  it("gives one resume command: plain inside the agent's .cafe tree, --dir <where it ran> elsewhere", () => {
    const dir = project();
    const cafe = realpathSync(join(dir, ".cafe"));
    const s = { dir: join(dir, "src"), cafe };
    expect(resumeCommand(s, cafe)).toBe("cafe barista start");
    expect(resumeCommand(s, undefined)).toBe(`cafe barista start --dir ${join(dir, "src")}`);
    expect(resumeCommand(s, "/other/.cafe")).toBe(`cafe barista start --dir ${join(dir, "src")}`);
  });

  // Walkthrough P2-7: a stopped agent whose last start failed is not told to start the same way again.
  it("carries the failure of an agent whose last start gave up", async () => {
    const dir = project();
    const failed = { dir, cafe: realpathSync(join(dir, ".cafe")), name: "project-agent", agent: "codex",
      failure: { reason: "cafe: Codex is not signed in for this user (HOME=/h), so it cannot answer.\nnext: run `codex login`, then start the Barista again" } };
    expect(await startAgentNext(async () => [failed], { cwd: dir })).toEqual({
      stopped: true,
      next: "project-agent could not start last time (Codex is not signed in for this user (HOME=/h), so it cannot answer.): run `codex login`, then start the Barista again",
    });
  });
});

// Walkthrough P2-4: what to do after a start failed, in one place.
describe("startFailureStep", () => {
  const notFound = { reason: "pi was not found: no 'pi' executable on the daemon's PATH", code: "not_found" };
  it("says the daemon started before pi was installed when this shell finds pi", () => {
    const bin = tempDir(cleanup, "cafe-start-next-bin-");
    writeFileSync(join(bin, "pi"), "#!/bin/sh\n");
    chmodSync(join(bin, "pi"), 0o755);
    const saved = process.env.CAFE_DAEMON;
    delete process.env.CAFE_DAEMON;
    try {
      expect(startFailureStep("pi", notFound, "cafe barista start", bin)).toEqual({
        why: "the daemon was started before pi was installed and does not see it yet",
        next: "cafe daemon restart && cafe barista start",
      });
    } finally {
      if (saved !== undefined) process.env.CAFE_DAEMON = saved;
    }
  });
  it("says to install it when nothing finds it, and never calls it unsupported", () => {
    const step = startFailureStep("pi", notFound, "cafe barista start", tempDir(cleanup, "cafe-start-next-empty-"));
    expect(step).toEqual({ why: "pi was not found: no 'pi' executable on the daemon's PATH", next: "install pi, then cafe barista start; or run it on another agent: cafe barista start --agent codex" });
  });
  it("uses the failure's own next step, else the log or another runtime", () => {
    expect(startFailureStep("claude", { reason: "exited code=1 signal=null" }, "cafe barista start --dir /p")).toEqual({
      why: "exited code=1 signal=null", next: "see its log for why; or run it on another agent: cafe barista start --dir /p --agent codex",
    });
  });
});
