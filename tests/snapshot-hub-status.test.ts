import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { CafeConfig } from "../packages/daemon/src/config.ts";
import { Daemon } from "../packages/daemon/src/daemon.ts";

function daemon(config: { root?: string; mode?: "root" }, home = mkdtempSync(join(tmpdir(), "cafe-hub-view-"))) {
  return new Daemon({ config: CafeConfig.parse({ host: "local", security: { mode: "plaintext" }, ...config }), home, log: () => {} });
}

it("does not treat normal discovery or an unproven address as an absent Hub", async () => {
  const d = daemon({});
  try {
    expect(d.config.discovery).toBe(true);
    d.rootAddresses.remember(["candidate:4777"]);
    expect(await d.snapshotView()).toMatchObject({ isRoot: false, rootOnline: false, rootExpected: false });
  } finally {
    await d.stop();
  }
});

it("knows a configured Hub may be unreachable even without a matching daemon record", async () => {
  const d = daemon({ root: "hub:4777" });
  try {
    expect(d.daemons().some((record) => record.isRoot)).toBe(false);
    expect(await d.snapshotView()).toMatchObject({ isRoot: false, rootOnline: false, rootExpected: true });
  } finally {
    await d.stop();
  }
});

it("recognizes loss of the previously connected Hub after restart without a configured address", async () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-hub-view-"));
  const first = daemon({}, home);
  try {
    // This is what a successful uplink handshake records, including one found through discovery.
    first.rootAddresses.connected("discovered:4777");
  } finally {
    await first.stop();
  }
  const restarted = daemon({}, home);
  try {
    expect(restarted.config.root).toBeUndefined();
    expect(await restarted.snapshotView()).toMatchObject({ isRoot: false, rootOnline: false, rootExpected: true });
  } finally {
    await restarted.stop();
  }
});

it("reports an explicitly started Hub as itself, not as a child expecting one", async () => {
  const d = daemon({ mode: "root" });
  try {
    expect(await d.snapshotView()).toMatchObject({ isRoot: true, rootOnline: true, rootExpected: false });
  } finally {
    await d.stop();
  }
});
