import { expect, it } from "vitest";
import { Store } from "../packages/daemon/src/store.ts";
import { barista, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";

// Round 96 (#319 v12 A5): only a child Host reads the registry cache (its startup view of the Root's
// Agents until the Root resyncs), so the Root never writes it and a child writes one snapshot at
// most every two seconds and at stop — not one row per Agent status change.
const cleanup = useCleanup();

it("keeps the registry cache on a child only, as one consistent snapshot written at stop", async () => {
  const root = await startDaemon("rc-root", { mode: "root" });
  cleanup.push(() => root.stop());
  const child = await startDaemon("rc-child", { home: tempDir(cleanup), config: { root: root.addr } });
  let childStopped = false;
  cleanup.push(() => { if (!childStopped) return child.stop(); });
  await waitFor(() => child.daemon.rootOnline, 10_000);
  const b = await barista(root.addr, identity("rc-worker"));
  cleanup.push(() => b.client.close());
  await waitFor(() => child.daemon.registry.all().some((r) => r.name === "rc-worker"), 10_000);
  const version = child.daemon.registry.version;

  await child.stop();
  childStopped = true;
  const cached = new Store(child.home);
  cleanup.push(() => cached.close());
  const snapshot = cached.agents.loadRegistry();
  expect(snapshot.version).toBe(version);
  expect(snapshot.records.map((r) => r.name)).toContain("rc-worker");

  expect(root.daemon.store.agents.loadRegistry()).toEqual({ version: 0, records: [] });
});
