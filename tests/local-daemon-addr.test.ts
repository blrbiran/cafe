import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { localDaemonAddr } from "@cafe/protocol/local-daemon";
import { DEFAULT_PORT } from "@cafe/protocol/version";
import { CafeHttpClient } from "../packages/connector/src/client.ts";

/** #319 v10 C8: non-CLI clients find the local Daemon on the person's configured port, like the CLI. */
const homes: string[] = [];
afterEach(() => { while (homes.length) rmSync(homes.pop()!, { recursive: true, force: true }); });

function home(config?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "cafe-addr-"));
  homes.push(dir);
  if (config !== undefined) writeFileSync(join(dir, "config.yml"), config);
  return dir;
}

describe("local Daemon address (#319 v10 C8)", () => {
  it("uses the configured port when CAFE_DAEMON is not set", () => {
    expect(localDaemonAddr({ CAFE_HOME: home("port: 48123\nhost: x\n") })).toBe("127.0.0.1:48123");
  });

  it("prefers CAFE_DAEMON, and falls back to the default port without a usable config", () => {
    expect(localDaemonAddr({ CAFE_HOME: home("port: 48123\n"), CAFE_DAEMON: "10.0.0.2:4777" })).toBe("10.0.0.2:4777");
    expect(localDaemonAddr({ CAFE_HOME: home() })).toBe(`127.0.0.1:${DEFAULT_PORT}`);
    expect(localDaemonAddr({ CAFE_HOME: home("port: [not, a, port]\n") })).toBe(`127.0.0.1:${DEFAULT_PORT}`);
  });

  it("is what the connector SDK dials by default", () => {
    const saved = { home: process.env.CAFE_HOME, daemon: process.env.CAFE_DAEMON };
    try {
      process.env.CAFE_HOME = home("port: 48124\n");
      delete process.env.CAFE_DAEMON;
      expect(new CafeHttpClient().base).toBe("http://127.0.0.1:48124");
    } finally {
      if (saved.home === undefined) delete process.env.CAFE_HOME; else process.env.CAFE_HOME = saved.home;
      if (saved.daemon === undefined) delete process.env.CAFE_DAEMON; else process.env.CAFE_DAEMON = saved.daemon;
    }
  });
});

describe("client loopback check (#319 v10 C8)", () => {
  it("treats localhost, ::1 in any spelling and 127/8 as this machine, and nothing else", async () => {
    const { isLoopbackAddr, isLoopbackHost } = await import("@cafe/protocol/urls");
    for (const h of ["localhost", "LOCALHOST", "::1", "[::1]", "127.0.0.1", "127.0.0.2"]) expect(isLoopbackHost(h), h).toBe(true);
    for (const h of ["10.0.0.1", "example.com", "localhost.example.com", "128.0.0.1", "::2"]) expect(isLoopbackHost(h), h).toBe(false);
    for (const a of ["127.0.0.1:4777", "[::1]:4777", "localhost:4777", "http://127.0.0.5:4777", "https://localhost", "::1"]) expect(isLoopbackAddr(a), a).toBe(true);
    for (const a of ["10.0.0.2:4777", "https://example.com", "http://[::2]:1"]) expect(isLoopbackAddr(a), a).toBe(false);
  });
});
