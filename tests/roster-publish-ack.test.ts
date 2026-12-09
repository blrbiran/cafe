import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TeamSpec } from "@cafe/protocol";
import { FAST, startDaemon, useCleanup, waitFor } from "./helpers.ts";

const cleanup = useCleanup();
const spec = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", duty: "developer", dir: ".", mode: "headless" }] });

describe("a child's roster is published when the Root acknowledges it (#319 v14 A)", () => {
  it("reports pending until the Root answers, and again for a revision the Root has not seen", async () => {
    // The Root restarts on the same home below: supply it, so stopping the first daemon keeps it.
    const rootHome = mkdtempSync(join(tmpdir(), "cafe-ack-root-"));
    cleanup.push(() => rmSync(rootHome, { recursive: true, force: true }));
    const root = await startDaemon("ack-root", { mode: "root", timing: FAST, home: rootHome });
    cleanup.push(root.stop);
    const child = await startDaemon("ack-child", { config: { root: root.addr }, timing: FAST });
    cleanup.push(child.stop);
    await waitFor(() => child.daemon.rootOnline);

    child.daemon.publishRoster(child.home, spec);
    await child.daemon.rosterPublished(child.home);
    expect(child.daemon.teamPublishPending(child.home)).toBe(false);
    expect(root.daemon.rosterBook.get("ack-child/lab/lab")?.members.map((m) => m.name)).toEqual(["dev"]);

    // With the Root away the new revision cannot be acknowledged; reconnecting publishes it.
    const port = root.server.port;
    await root.stop();
    await waitFor(() => !child.daemon.rootOnline);
    child.daemon.publishRoster(child.home, TeamSpec.parse({ ...spec, members: [...spec.members, { name: "qa", duty: "tester", dir: ".", mode: "headless" }] }));
    expect(child.daemon.teamPublishPending(child.home)).toBe(true);
    const back = await startDaemon("ack-root", { mode: "root", timing: FAST, home: rootHome, port });
    cleanup.push(back.stop);
    await waitFor(() => !child.daemon.teamPublishPending(child.home), 10_000);
    expect(back.daemon.rosterBook.get("ack-child/lab/lab")?.members.map((m) => m.name).sort()).toEqual(["dev", "qa"]);
  }, 30_000);
});
