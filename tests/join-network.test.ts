// Spec 2026-12-23 permanent Host identity §8: a machine that has worked on its own joins a network with
// one command and keeps its identity and history. Real CLI processes and daemons in scratch Homes.
import { execFile } from "node:child_process";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import { barista, FAST, identity, startDaemon, tempDir, useCleanup, waitFor } from "./helpers.ts";
import { startEnrolledChild } from "./tls-helpers.ts";

const BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");
const cleanup = useCleanup();
type Hub = Awaited<ReturnType<typeof startDaemon>>;

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const port = (s.address() as { port: number }).port;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

function cafe(home: string, ...args: string[]): Promise<any> {
  return new Promise((done) => execFile(process.execPath, [BIN, ...args, "--json"], {
    env: { ...process.env, CAFE_HOME: home, CAFE_DAEMON: "", CAFE_TOKEN: "", CAFE_DISCOVERY: "0" }, timeout: 40_000,
  }, (_error, stdout, stderr) => {
    try { done(JSON.parse(stdout)); } catch { done({ unparsed: stdout, stderr }); }
  }));
}

const config = (home: string) => parse(readFileSync(join(home, "config.yml"), "utf8"));
const addrOf = (home: string) => `127.0.0.1:${config(home).port}`;

async function machine(host: string, extra: Record<string, unknown> = {}): Promise<string> {
  const home = tempDir(cleanup, `cafe-join-${host}-`);
  writeFileSync(join(home, "config.yml"), stringify({ host, port: await freePort(), advertise: "127.0.0.1", discovery: false, security: { mode: "tls", tls: { port: await freePort() } }, ...extra }));
  stopLater(home);
  return home;
}
function stopLater(home: string) {
  cleanup.push(async () => {
    let pid = 0;
    try { pid = Number(readFileSync(join(home, "daemon.lock"), "utf8")); } catch { /* not running */ }
    if (!pid) return;
    await cafe(home, "daemon", "stop");
    try { process.kill(pid); } catch { /* already gone */ }
  });
}

async function startHub(host = "hub"): Promise<Hub> {
  const root = await startDaemon(host, { mode: "root", home: tempDir(cleanup, "cafe-join-hub-"), timing: FAST, config: { security: { mode: "tls", tls: { port: 0 } } } });
  cleanup.push(root.stop);
  return root;
}
const invite = (root: Hub, input: { name?: string; replaceHost?: string } = {}) => root.daemon.createHostInvite(input).inviteCode;
const connect = (root: Hub, home: string, code: string) => cafe(home, "connect", root.addr, "--token", "t0k", "--invite", code);
const members = (root: Hub) => root.daemon.store.hosts.listHostIdentities().filter((m) => m.host !== root.daemon.host);
const eventIds = (d: { store: any }, threadId: string) => (d.store.db.prepare("SELECT event_id FROM events WHERE thread_id = ? ORDER BY seq").all(threadId) as { event_id: string }[]).map((e) => e.event_id);

/** Start the Home on its own and finish `n` conversations there. */
async function workAlone(home: string, n: number): Promise<{ hostId: string; pid: number; threads: string[]; attachment: string }> {
  expect(await cafe(home, "daemon", "start")).not.toHaveProperty("error");
  const { client } = await barista(addrOf(home), identity("worker"));
  const file = join(home, "note.txt");
  writeFileSync(file, "kept from before joining");
  const threads: string[] = [];
  for (let i = 0; i < n; i++) {
    const r = await cafe(home, "ask", "--to", "worker", `question ${i}`, ...(i === 0 ? ["--attach", file] : []));
    expect(r.threadId, JSON.stringify(r)).toBeTruthy();
    threads.push(r.threadId);
  }
  const health = await (await fetch(`http://${addrOf(home)}/api/health`)).json() as { hostId: string; pid: number };
  const attachment = (await cafe(home, "thread", threads[0]!)).meta.attachments[0].id as string;
  client.close();
  return { hostId: health.hostId, pid: health.pid, threads, attachment };
}

describe("joining a network keeps what the machine already is", () => {
  it("a working machine joins with one command: same identity, its history on the hub, both directions work", async () => {
    const root = await startHub();
    const home = await machine("laptop");
    const alone = await workAlone(home, 3);
    const joined = await connect(root, home, invite(root, { name: "studio" }));
    expect(joined).toMatchObject({ host: "laptop", hostId: alone.hostId, restarted: true, connected: true, restartRequired: false, earlierConversations: 3 });
    expect(members(root)).toMatchObject([{ hostId: alone.hostId, host: "laptop", state: "enrolled" }]);
    await waitFor(() => alone.threads.every((t) => root.daemon.metaOf(t)?.status === "done"), 10_000);
    const local = await (await fetch(`http://${addrOf(home)}/api/threads/${alone.threads[0]}`)).json() as { events: Array<{ eventId: string }> };
    expect(eventIds(root.daemon, alone.threads[0]!)).toEqual(local.events.map((e) => e.eventId));
    // Its own CA is kept, and its key is not beside the hub's certificate.
    expect(readdirSync(join(home, "tls"))).toEqual(expect.arrayContaining(["ca-before-join.crt", "ca-before-join.key"]));
    expect(existsSync(join(home, "tls", "ca.key"))).toBe(false);

    const { client } = await barista(addrOf(home), identity("worker"));
    cleanup.push(() => client.close());
    await waitFor(() => root.daemon.registry.all().some((r) => r.host === "laptop" && r.status !== "offline"), 10_000);
    // The display name routes; an earlier conversation goes on; its attachment opens from the hub.
    const fromHub = await root.daemon.createOrder({ kind: "order", body: "from the hub", to: "worker#1@studio" });
    await waitFor(() => root.daemon.metaOf(fromHub.threadId)?.status === "done", 10_000);
    const followUp = await cafe(home, "ask", "--thread", alone.threads[1]!, "--to", "worker", "one more thing");
    await waitFor(() => { const m = root.daemon.metaOf(alone.threads[1]!); return m?.orderId === followUp.orderId && m?.status === "done"; }, 10_000);
    const file = await fetch(`http://${root.addr}/api/artifacts/${alone.attachment}`);
    expect(await file.text()).toBe("kept from before joining");

    // A third member works with it too.
    const third = await startEnrolledChild(root, "third", { timing: FAST });
    cleanup.push(third.stop);
    await waitFor(() => third.daemon.rootOnline && third.daemon.registry.all().some((r) => r.host === "laptop"), 10_000);
    const across = await third.daemon.createOrder({ kind: "order", body: "from a third machine", to: "worker#1@laptop" });
    await waitFor(() => third.daemon.metaOf(across.threadId)?.status === "done", 10_000);

    // A copy of this Home (a cloned disk) must not join as the same machine while it is connected.
    const copy = tempDir(cleanup, "cafe-join-copy-");
    cpSync(home, copy, { recursive: true, filter: (p) => !/daemon\.lock|lease|\.sock$/.test(p) });
    expect(await connect(root, copy, invite(root))).toMatchObject({ error: "host_online", message: expect.stringContaining("copy") });
  }, 90_000);

  it("an unused machine gets a free name; a used one whose name is taken is refused and left as it was", async () => {
    const root = await startHub("desk");
    const unused = await machine("desk");
    expect(await cafe(unused, "daemon", "start")).not.toHaveProperty("error");
    expect(await connect(root, unused, invite(root))).toMatchObject({ host: "desk-2", restarted: true, connected: true, earlierConversations: 0 });
    expect(config(unused).host).toBe("desk-2");
    expect(members(root).map((m) => m.host)).toEqual(["desk-2"]);

    const used = await machine("desk");
    const { pid } = await workAlone(used, 1);
    const files = () => Object.fromEntries(["config.yml", "tls/desk.crt", "tls/desk.key", "tls/ca.crt", "tls/ca.key"].map((f) => [f, readFileSync(join(used, f), "utf8")]));
    const before = files();
    expect(await connect(root, used, invite(root))).toMatchObject({ error: "host_name_taken", next: expect.stringContaining("CAFE_HOME") });
    expect(files()).toEqual(before);
    expect(members(root).map((m) => m.host)).toEqual(["desk-2"]);
    expect((await (await fetch(`http://${addrOf(used)}/api/health`)).json() as { pid: number }).pid).toBe(pid);
  }, 90_000);

  it("a lost answer, repeated, gives the same identity", async () => {
    const root = await startHub();
    const home = await machine("fresh");
    const code = invite(root);
    const before = readFileSync(join(home, "config.yml"));
    const first = await connect(root, home, code);
    expect(first).toMatchObject({ host: "fresh", restarted: false, restartRequired: true });
    // As if the first run had ended before it saved anything but its request.
    writeFileSync(join(home, "config.yml"), before);
    for (const f of readdirSync(join(home, "tls"))) if (!f.startsWith("enroll-")) rmSync(join(home, "tls", f));
    expect(await connect(root, home, code)).toMatchObject({ host: "fresh", hostId: first.hostId });
    expect(members(root)).toHaveLength(1);
    expect(await connect(root, home, code)).toMatchObject({ unchanged: true });
    expect(await cafe(home, "daemon", "start")).not.toHaveProperty("error");
    await waitFor(() => root.daemon.daemons().some((d) => d.host === "fresh" && d.online), 10_000);
  }, 60_000);

  it("a removed machine comes back as itself, and a reinstalled one takes the old place only while unused", async () => {
    const root = await startHub();
    const home = await machine("mac");
    const { hostId, threads } = await workAlone(home, 1);
    const old = invite(root);
    const early = invite(root);
    expect(await connect(root, home, old)).toMatchObject({ connected: true });
    await cafe(home, "daemon", "stop");
    await waitFor(() => !root.daemon.daemons().find((d) => d.host === "mac")?.online, 10_000);
    await root.daemon.forgetHost("mac");
    // Neither the used invitation nor an unused one from before the removal undoes the removal.
    for (const code of [old, early]) expect(await connect(root, home, code)).toMatchObject({ error: "host_revoked", message: expect.stringContaining("--replace mac") });
    expect(await connect(root, home, invite(root))).toMatchObject({ host: "mac", hostId, restarted: false });
    expect(await cafe(home, "daemon", "start")).not.toHaveProperty("error");
    await waitFor(() => root.daemon.metaOf(threads[0]!) !== undefined && !!root.daemon.daemons().find((d) => d.host === "mac")?.online, 10_000);
    await cafe(home, "daemon", "stop");
    await waitFor(() => !root.daemon.daemons().find((d) => d.host === "mac")?.online, 10_000);

    const used = await machine("other");
    await workAlone(used, 1);
    expect(await connect(root, used, invite(root, { replaceHost: "mac" }))).toMatchObject({ error: "host_identity_in_use" });
    const reinstalled = await machine("new-mac");
    expect(await cafe(reinstalled, "daemon", "start")).not.toHaveProperty("error");
    expect(await connect(root, reinstalled, invite(root, { replaceHost: "mac" }))).toMatchObject({ host: "mac", hostId, connected: true });
    expect(members(root)).toHaveLength(1);
  }, 90_000);

  it("a Home from the plaintext era joins: its old conversations stay local, new ones sync", async () => {
    const root = await startHub();
    const home = await machine("plain", { security: { mode: "plaintext", tls: { port: await freePort() } } });
    const { threads } = await workAlone(home, 1);
    expect(await connect(root, home, invite(root))).toMatchObject({ host: "plain", connected: true, earlierConversations: 0 });
    const { client } = await barista(addrOf(home), identity("worker"));
    cleanup.push(() => client.close());
    const next = await cafe(home, "ask", "--to", "worker", "after joining");
    await waitFor(() => root.daemon.metaOf(next.threadId)?.status === "done", 10_000);
    expect(root.daemon.metaOf(threads[0]!)).toBeUndefined();
    expect(await cafe(home, "thread", threads[0]!)).not.toHaveProperty("error");
  }, 60_000);

  it("saves the join when the hub goes away, and connects by itself later", async () => {
    const root = await startHub();
    const home = await machine("later");
    await cafe(home, "daemon", "start");
    // The hub answers the invitation but refuses the link: `connect` still ends, saying it is saved.
    (root.daemon as any).onChildDaemon = () => { throw new Error("not now"); };
    const r = await connect(root, home, invite(root));
    expect(r).toMatchObject({ host: "later", restarted: true, connected: false });
    delete (root.daemon as any).onChildDaemon;
    await waitFor(() => !!root.daemon.daemons().find((d) => d.host === "later")?.online, 20_000);
  }, 60_000);

  it("a join interrupted before the restart is finished by the same command", async () => {
    const root = await startHub();
    const home = await machine("halfway");
    const { hostId } = await workAlone(home, 1);
    const code = invite(root);
    // Saved, but the daemon still runs on its own: join a stopped copy, then put its files here.
    const copy = tempDir(cleanup, "cafe-join-half-");
    cpSync(home, copy, { recursive: true, filter: (p) => !/daemon\.lock|lease|\.sock$/.test(p) });
    expect(await connect(root, copy, code)).toMatchObject({ hostId, restarted: false });
    for (const f of ["config.yml", "tls"]) cpSync(join(copy, f), join(home, f), { recursive: true });
    rmSync(join(home, "tls", "ca.key"));
    expect(await connect(root, home, code)).toMatchObject({ alreadyEnrolled: true, restarted: true, connected: true });
    expect(await connect(root, home, code)).toMatchObject({ unchanged: true });
  }, 60_000);

  it("a Home whose first answer was lost keeps that identity when it is used alone, and joins with a new invitation", async () => {
    const root = await startHub();
    const home = await machine("ghost");
    const before = readFileSync(join(home, "config.yml"));
    const first = await connect(root, home, invite(root));
    writeFileSync(join(home, "config.yml"), before);
    for (const f of readdirSync(join(home, "tls"))) if (!f.startsWith("enroll-")) rmSync(join(home, "tls", f));
    expect(await workAlone(home, 1)).toMatchObject({ hostId: first.hostId });
    expect(await connect(root, home, invite(root))).toMatchObject({ host: "ghost", hostId: first.hostId, connected: true, earlierConversations: 1 });
    expect(members(root)).toHaveLength(1);
  }, 60_000);

  it("an unused machine whose hostname no network can use gets one that works", async () => {
    const root = await startHub();
    const home = await machine("-My-Mac-");
    expect(await cafe(home, "daemon", "start")).not.toHaveProperty("error");
    expect(await connect(root, home, invite(root))).toMatchObject({ host: "My-Mac", connected: true });
  }, 60_000);
});
