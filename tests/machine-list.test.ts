import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadConfig } from "../packages/daemon/src/config.ts";
import { startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

const cleanup = useCleanup();
const TLS = { mode: "tls", tls: { port: 0 } };
type D = Awaited<ReturnType<typeof startDaemon>>;
const machine = (d: D, host: string) => d.daemon.daemons().find((x) => x.host === host);
const machinesCheck = (d: D) => d.daemon.doctor().checks.find((c) => c.name === "machines");

async function hub(home: string): Promise<D> {
  const d = await startDaemon("mlhub", { mode: "root", home, config: { security: TLS } });
  cleanup.push(d.stop);
  return d;
}

/** A hub that has stopped and started again while its one member, `mlkid`, stayed off. */
async function restartedHub(kidConfig: Record<string, unknown> = {}) {
  const home = tempDir(cleanup, "cafe-ml-hub-");
  const kidHome = mkdtempSync(join(tmpdir(), "cafe-ml-kid-"));
  cleanup.push(() => rmSync(kidHome, { recursive: true, force: true }));
  const first = await hub(home);
  const kid = await startEnrolledChild(first, "mlkid", { home: kidHome, config: kidConfig });
  cleanup.push(kid.stop);
  await waitFor(() => machine(first, "mlkid")?.online === true, 10_000);
  await kid.stop();
  await waitFor(() => machine(first, "mlkid")?.online === false);
  const seen = machine(first, "mlkid")!.lastSeenAt;
  await first.stop();
  return { home, kidHome, kidConfig: loadConfig(kidHome), seen, root: await hub(home) };
}

it("#533: a hub that restarted still lists an offline member, under the name it gave itself", async () => {
  const { root, seen } = await restartedHub({ displayName: "Reading room", aliases: ["readers"] });
  expect(machine(root, "mlkid")).toMatchObject({ online: false, displayName: "Reading room", aliases: ["readers"], lastSeenAt: seen });
  expect(machinesCheck(root)).toMatchObject({ level: "warn", detail: "offline: Reading room", next: expect.stringContaining("cafe host forget") });
  // Its name is still taken, and an address may use it.
  expect(() => root.daemon.createHostInvite({ name: "Reading room" })).toThrow(/already used by mlkid/);
  await expect(root.daemon.testHost("mlkid")).resolves.toMatchObject({ online: false });
});

it("#533: renames that member, and it has the new name when it returns", async () => {
  const { root, home, kidHome, kidConfig } = await restartedHub({ displayName: "Reading room" });
  // An alias is added to the name the machine chose; it does not replace or freeze it.
  root.daemon.renameHost("mlkid", undefined, { aliases: ["lib"] });
  expect(loadConfig(home).hostNames.mlkid).toMatchObject({ aliases: ["lib"] });
  expect(loadConfig(home).hostNames.mlkid!.displayName).toBeUndefined();
  expect(root.daemon.renameHost("Reading room", "Library")).toMatchObject({ host: "mlkid", displayName: "Library" });
  expect(loadConfig(home).hostNames.mlkid!.displayName).toBe("Library");
  const kid = await startDaemon("mlkid", { home: kidHome, config: { root: root.addr, displayName: "Reading room", security: { mode: "tls", tls: { ...kidConfig.security.tls, port: 0 } } } });
  cleanup.push(kid.stop);
  await waitFor(() => machine(root, "mlkid")?.online === true, 10_000);
  expect(machine(root, "mlkid")).toMatchObject({ displayName: "Library", legacyAliases: ["Reading room"].filter((n) => /^\S+$/.test(n)) });
  expect(() => root.daemon.renameHost("nobody", "x")).toThrow(/no machine 'nobody'\nnext: /);
});

it("a member removed from the network does not come back with a restart", async () => {
  const { root, home } = await restartedHub();
  await root.daemon.forgetHost("mlkid");
  expect(machine(root, "mlkid")).toBeUndefined();
  await root.stop();
  const again = await hub(home);
  expect(machine(again, "mlkid")).toBeUndefined();
  expect(machinesCheck(again)?.level).toBe("ok");
});

it("a Home that never saved the list takes it from its members and config.yml", async () => {
  const home = tempDir(cleanup, "cafe-ml-old-");
  const d = await startDaemon("mlhub", { mode: "root", home, config: { knownDaemons: { pc1: "ws://127.0.0.1:1" }, hostNames: { pc2: { displayName: "Lab" } } } });
  cleanup.push(d.stop);
  expect(machine(d, "pc1")).toMatchObject({ online: false, url: "ws://127.0.0.1:1", displayName: "pc1" });
  expect(machine(d, "pc2")).toMatchObject({ online: false, displayName: "Lab" });
  await expect(d.daemon.testHost("pc2")).rejects.toThrow(/no address is known for pc2\nnext: cafe host address pc2/);
});
