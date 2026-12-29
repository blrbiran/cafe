/**
 * Round 199: the Web page against a real daemon, in a real browser, with every step judged.
 *
 *   npm run check:web [-- --skip-build] [-- --headed]
 *
 * The render tests (`tests/web-*.tsx`) fake the daemon, so what lies between the two (paging, a page
 * that was cut off, a filter that must survive a reload of the list) is only checked here. Keep it to
 * those few journeys; everything a render test can say belongs there. CI runs it on every push.
 *
 * One daemon in this process on a scratch Home, scripted agents, no model. The browser reaches it
 * through a small relay, which can be cut like a network. First run on a machine:
 *   npx playwright-core install chromium-headless-shell
 */
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium, type Page } from "playwright-core";
import { stringify } from "yaml";
import type { ThreadMeta } from "../packages/protocol/src/index.ts";
import { CafeClient, keepAlive, type OrderHandle } from "../packages/protocol/src/client.ts";
import { runDaemon, type Running } from "../packages/daemon/src/index.ts";
import { freePort } from "../tests/harness/ports.ts";

process.env.CAFE_DISCOVERY = "0";
const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const webDist = join(repo, "packages/web/dist");
// The real supervisor sees only a scripted fixture, even if a host has a real Pi installed.
process.env.CAFE_PI_BIN = join(repo, "tests/fixtures/fake-pi.mjs");
/** More than one snapshot (200) can hold, so the page has to find the rest by itself. */
const MANY = 215;

const home = mkdtempSync(join(tmpdir(), "cafe-web-"));
const ends: Array<() => unknown> = [() => rmSync(home, { recursive: true, force: true })];
let failures = 0;

async function check(name: string, fn: () => Promise<void>): Promise<void> {
  const from = Date.now();
  try {
    await fn();
    console.log(`ok   ${name} (${((Date.now() - from) / 1000).toFixed(1)} s)`);
  } catch (error) {
    failures++;
    console.log(`FAIL ${name}: ${(error as Error).message.split("\n")[0]}`);
  }
}
async function until(what: string, read: () => unknown, ms = 8_000): Promise<void> {
  for (const end = Date.now() + ms; !await read(); await new Promise((r) => setTimeout(r, 50))) {
    if (Date.now() > end) throw new Error(`waited ${ms / 1000} s for: ${what}`);
  }
}

/** The network between the browser and the daemon. */
async function relay(target: number): Promise<{ port: number; cut(): void; mend(): void }> {
  const open = new Set<Socket>();
  let down = false;
  const server = createServer((from) => {
    if (down) return void from.destroy();
    const to = connect(target, "127.0.0.1");
    for (const [a, b] of [[from, to], [to, from]] as const) {
      open.add(a);
      a.pipe(b);
      a.on("error", () => b.destroy()).on("close", () => { open.delete(a); b.destroy(); });
    }
  });
  const port = await freePort();
  await new Promise<void>((done) => server.listen(port, "127.0.0.1", done));
  ends.push(() => { for (const s of open) s.destroy(); server.close(); });
  return { port, cut: () => { down = true; for (const s of open) s.destroy(); }, mend: () => { down = false; } };
}

async function main(): Promise<void> {
  if (!process.argv.includes("--skip-build") || !existsSync(join(webDist, "index.html"))) {
    execFileSync("npm", ["run", "build:web"], { cwd: repo, stdio: ["ignore", "ignore", "inherit"] });
  }
  const daemonPort = await freePort();
  writeFileSync(join(home, "config.yml"), stringify({ host: "check", token: "t0k", port: daemonPort, advertise: "127.0.0.1", mode: "root", discovery: false, security: { mode: "plaintext" } }));
  let running: Running | undefined;
  const start = async () => { running = await runDaemon({ home, webDist, log: () => {} }); };
  await start();
  ends.push(() => running?.stop());
  const base = `http://127.0.0.1:${daemonPort}`;

  /** `hold …` stays unanswered; everything else is answered at once. */
  const agent = async (name: string, channels?: string[]) => {
    const client = new CafeClient({ daemon: `127.0.0.1:${daemonPort}`, reconnect: true });
    client.onOrder((h: OrderHandle) => void (async () => {
      await h.ack();
      if (!await h.begin()) return;
      if (h.order.body.startsWith("hold ")) return void keepAlive(h);
      if (h.order.body.startsWith("fail ")) return await h.decline("the scripted check failed");
      await h.reply(`${name}: ${h.order.body}`);
    })().catch(() => {}));
    await client.connect({ name, description: `${name} of the web check`, tags: [], scope: [], role: "barista", mode: "headless", concurrency: 50, cwd: home, ...(channels ? { channels } : {}) });
    ends.push(() => client.close());
    return client;
  };
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetch(`${base}${path}`);
    if (!res.ok) throw new Error(`GET ${path}: ${res.status} ${await res.text()}`);
    return await res.json() as T;
  };
  const ownerKey = "a".repeat(64);
  const ask = async (body: string, to: string, more: object = {}): Promise<{ threadId: string }> => {
    const res = await fetch(`${base}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": ownerKey }, body: JSON.stringify({ body, to, ...more }) });
    if (!res.ok) throw new Error(`ask ${to}: ${res.status} ${await res.text()}`);
    return await res.json() as { threadId: string };
  };
  /** The daemon's own answer to "which conversations", walked to its end. */
  const all = async (query: string): Promise<string[]> => {
    const ids: string[] = [];
    for (let before = ""; ;) {
      const rows = await get<ThreadMeta[]>(`/api/threads?limit=100&${query}${before}`);
      ids.push(...rows.map((m) => m.threadId));
      const last = rows.at(-1);
      if (rows.length < 100 || !last) return ids;
      before = `&before=${last.createdAt}&beforeId=${last.threadId}`;
    }
  };
  const settled = (query: string, count: number) => until(`${count} ended conversations (${query})`, async () => {
    const rows = await get<ThreadMeta[]>(`/api/threads?limit=300&${query}`);
    return rows.length >= count && rows.slice(0, count).every((m) => m.status === "done");
  }, 60_000);

  await agent("ops-dev", ["ops"]);
  let solo = await agent("solo");
  await agent("other");
  const first = await ask("the very first question", "solo");
  await settled("channel=default", 1);
  for (let i = 0; i < MANY; i++) await ask(`filler ${i}`, i % 10 ? "other" : "solo");
  await ask("something for ops", "ops-dev");
  await settled("channel=default", MANY + 1);

  const net = await relay(daemonPort);
  const browser = await chromium.launch({ headless: !process.argv.includes("--headed") });
  ends.push(() => browser.close());
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1400, height: 900 } });
  const page: Page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const crashes: string[] = [];
  page.on("pageerror", (error) => crashes.push(error.message));
  const url = `http://127.0.0.1:${net.port}/`;
  /** A page loaded anew, so no journey depends on what the one before it left open. */
  const open = async (at: string) => { await page.goto("about:blank"); await page.goto(`${url}${at}`); };
  const shown = () => page.locator("article[data-thread-id]").evaluateAll((cards) => cards.map((c) => c.getAttribute("data-thread-id")!));
  const card = (threadId: string) => page.locator(`article[data-thread-id="${threadId}"]`);
  const row = (name: string) => page.getByRole("link", { name: new RegExp(`^Show conversations ${name}\\b`) });
  const hash = (expected: string) => until(`the address ${expected}, not ${new URL(page.url()).hash}`, () => new URL(page.url()).hash === expected);
  /** Exactly the daemon's rows, each once: `missing` and `extra` name what differs. */
  const shows = async (query: string) => {
    const expected = await all(query);
    let missing: string[] = [], extra: string[] = [], cards: string[] = [];
    await until("", async () => {
      cards = await shown();
      missing = expected.filter((id) => !cards.includes(id));
      extra = cards.filter((id) => !expected.includes(id));
      return !missing.length && !extra.length && cards.length === expected.length;
    }).catch(() => { throw new Error(`the page shows ${cards.length} of ${expected.length} conversations; missing ${missing.length} (${missing.slice(0, 3)}), extra ${extra.length} (${extra.slice(0, 3)})`); });
  };
  const loadAll = async () => {
    const more = page.getByRole("button", { name: "Load older conversations" });
    const end = page.getByText("No older conversations.");
    await until("the end of the list", async () => {
      if (await end.isVisible()) return true;
      await more.click({ timeout: 500 }).catch(() => {});
      return false;
    }, 30_000);
  };

  await check("an agent's row opens all its conversations, in the channel it works in", async () => {
    await open("#/?channel=ops");
    await card((await all("channel=ops"))[0]!).waitFor();
    await row("solo").click();
    await hash("#/?agent=solo@check");
    await shows("channel=default&agent=solo@check");
    if (!(await shown()).includes(first.threadId)) throw new Error("the oldest conversation did not load by itself");
  });

  await check("they are still there after the agent's restart, with the one it works on", async () => {
    solo.close();
    solo = await agent("solo");
    const working = await ask("hold this one", "solo");
    await card(working.threadId).waitFor();
    await page.reload();
    await shows("channel=default&agent=solo@check");
  });

  await check("a conversation that someone else took over is listed for both", async () => {
    const taken = await ask("start here", "solo");
    await until("the first answer", async () => (await get<ThreadMeta[]>("/api/threads?limit=1&channel=default"))[0]?.status === "done");
    await ask("go on with it", "other", { threadId: taken.threadId });
    await page.reload();
    await card(taken.threadId).waitFor();
    await open("#/?agent=other@check");
    await card(taken.threadId).waitFor();
  });

  await check("opening and closing a conversation keeps the list", async () => {
    await open("#/?agent=solo@check");
    await shows("channel=default&agent=solo@check");
    await card(first.threadId).click();
    await page.locator(".thread-drawer").getByText("solo: the very first question").first().waitFor();
    await page.keyboard.press("Escape");
    await hash("#/?agent=solo@check");
    await shows("channel=default&agent=solo@check");
  });

  await check("a long conversation opens at its latest answer and the jump works by keyboard", async () => {
    const { threadId } = await ask("first navigation request", "solo");
    const details = () => get<{ meta: ThreadMeta }>(`/api/threads/${threadId}`);
    await until("first answer", async () => (await details()).meta.status === "done");
    const firstOrder = (await details()).meta.orderId;
    for (let i = 2; i <= 20; i++) {
      await ask(`navigation request ${i}`, "solo", { threadId });
      await until(`answer ${i}`, async () => {
        const { meta } = await details();
        return meta.turns === i && meta.status === "done";
      });
    }
    const latestOrder = (await details()).meta.orderId;
    await solo.ask({ body: "Which build should I use?", escalate: true, parentThreadId: threadId, parentOrderId: latestOrder });
    await open(`#/threads/${threadId}`);
    await page.evaluate((key) => localStorage.setItem("cafe-order-owner", key), ownerKey);
    await page.reload();
    const body = page.locator(".thread-body");
    const last = body.getByText("solo: navigation request 20", { exact: true });
    const visible = (locator: typeof last) => locator.evaluate((node) => {
      const scroll = node.closest(".thread-body")!.getBoundingClientRect();
      const item = node.getBoundingClientRect();
      return item.top >= scroll.top && item.top < scroll.bottom;
    });
    await last.waitFor();
    if (!(await visible(last))) throw new Error("the newest answer is outside the initial viewport");
    const answer = page.getByRole("button", { name: "Answer question", exact: true });
    const input = page.getByRole("textbox", { name: "Reply to the member who asked" });
    await answer.focus();
    await page.keyboard.press("Enter");
    if (!(await visible(input)) || !await input.evaluate((node) => document.activeElement === node)) {
      throw new Error("the shortcut did not focus the authorized answer form in view");
    }
    await input.fill("Use the test build.");
    await page.getByRole("button", { name: "Send answer", exact: true }).click();
    await answer.waitFor({ state: "detached" });
    let historyReads = 0;
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname.endsWith(`/api/threads/${threadId}`) && url.searchParams.get("limit") === "100") historyReads++;
    });
    const jump = page.getByRole("button", { name: "Jump to latest", exact: true });
    const before = await body.evaluate((node) => { node.scrollTop = 0; return node.scrollTop; });
    await jump.focus();
    await page.keyboard.press("Enter");
    if (!(await visible(last))) throw new Error("the newest answer is outside the viewport after the keyboard jump");
    if (historyReads) throw new Error("jumping within a complete newest page fetched history again");

    await body.evaluate((node, previous) => { node.scrollTop = previous; }, before);
    const older = body.getByRole("button", { name: "Load older conversations" });
    const olderUrl = (url: URL) => url.pathname.endsWith(`/api/threads/${threadId}`) && url.searchParams.has("before");
    let olderRequested = false;
    let releaseOlder!: () => void;
    const olderGate = new Promise<void>((resolve) => { releaseOlder = resolve; });
    await page.route(olderUrl, async (route) => {
      olderRequested = true;
      await olderGate;
      await route.continue();
    });
    const firstAnswer = body.getByText("solo: first navigation request", { exact: true });
    const middle = body.getByText("solo: navigation request 15", { exact: true });
    try {
      await older.click();
      await until("the pending older page", () => olderRequested);
      const beforePrepend = await middle.evaluate(async (node) => {
        const pane = node.closest<HTMLElement>(".thread-body")!;
        pane.scrollTop += node.getBoundingClientRect().top - pane.getBoundingClientRect().top - 180;
        await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        return node.getBoundingClientRect().top;
      });
      releaseOlder();
      await firstAnswer.waitFor();
      const afterPrepend = await middle.evaluate((node) => node.getBoundingClientRect().top);
      if (Math.abs(afterPrepend - beforePrepend) > 4) throw new Error("prepending moved the reader away from the turn they scrolled to");
    } finally {
      releaseOlder();
      await page.unroute(olderUrl);
    }
    await last.scrollIntoViewIfNeeded();
    await solo.report({ threadId, orderId: firstOrder, text: "late result for the first navigation request" });
    const report = body.getByText("late result for the first navigation request", { exact: true });
    await report.waitFor();
    if (!(await visible(last))) throw new Error("a live report moved the reader away from the visible answer");
    await jump.focus();
    await page.keyboard.press("Space");
    if (!(await visible(report))) throw new Error("jump missed the late report on the first Order");
    if (await report.evaluate((node) => node.closest("[data-conversation-turn]")?.getAttribute("data-conversation-turn")) !== firstOrder) {
      throw new Error("the late report was not grouped with its original request");
    }
    await open(`#/threads/${threadId}`);
    await report.waitFor();
    if (!(await visible(report))) throw new Error("opening the newest page missed the late report");
    await ask("fail the newest navigation request", "solo", { threadId });
    await until("the newest refusal", async () => (await details()).meta.declines.some((decline) => decline.reason === "the scripted check failed"));
    await open(`#/threads/${threadId}`);
    const refusal = body.getByText("the scripted check failed", { exact: true });
    await refusal.waitFor();
    if (!(await visible(refusal))) throw new Error("opening the newest page missed the refusal");
    await jump.focus();
    await page.keyboard.press("Enter");
    if (!await refusal.evaluate((node) => document.activeElement?.contains(node))) {
      throw new Error("the jump did not focus the newest refusal");
    }
  });

  await check("without the filter, paging reaches every conversation once", async () => {
    await open("#/?agent=solo@check");
    await page.getByTitle("Remove the participant filter").click();
    await hash("#/");
    // The filtered list may still stand there, with its own "No older conversations.".
    await page.getByTitle("Remove the participant filter").waitFor({ state: "detached" });
    await loadAll();
    await shows("channel=default");
  });

  await check("a page that was cut off for long shows everything after it is back", async () => {
    await open("#/");
    await loadAll();
    net.cut();
    for (let i = 0; i < MANY; i++) await ask(`while away ${i}`, "other");
    await settled("channel=default", MANY);
    net.mend();
    await card((await all("channel=default"))[0]!).waitFor({ timeout: 15_000 });
    await loadAll();
    await shows("channel=default");
  });

  await check("the page follows a restart of the daemon by itself", async () => {
    await open("#/");
    await card((await all("channel=default"))[0]!).waitFor();
    await running!.stop();
    await start();
    await until("the agents to come back", async () => (await get<Array<{ name: string; status: string }>>("/api/agents")).filter((a) => a.status !== "offline").length >= 3, 15_000);
    const after = await ask("after the restart", "other");
    await card(after.threadId).getByText("other: after the restart").waitFor({ timeout: 15_000 });
  });

  await check("a question from the Agents page goes to the channel the agent works in", async () => {
    await open("#/agents");
    await page.locator("article, .card").filter({ hasText: "ops-dev of the web check" }).getByRole("button", { name: "Ask it" }).click();
    await page.locator("form .hint").getByText("#ops").waitFor();
    await page.locator("#cafe-q").fill("asked in the browser");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    await until("the question in #ops", async () => (await get<ThreadMeta[]>("/api/threads?channel=ops")).some((m) => m.summary === "asked in the browser" && m.status === "done"));
    await page.getByText("ops-dev: asked in the browser").first().waitFor();
  });

  await check("linked work shows success and failure once, even while the original result is pending", async () => {
    const fresh = await ask("verify the linked work", "solo");
    await until("the original Order to close", async () => (await get<{ meta: ThreadMeta }>(`/api/threads/${fresh.threadId}`)).meta.status === "done");
    const parent = await get<{ meta: ThreadMeta }>(`/api/threads/${fresh.threadId}`);
    const link = { parentThreadId: fresh.threadId, parentOrderId: parent.meta.orderId };
    await solo.ask({ to: "other", body: "check the artifact", ...link });
    await solo.ask({ to: "other", body: "fail the scripted check", ...link });
    await until("the parent awaits a result", async () => (await get<{ meta: ThreadMeta }>(`/api/threads/${fresh.threadId}`)).meta.taskStatus === "awaiting_report");
    await open(`#/threads/${fresh.threadId}`);
    const summary = page.getByRole("button", { name: /Linked tasks \(2\).*1 complete.*1 without an answer/ });
    await summary.waitFor();
    const section = page.locator("section").filter({ has: summary });
    await section.locator(".pill[data-tone=ok]").waitFor();
    await section.locator(".pill[data-tone=danger], .pill[data-tone=warn]").waitFor();
  });

  await check("CLI and Web background controls update the live rail and keep the team recoverable", async () => {
    const roster = join(home, "rail-workspace");
    mkdirSync(roster);
    writeFileSync(join(roster, ".cafe"), "name: rail-team\nteam:\n  channel: nav-team\n  members:\n    - name: dev\n      duty: orchestrator\n      access: read-only\n");
    const cli = (action: string) => promisify(execFile)(process.execPath, [join(repo, "packages/cli/src/main.ts"), "team", action, "--dir", roster, "--json"], {
      cwd: roster, env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: `127.0.0.1:${daemonPort}`, CAFE_TOKEN: "t0k" },
    }).catch((error: { stdout: string; stderr: string; message: string }) => { throw new Error(error.stderr.trim() || error.stdout.trim() || error.message); });
    await cli("sync");
    await open("#/");
    const rail = page.locator("nav a.nav-subagent").filter({ hasText: "rail-team" });
    await rail.getByText("Start failed", { exact: true }).waitFor();
    let teamReads = 0;
    page.on("request", (req) => { if (new URL(req.url()).pathname === "/api/teams") teamReads++; });
    await cli("stop");
    await rail.waitFor({ state: "detached" });
    await cli("sync");
    await rail.waitFor({ state: "detached" });
    await cli("start");
    await rail.getByText("Start failed", { exact: true }).waitFor();
    await cli("stop");
    await rail.waitFor({ state: "detached" });
    if (teamReads) throw new Error("Feed refetched the Teams directory in response to a background change");

    // The browser needs a fresh stop snapshot if it missed the change while disconnected.
    net.cut();
    await cli("start");
    net.mend();
    await rail.waitFor({ timeout: 15_000 });
    await cli("stop");
    await rail.waitFor({ state: "detached" });

    await page.getByRole("link", { name: /^Teams/ }).click();
    const stopped = page.getByRole("button", { name: /rail-team.*Background stopped/ });
    await stopped.click();
    const details = page.getByRole("dialog", { name: "rail-team" });
    const directoryReads = teamReads;
    await agent("rail-independent");
    await row("rail-independent").waitFor();
    await details.getByRole("button", { name: "Start background members" }).click();
    await rail.waitFor();
    await details.getByRole("button", { name: "Stop background members" }).click();
    await rail.waitFor({ state: "detached" });
    await details.getByRole("button", { name: "Start background members" }).waitFor();
    if (teamReads !== directoryReads) throw new Error("live presence or background controls refetched the Teams directory");
  });

  await check("no script error on the page", async () => {
    if (crashes.length) throw new Error([...new Set(crashes)].join("; "));
  });
}

main()
  .catch((error: unknown) => { failures++; console.error(error); })
  .finally(async () => {
    for (const end of ends.reverse()) await Promise.resolve().then(end).catch((error: unknown) => { failures++; console.error(error); });
    console.log(failures ? `${failures} check(s) failed` : "all checks passed");
    process.exit(failures ? 1 : 0);
  });
