import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CONFIG_KEYS } from "../packages/daemon/src/config.ts";

/**
 * #94: `cafe config set security.tls.port 4999` was saved, but `cafe config get security.tls.port`
 * said "unknown config key": the key list stopped two levels down. The two commands must accept the
 * same keys, and a misspelt key must still fail with suggestions.
 */

const homes: string[] = [];
afterEach(() => {
  while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true });
});

function home(): string {
  const h = mkdtempSync(join(tmpdir(), "cafe-keys-"));
  homes.push(h);
  writeFileSync(join(h, "config.yml"), `host: desk\nport: 47841\ntoken: t0k\nsecurity:\n  mode: tls\n  tls:\n    port: 4778\n    caFingerprint: "${Array(32).fill("7F").join(":")}"\n`);
  return h;
}

function cafe(h: string, ...args: string[]) {
  return spawnSync(process.execPath, [join(import.meta.dirname, "..", "packages", "cli", "bin", "cafe.js"), ...args], {
    env: { ...process.env, CAFE_HOME: h, CAFE_DISCOVERY: "0", CAFE_DAEMON: "127.0.0.1:1" },
    encoding: "utf8",
    timeout: 20_000,
  });
}

describe("config keys reach every leaf (#94)", () => {
  it("lists third-level keys", () => {
    expect(CONFIG_KEYS).toEqual(expect.arrayContaining(["security.tls.port", "security.tls.caFingerprint", "security.tls.pins", "security.tls.sans", "router.model"]));
  });

  it("reads the TLS keys that config set writes", () => {
    const h = home();
    expect(cafe(h, "config", "get", "security.tls.port").stdout.trim()).toBe("4778");
    expect(cafe(h, "config", "get", "security.tls.caFingerprint").stdout.trim()).toBe([...Array(32)].map(() => "7F").join(":"));
    expect(JSON.parse(cafe(h, "config", "get", "security.tls.pins", "--json").stdout)).toEqual({});
  });

  it("every listed key can be read", () => {
    const h = home();
    for (const key of CONFIG_KEYS) {
      const r = cafe(h, "config", "get", key, "--json");
      expect(r.status, `${key}: ${r.stdout}${r.stderr}`).toBe(0);
    }
  }, 120_000);

  it("a misspelt key still fails, with suggestions", () => {
    const h = home();
    const r = cafe(h, "config", "get", "security.tls.prot");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("unknown config key 'security.tls.prot'");
    expect(r.stderr).toContain("security.tls.port");
  });

  it("config set refuses a key config get would not know, instead of saving nothing", () => {
    const h = home();
    const before = readFileSync(join(h, "config.yml"), "utf8");
    const r = cafe(h, "config", "set", "security.tls.prot", "4999");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("security.tls.port");
    expect(readFileSync(join(h, "config.yml"), "utf8")).toBe(before);
  });
});

it.each([
  ["port", "0", /1.*65535/], ["port", "70000", /1.*65535/], ["port", "-1", /1.*65535/],
  ["port", "1.5", /integer/i], ["port", "abc", /number/i], ["port", "", /number/i],
  ["security.tls.port", "70000", /65535/], ["router.timeoutMs", "-5", /greater than 0/i],
])("rejects invalid %s = %j without writing the file", (key, value, reason) => {
  const h = home();
  const file = join(h, "config.yml");
  const before = readFileSync(file, "utf8");
  const r = cafe(h, "config", "set", key, value, "--json");
  expect(r.status).toBe(1);
  expect(JSON.parse(r.stdout)).toMatchObject({ error: "bad_config_value", message: expect.stringMatching(reason), next: expect.stringContaining(key) });
  expect(readFileSync(file, "utf8")).toBe(before);
});

it("can correct a port already invalid in config.yml", () => {
  const h = home();
  const file = join(h, "config.yml");
  writeFileSync(file, "port: 70000\n");
  const fixed = cafe(h, "config", "set", "port", "65535");
  expect(fixed.status, `${fixed.stdout}${fixed.stderr}`).toBe(0);
  expect(readFileSync(file, "utf8")).toContain("port: 65535");
  expect(cafe(h, "config", "set", "security.tls.port", "0").status).toBe(0);
});

it("does not expose a generated token for an existing config without a stored token (#390)", () => {
  const h = home();
  const file = join(h, "config.yml");
  const original = "port: 47841\n";
  writeFileSync(file, original);
  const token = cafe(h, "--json", "config", "get", "token");
  expect(token.status).toBe(1);
  expect(JSON.parse(token.stdout).error).toBe("token_not_configured");
  const config = cafe(h, "--json", "config", "get", "--reveal");
  expect(config.status).toBe(0);
  expect(JSON.parse(config.stdout)).not.toHaveProperty("token");
  expect(readFileSync(file, "utf8")).toBe(original);
});

describe("cafe root show before this Host has the network CA (#94)", () => {
  it("prints the fingerprint it expects, so doctor's 'compare the CA fingerprint' can be done", () => {
    const h = home();
    const r = cafe(h, "root", "show");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain([...Array(32)].map(() => "7F").join(":"));
    expect(r.stdout).toMatch(/not .*joined|has not joined/i);
  });
});
