import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexEngine } from "../packages/cli/src/bridge/codex.ts";
import { tempDir, useCleanup } from "./helpers.ts";

/** The engine behind `cafe barista start --agent codex`, against the fake app-server. */
const cleanup = useCleanup();
afterEach(() => { vi.unstubAllEnvs(); });

function engine(env: Record<string, string> = {}) {
  const dir = tempDir(cleanup, "cafe-codex-");
  const log = join(dir, "codex.log");
  for (const [k, v] of Object.entries({ FAKE_CODEX_STATE: dir, FAKE_CODEX_LOG: log, ...env })) vi.stubEnv(k, v);
  const codex = new CodexEngine({ dir, access: "read-only", bin: join(import.meta.dirname, "fixtures/fake-codex.mjs") });
  cleanup.push(() => codex.close());
  const ask = (q: string, signal = new AbortController().signal) => codex.run({ prompt: `Question:\n${q}\n`, followup: q, signal });
  return { codex, ask, methods: () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l).method as string) };
}

describe("CodexEngine", () => {
  it("ends the command of an interrupted turn, and only then", async () => {
    const { ask, methods } = engine();
    expect(await ask("one")).toMatchObject({ status: "completed", text: expect.stringContaining("q=one") });
    expect(methods()).not.toContain("thread/backgroundTerminals/clean");
    const stop = new AbortController();
    const slow = ask("SLOW", stop.signal);
    await expect.poll(() => methods().filter((m) => m === "turn/start").length).toBe(2);
    stop.abort();
    expect(await slow).toMatchObject({ status: "interrupted" });
    await expect.poll(() => methods()).toContain("thread/backgroundTerminals/clean");
  }, 20_000);

  it.each(["thread/start", "turn"])("restarts an app-server that does not stop (%s), and answers the next question", async (hang) => {
    const { ask } = engine(hang === "thread/start" ? { FAKE_CODEX_HANG: hang } : {});
    expect((await ask("STUCK", AbortSignal.timeout(300))).status).not.toBe("completed");
    vi.stubEnv("FAKE_CODEX_HANG", "");
    expect(await ask("one")).toMatchObject({ status: "completed", text: expect.stringContaining("q=one") });
  }, 30_000);
});
