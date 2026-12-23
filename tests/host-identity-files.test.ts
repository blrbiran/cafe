import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { hostSlug } from "@cafe/protocol/names";
import { loadConfig } from "../packages/daemon/src/config.ts";
import { tlsPaths, writeLeaf } from "../packages/daemon/src/tls/store.ts";
import { startDaemon, tempDir, useCleanup } from "./helpers.ts";

const cleanup = useCleanup();

it("gives a machine name that addresses and certificates both accept", () => {
  expect(["Mac-mini.local", "--PC", "My Mac!", "a.-b-.c", "...", "x".repeat(80)].map(hostSlug)).toEqual(["Mac-mini", "PC", "My-Mac", "a.b.c", "localhost", "x".repeat(60)]);
});

it.skipIf(process.getuid?.() === 0)("starts from a read-only config that only lacks the machine name", () => {
  const home = tempDir(cleanup, "cafe-read-only-");
  writeFileSync(join(home, "config.yml"), "token: t0k\n");
  chmodSync(home, 0o500);
  cleanup.push(() => chmodSync(home, 0o700));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    expect(loadConfig(home, { persist: true })).toMatchObject({ token: "t0k", host: expect.any(String) });
    expect(warn).toHaveBeenCalledOnce();
  } finally { warn.mockRestore(); }
});

it("renews a certificate without touching the key file", () => {
  const home = tempDir(cleanup, "cafe-leaf-");
  mkdirSync(join(home, "tls"));
  writeLeaf(home, "a", { cert: "one", key: "key" });
  const { leafCertPath, leafKeyPath } = tlsPaths(home, "a");
  const { ino, mode } = statSync(leafKeyPath);
  writeLeaf(home, "a", { cert: "two", key: "key" });
  expect(statSync(leafKeyPath)).toMatchObject({ ino });
  expect(mode & 0o777).toBe(0o600);
  expect(readFileSync(leafCertPath, "utf8")).toBe("two");
});

it("lets a machine known only by its saved names back in with --replace", async () => {
  const root = await startDaemon("hub", { mode: "root", config: { hostNames: { old: { displayName: "Studio", aliases: [], legacyAliases: [] } } } });
  cleanup.push(root.stop);
  expect(root.daemon.createHostInvite({ replaceHost: "old" })).toMatchObject({ replaceHost: "old" });
  expect(() => root.daemon.createHostInvite({ replaceHost: "Studio" })).toThrow("no machine 'Studio'");
  expect(() => root.daemon.createHostInvite({ name: "old" })).toThrow("already used");
});
