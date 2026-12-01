import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { entryScriptOf, pageIsStale } from "../packages/web/src/webBuild.ts";
import { startDaemon } from "./helpers.ts";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

const html = (entry: string) => `<!doctype html><html><head><script type="module" crossorigin src="${entry}"></script></head><body></body></html>`;

// #266: an open tab keeps running the bundle it loaded; `webStale` compared only disk vs daemon
// memory. The snapshot now names the entry script the daemon serves, so the page can tell
// "your page is older than the server" and offer a reload.
describe("web build the page runs vs the build the daemon serves (#266)", () => {
  it("names the served entry script in the snapshot", async () => {
    const web = mkdtempSync(join(tmpdir(), "cafe-webdist-"));
    cleanup.push(() => rmSync(web, { recursive: true, force: true }));
    writeFileSync(join(web, "index.html"), html("/index-NEW123.js"));
    const d = await startDaemon("web-entry", { mode: "root", webDist: web });
    cleanup.push(d.stop);
    const snap = await (await fetch(`http://${d.addr}/api/snapshot`)).json() as { webEntry?: string; webStale?: boolean };
    expect(snap.webEntry).toBe("/index-NEW123.js");
    expect(snap.webStale).toBeUndefined();
  });

  it("reads the entry script from HTML and compares only real builds", () => {
    expect(entryScriptOf(html("/index-A.js"))).toBe("/index-A.js");
    expect(entryScriptOf("<html></html>")).toBeUndefined();
    expect(pageIsStale("/index-A.js", "/index-B.js")).toBe(true);
    expect(pageIsStale("/index-A.js", "/index-A.js")).toBe(false);
    // Nothing to compare (dev server, no build on the daemon, older daemon): no banner.
    expect(pageIsStale(undefined, "/index-B.js")).toBe(false);
    expect(pageIsStale("/index-A.js", undefined)).toBe(false);
    // A full URL from the DOM compares by path.
    expect(pageIsStale("http://127.0.0.1:4777/index-A.js", "/index-A.js")).toBe(false);
  });
});
