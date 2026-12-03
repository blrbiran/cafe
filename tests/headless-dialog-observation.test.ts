import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { Supervisor } from "@cafe/daemon";
import { TeamSpec, type ChannelDigest } from "@cafe/protocol";
import { CafeClient } from "@cafe/protocol/client";
import { barista, identity, startDaemon, waitFor } from "./helpers.ts";

it("publishes a managed worker's cancellation once to the correct channel at an unchanged Thread cursor", async () => {
  const d = await startDaemon("dialog-status", { mode: "root" });
  const roster = join(d.home, "work");
  mkdirSync(roster);
  mkdirSync(join(roster, "another"));
  const runtime = join(d.home, "dialog-fixture.mjs");
  const gate = join(roster, "open-dialog");
  const ready = join(roster, "runtime-ready");
  const replied = join(roster, "runtime-reply");
  writeFileSync(runtime, `#!${process.execPath}
import { existsSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
createInterface({input:process.stdin}).on('line',line => {
  const response = JSON.parse(line);
  if (response.id === 'form' && response.cancelled === true) writeFileSync(${JSON.stringify(replied)}, 'yes');
});
if (process.env.CAFE_TEAM_MEMBER !== 'dev') { setInterval(() => {}, 1000); } else {
writeFileSync(${JSON.stringify(ready)}, 'yes');
const tick = setInterval(() => {
  if (!existsSync(${JSON.stringify(gate)})) return;
  clearInterval(tick);
  for (const [id, method] of [['notice','notify'],['withdraw','cancel'],['form','form']]) {
    console.log(JSON.stringify({type:'extension_ui_request',id,method,title:'PRIVATE-DIALOG-CONTENT'}));
  }
}, 10);
}
`, { mode: 0o755 });
  const sup = new Supervisor({ home: d.home, daemonAddr: d.addr, token: "t0k", piBin: runtime, trustUnverifiedRuntime: true, graceMs: 100 });
  d.daemon.supervisor = sup;
  const team = TeamSpec.parse({ name: "lab", channel: "lab", members: [{ name: "dev", dir: "." }] });
  const daemon = d.daemon as unknown as { emitDigests(): void; notifyAgent(id: string, method: string, params: unknown): void };
  const emit = () => daemon.emitDigests();
  const sent = vi.spyOn(daemon, "notifyAgent");
  const list = async () => await (await fetch(`http://${d.addr}/api/baristas`)).json() as Array<{
    member: string; pid: number; dialogCancellations?: { at: number; count: number };
  }>;
  const member = new CafeClient({ daemon: d.addr });
  const clients = [member];
  try {
    const digests: Array<ChannelDigest & { headlessDialogCancellations?: unknown[] }> = [];
    const other: ChannelDigest[] = [];
    const watch = await barista(d.addr, identity("watch", { observer: true, channels: ["lab"] }));
    const foreign = await barista(d.addr, identity("other-watch", { observer: true, channels: ["other"] }));
    clients.push(watch.client, foreign.client);
    watch.client.onDigest((x) => digests.push(x));
    foreign.client.onDigest((x) => other.push(x));
    const reg = await member.connect(identity("terminal", { channels: ["lab"], mode: "tui" }));
    await member.setWaitingFor({ kind: "select", since: 42 });
    await waitFor(() => d.daemon.registry.get(reg!.agentId)?.waitingFor?.since === 42);
    emit();
    await waitFor(() => digests.length === 1);
    expect(digests[0]?.threads).toEqual([]);

    sup.startTeam(roster, team, false);
    await waitFor(() => existsSync(ready));
    const [initial] = await list();
    expect(initial).toMatchObject({ member: "dev" });
    expect(initial?.dialogCancellations).toBeUndefined();
    writeFileSync(gate, "yes");
    await waitFor(() => existsSync(replied));
    const [after] = await list();
    expect(after?.dialogCancellations).toEqual({ at: expect.any(Number), count: 1 });
    expect(JSON.stringify(after)).not.toContain("PRIVATE-DIALOG-CONTENT");

    // A partial start can update the stored spec of an existing process. Its observation must
    // follow the team/channel it actually launched in, not that later administrative state.
    sup.startTeam(roster, TeamSpec.parse({ name: "lab", channel: "other", members: [{ name: "another", dir: "another" }] }), false);
    sent.mockClear();
    emit();
    await waitFor(() => digests.length === 2);
    expect(digests[1]).toMatchObject({ since: digests[0]!.since, threads: [],
      headlessDialogCancellations: [{ team: "lab", member: "dev", ...after!.dialogCancellations! }] });
    expect(digests[1]?.waiting).toBeUndefined();
    expect(JSON.stringify(digests[1])).not.toContain("PRIVATE-DIALOG-CONTENT");
    expect(sent.mock.calls.map(([id, method]) => [id, method])).toEqual([[watch.rec.agentId, "channel/digest"]]);
    expect(other).toEqual([]);
    sent.mockClear();
    emit();
    expect(sent).not.toHaveBeenCalled();
    daemon.notifyAgent(watch.rec.agentId, "channel/digest", { digest: { ...digests[1], digestId: "dialog-status:999" } });
    await watch.client.agents(); // Same socket: the replay was handled before the RPC response.
    expect(digests).toHaveLength(2);

    unlinkSync(gate);
    unlinkSync(replied);
    unlinkSync(ready);
    expect(sup.personStop(roster, "dev")).toBe(1);
    await waitFor(() => !sup.hasRetiringTeamGroup(realpathSync(roster), "dev"));
    sup.startTeam(roster, team, false);
    await waitFor(() => existsSync(ready));
    const replacement = (await list()).find((w) => w.member === "dev");
    expect(replacement?.pid).not.toBe(initial?.pid);
    expect(replacement?.dialogCancellations).toBeUndefined();
    writeFileSync(gate, "yes");
    await waitFor(() => existsSync(replied));
    emit();
    await waitFor(() => digests.length === 3);
    expect(digests[2]?.headlessDialogCancellations).toEqual([
      expect.objectContaining({ count: 1, member: "dev", launchId: expect.any(String) }),
    ]);
    expect(digests[2]?.headlessDialogCancellations).not.toEqual(digests[1]?.headlessDialogCancellations);
  } finally {
    for (const client of clients) client.close();
    await sup.shutdown();
    await d.stop();
  }
});
