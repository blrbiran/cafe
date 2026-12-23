import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { modelThread } from "../packages/daemon/src/pi-models.ts";
import { listRouterModels, piComplete } from "../packages/daemon/src/router.ts";

const root = mkdtempSync(join(tmpdir(), "cafe-pi-models-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A stand-in for the model thread: `load` runs where the real one evaluates pi's SDK. */
function thread(name: string, load: string, handle: string) {
  const file = join(root, `${name}.mjs`);
  writeFileSync(file, `import { parentPort } from "node:worker_threads";\n${load}\nparentPort.on("message", (m) => { ${handle} });\n`);
  return modelThread(pathToFileURL(file));
}

describe("the model thread (Round 183)", () => {
  it("leaves the daemon's event loop free while the SDK loads", async () => {
    const call = thread("slow", "for (const until = Date.now() + 1500; Date.now() < until;);", "parentPort.postMessage({ id: m.id, value: ['a/b'] });");
    let ticks = 0;
    const timer = setInterval(() => { ticks++; }, 20);
    try {
      expect(await call("list")).toEqual(["a/b"]);
    } finally {
      clearInterval(timer);
    }
    // Blocked, the interval fires once; free, about 75 times. A busy machine still manages a few.
    expect(ticks).toBeGreaterThan(5);
  });

  it("fails the calls of a thread that died and serves the next one", async () => {
    const call = thread("dies", "", "if (m.op === 'complete') process.exit(3); parentPort.postMessage({ id: m.id, value: [] });");
    await expect(call("complete", { model: "a/b", system: "", prompt: "" })).rejects.toThrow("the model thread stopped (code 3)");
    expect(await call("list")).toEqual([]);
  });

  it("reports why the SDK could not load, each time", async () => {
    const call = thread("broken", "import 'cafe-no-such-package';", "");
    await expect(call("list")).rejects.toThrow(/cafe-no-such-package/);
    await expect(call("list")).rejects.toThrow(/cafe-no-such-package/);
  });

  it("stops waiting on an abort and tells the thread", async () => {
    const call = thread("abort", "let asked; let aborted = false;", "if (m.abort) { aborted = m.id === asked; return; } if (m.op === 'complete') { asked = m.id; return; } parentPort.postMessage({ id: m.id, value: [String(aborted)] });");
    const controller = new AbortController();
    const waiting = call("complete", { model: "a/b", system: "", prompt: "" }, controller.signal);
    controller.abort();
    await expect(waiting).rejects.toThrow("aborted");
    expect(await call("list")).toEqual(["true"]);
  });

  it("runs the installed pi SDK", async () => {
    expect(await listRouterModels("anthropic/")).toContainEqual(expect.stringMatching(/^anthropic\/claude/));
    await expect(piComplete("nobody/nothing")).rejects.toThrow("unknown model nobody/nothing");
  });
});
