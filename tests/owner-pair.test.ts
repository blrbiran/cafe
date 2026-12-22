import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { startDaemon, useCleanup } from "./helpers.ts";

/** Spec 2026-12-19 one person §4.2: pair codes link a browser to the person on this Home. */
const cleanup = useCleanup();
const digest = (key: string) => createHash("sha256").update(key).digest("hex");
const cli = "a".repeat(64);
const browser = "b".repeat(64);
const phone = "d".repeat(64);

async function home() {
  const d = await startDaemon("pair");
  cleanup.push(d.stop);
  const operator = readFileSync(join(d.home, "operator.key"), "utf8");
  // §4.6: `cli` is this Home's CLI key, the person who links devices.
  writeFileSync(join(d.home, "order-owner.key"), cli, { mode: 0o600 });
  const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const res = await fetch(`http://${d.addr}${path}`, {
      method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };
  const mint = (key = cli, op: string | null = operator) => call("POST", "/api/owner/pair-codes", { "x-cafe-order-owner": key, ...(op ? { "x-cafe-operator-key": op } : {}) });
  const redeem = (code: unknown, key = browser) => call("POST", "/api/owner/pair", { "x-cafe-order-owner": key }, { code });
  return { d, operator, call, mint, redeem };
}

it("mints only with the operator credential and the owner key, and redeems a code once", async () => {
  const { d, mint, redeem, call, operator } = await home();
  expect((await mint(cli, null)).status).toBe(403);
  expect((await mint(cli, "wrong")).status).toBe(403);
  expect((await call("POST", "/api/owner/pair-codes", { "x-cafe-operator-key": operator })).status).toBe(401);
  const minted = await mint();
  expect(minted.status).toBe(200);
  expect(minted.body.code).toMatch(/^[A-Z2-7]{26}$/);
  expect(minted.body.expiresAt).toBeGreaterThan(Date.now() + 4 * 60_000);

  expect((await call("GET", "/api/owner", { "x-cafe-order-owner": browser })).body).toEqual({ linked: false });
  expect((await redeem(minted.body.code)).body).toEqual({ linked: true });
  expect(d.daemon.store.ownerLinks.person(digest(browser))).toBe(digest(cli));
  expect((await call("GET", "/api/owner", { "x-cafe-order-owner": browser })).body).toEqual({ linked: true });
  // One use.
  const again = await redeem(minted.body.code, phone);
  expect(again.status).toBe(400);
  expect(again.body.error).toBe("pair_code_invalid");
  expect(String(again.body.message)).toContain("cafe web");
  expect((await redeem("NOPE")).body.error).toBe("pair_code_invalid");
  // A code typed in lower case still works (once).
  expect((await redeem(String((await mint()).body.code).toLowerCase(), phone)).body).toEqual({ linked: true });
  expect((await call("DELETE", "/api/owner/pair", { "x-cafe-order-owner": phone })).body).toEqual({ linked: false });

  // Unlink this browser, then every device of the person.
  expect((await call("DELETE", "/api/owner/pair", { "x-cafe-order-owner": browser })).body).toEqual({ linked: false });
  expect(d.daemon.store.ownerLinks.person(digest(browser))).toBe(digest(browser));
  await redeem((await mint()).body.code, browser);
  await redeem((await mint()).body.code, phone);
  expect((await call("POST", "/api/owner/unlink-all", { "x-cafe-order-owner": cli })).status).toBe(403);
  const pending = await mint();
  expect((await call("POST", "/api/owner/unlink-all", { "x-cafe-order-owner": cli, "x-cafe-operator-key": operator })).body).toEqual({ removed: 2 });
  // A link still in a chat or on the lost phone stops working too.
  expect((await redeem(pending.body.code, phone)).body.error).toBe("pair_code_invalid");
});

it("never re-links a browser that belongs to someone else, and never links a person away", async () => {
  const { d, mint, redeem } = await home();
  const other = "e".repeat(64);
  expect((await redeem((await mint(cli)).body.code, browser)).status).toBe(200);
  // §4.6 (review I1): only this Home's CLI key mints, so no other credential can take the browser over.
  const foreign = await mint(other);
  expect(foreign.status).toBe(400);
  expect(foreign.body.error).toBe("not_owner");
  expect(d.daemon.store.ownerLinks.person(digest(browser))).toBe(digest(cli));
  // Redeeming with the person's own key changes nothing.
  expect((await redeem((await mint(cli)).body.code, cli)).body).toEqual({ linked: true });
  // A device's code mints for its person: links stay one level.
  const viaDevice = d.daemon.mintPairCode(browser);
  d.daemon.redeemPairCode(viaDevice.code, phone);
  expect(d.daemon.store.ownerLinks.person(digest(phone))).toBe(digest(cli));
  // A key with devices of its own (linked before only the Home key could mint) cannot become a device.
  const stranger = "f".repeat(64);
  expect(d.daemon.store.ownerLinks.link(digest(other), digest(stranger))).toBe("linked");
  expect(() => d.daemon.redeemPairCode(d.daemon.mintPairCode(cli).code, stranger)).toThrow(expect.objectContaining({ code: "conflict" }));
});

it("expires codes after 5 minutes and keeps at most 16 live", async () => {
  const { d } = await home();
  const t0 = 1_000_000;
  const old = d.daemon.mintPairCode(cli, t0);
  expect(() => d.daemon.redeemPairCode(old.code, browser, t0 + 5 * 60_000)).toThrow(/expired/);
  const first = d.daemon.mintPairCode(cli, t0);
  for (let i = 0; i < 16; i++) d.daemon.mintPairCode(cli, t0);
  expect(() => d.daemon.redeemPairCode(first.code, browser, t0 + 1)).toThrow(/expired/);
});

it("cafe web uses the serving instance's credential in encrypted links, not pending config", async () => {
  const d = await startDaemon("pair-link", { config: { advertise: "desk.test", security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(d.stop);
  const { setConfigValue } = await import("../packages/daemon/src/config.ts");
  setConfigValue("token", "pending-pair-token", d.home);
  const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), "--json", "web", "--link"], {
    env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "caller-pair-token", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  });
  const url = new URL(JSON.parse(stdout).url);
  expect(url.origin).toBe(`https://desk.test:${d.server.tlsPort}`);
  expect(new URLSearchParams(url.hash.slice(1)).get("token")).toBe("t0k");
  expect(new URLSearchParams(url.hash.slice(1)).get("pair")).toMatch(/^[A-Z2-7]{26}$/);
});

it("cafe web prints a pair link, refuses --link without an encrypted address, and unlinks every device", async () => {
  const { d, redeem } = await home();
  const cliRun = (...args: string[]) => promisify(execFile)(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), ...args], {
    env: { ...process.env, CAFE_HOME: d.home, CAFE_DAEMON: `http://${d.addr}`, CAFE_TOKEN: "t0k", CAFE_DISCOVERY: "0" }, timeout: 15_000,
  });
  const printed = JSON.parse((await cliRun("--json", "web", "--print")).stdout) as { url: string; expiresAt: number };
  expect(printed.url).toMatch(new RegExp(`^http://${d.addr.replace(/\./g, "\\.")}/#pair=[A-Z2-7]{26}$`));
  const cliKey = readFileSync(join(d.home, "order-owner.key"), "utf8");
  expect((await redeem(printed.url.split("pair=")[1])).body).toEqual({ linked: true });
  expect(d.daemon.store.ownerLinks.person(digest(browser))).toBe(digest(cliKey));
  expect((await cliRun("web", "--print")).stdout).toContain("it asks before linking");
  await expect(cliRun("web", "--link")).rejects.toMatchObject({ stderr: expect.stringContaining("no encrypted address") });
  expect((await cliRun("web", "--unlink-all")).stdout).toContain("unlinked 1 browser/device");
  expect(d.daemon.store.ownerLinks.person(digest(browser))).toBe(digest(browser));
});
