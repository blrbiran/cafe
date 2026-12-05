import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiscordConnector, chunkText, filterReason, followAndSend, readConfig, recover, useReason, type DiscordPlatform, type PlatformMessage } from "../packages/connector/src/discord-core.ts";
import { createConnectorContext } from "../packages/connector/src/sdk.ts";
import { Outbox } from "../packages/connector/src/state.ts";
import { createDiscordJsPlatform, downloadDiscordAttachment } from "../packages/connector/src/discordjs.ts";
import { barista, identity, startDaemon, waitFor } from "./helpers.ts";

it("disables redirects for Discord attachment downloads", async () => {
  const attachment = { id: "a1", name: "notes.txt", url: "https://cdn.discordapp.com/attachments/1/notes.txt", size: 5 };
  const fetchLocal: typeof fetch = async (url, options) => {
    expect(url).toBe(attachment.url);
    expect(options?.redirect).toBe("error");
    return new Response("notes");
  };
  const result = await downloadDiscordAttachment(attachment, { maxBytes: 1024 }, fetchLocal);
  expect(new TextDecoder().decode(result.bytes)).toBe("notes");
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("discord.js adapter", () => {
  /**
   * discord.js 14's `channel.send` takes a single options object. Passing the text and an options
   * object as two positional arguments silently drops the options, so the dedupe nonce never reaches
   * Discord and a crash-recovery resend double-posts. This drives the real adapter with a fake module.
   */
  it("sends text and the dedupe nonce in one options object", async () => {
    const calls: unknown[][] = [];
    const channel = {
      isDMBased: () => true,
      async send(...args: unknown[]) {
        calls.push(args);
        return {};
      },
    };
    const listeners = new Map<string, (...args: any[]) => void>();
    class FakeClient {
      user = { id: "bot" };
      options = {};
      isReady() {
        return true;
      }
      on(event: string, fn: (...args: any[]) => void) {
        listeners.set(event, fn);
        return this;
      }
      async login() {
        listeners.get("ready")?.();
        return {};
      }
      async destroy() {}
    }
    const fakeModule = {
      Client: FakeClient,
      Events: { ClientReady: "ready", ShardReconnecting: "shardReconnecting", ShardDisconnect: "shardDisconnect", ShardReady: "shardReady", ShardResume: "shardResume" },
      GatewayIntentBits: { Guilds: 1, GuildMessages: 2, MessageContent: 3, DirectMessages: 4 },
      Partials: { Channel: 1 },
    };

    const config = { token: "x", allowDMs: true };
    const platform = await createDiscordJsPlatform({ config } as any, { loadDiscordJs: () => fakeModule });
    const connected = platform.connect(async () => {}, () => {});
    // Deliver a message so the adapter remembers the channel, as it does in production.
    listeners.get("messageCreate")?.({
      id: "m1",
      content: "hi",
      guildId: null,
      channelId: "c1",
      channel,
      author: { id: "u1" },
    });
    await platform.send("c1", "hello", { nonce: "abc123" });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(1);
    expect(calls[0][0]).toEqual({ content: "hello", nonce: "abc123", enforceNonce: true });
    config.allowDMs = false;
    await expect(platform.send("c1", "never send this")).rejects.toThrow(/current scope/);
    expect(calls).toHaveLength(1);

    await platform.close();
    await connected.catch(() => {});
  });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const baseMsg = (over: Partial<PlatformMessage> = {}): PlatformMessage => ({
  eventId: "m1",
  guildId: "g1",
  channelId: "c1",
  userId: "u1",
  text: "how do I deploy?",
  mentionsBot: true,
  authorIsBot: false,
  ...over,
});

describe("discord filter", () => {
  const cfg = readConfig({ allowGuilds: ["g1"], allowChannels: ["c1"], allowUsers: ["u1"] });

  it("accepts an allowlisted mention and explains each rejection", () => {
    expect(filterReason(baseMsg(), cfg)).toBeUndefined();
    expect(filterReason(baseMsg({ authorIsBot: true }), cfg)).toMatch(/bot/);
    expect(filterReason(baseMsg({ text: "   " }), cfg)).toMatch(/empty/);
    expect(filterReason(baseMsg({ mentionEveryone: true }), cfg)).toMatch(/everyone/);
    expect(filterReason(baseMsg({ guildId: "g2" }), cfg)).toMatch(/g2.*allowGuilds/);
    expect(filterReason(baseMsg({ channelId: "c2" }), cfg)).toMatch(/c2.*allowChannels/);
    expect(filterReason(baseMsg({ userId: "u2" }), cfg)).toMatch(/u2.*allowUsers/);
    expect(filterReason(baseMsg({ mentionsBot: false }), cfg)).toMatch(/mention/);
  });

  it("honours requireMention: false and the DM switch", () => {
    const relaxed = readConfig({ allowChannels: ["c1"], requireMention: false });
    expect(filterReason(baseMsg({ mentionsBot: false }), relaxed)).toBeUndefined();
    const noDm = readConfig({});
    expect(filterReason(baseMsg({ guildId: undefined, channelId: "dm1" }), noDm)).toMatch(/direct messages/);
    const dm = readConfig({ allowDMs: true });
    expect(filterReason(baseMsg({ guildId: undefined, channelId: "dm1", mentionsBot: false }), dm)).toBeUndefined();
  });
});

describe("discord chunking", () => {
  it("splits long replies under the 2000-char limit at a boundary", () => {
    const text = Array.from({ length: 400 }, (_, i) => `line ${i}`).join("\n");
    const chunks = chunkText(text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 500)).toBe(true);
    expect(chunks.join("\n").replace(/\n+/g, "\n")).toBe(text.replace(/\n+/g, "\n"));
    expect(chunkText("short")).toEqual(["short"]);
  });
});

describe("discord attachment policy", () => {
  const withAttachment = (url: string, over: Partial<PlatformMessage> = {}) =>
    baseMsg({ text: "look at this", attachments: [{ id: "a1", name: "screen.png", url, size: 12, contentType: "image/png" }], ...over });

  it("is off unless the connector opts in", () => {
    const cfg = readConfig({ allowChannels: ["c1"], allowUsers: ["u1"] });
    expect(useReason(withAttachment("https://cdn.discordapp.com/a.png"), cfg)).toMatch(/attachments are disabled/);
  });

  it("downloads only from the explicit CDN allowlist over https", () => {
    const cfg = readConfig({ allowChannels: ["c1"], allowUsers: ["u1"], allowAttachments: true });
    expect(useReason(withAttachment("https://cdn.discordapp.com/attachments/1/a.png"), cfg)).toBeUndefined();
    expect(useReason(withAttachment("https://evil.example/a.png"), cfg)).toMatch(/not an allowed attachment host/);
    expect(useReason(withAttachment("http://cdn.discordapp.com/a.png"), cfg)).toMatch(/https/);
    // A host that merely ends with the allowed name must not pass.
    expect(useReason(withAttachment("https://cdn.discordapp.com.evil.example/a.png"), cfg)).toMatch(/not an allowed/);
  });

  it("honours a custom allowlist and the size limit", () => {
    const cfg = readConfig({ allowChannels: ["c1"], allowUsers: ["u1"], allowAttachments: true, attachmentHosts: ["files.example"] });
    expect(useReason(withAttachment("https://files.example/a.png"), cfg)).toBeUndefined();
    expect(useReason(withAttachment("https://cdn.discordapp.com/a.png"), cfg)).toMatch(/not an allowed/);
    expect(useReason(withAttachment("https://files.example/a.png", { attachments: [{ id: "a1", name: "big.bin", url: "https://files.example/big.bin", size: 999_999_999, contentType: "application/octet-stream" }] }), cfg)).toMatch(/too large/);
  });

  it("accepts a message that is only an attachment when attachments are enabled", () => {
    const cfg = readConfig({ allowChannels: ["c1"], allowUsers: ["u1"], allowAttachments: true });
    expect(filterReason(withAttachment("https://cdn.discordapp.com/a.png", { text: "" }), cfg)).toBeUndefined();
    // Without the opt-in, an empty message stays empty.
    expect(filterReason(baseMsg({ text: "" }), readConfig({ allowChannels: ["c1"] }))).toMatch(/empty/);
  });
});

describe("discord attachments end to end (fake platform)", () => {
  /** A fake Discord where attachments "download" locally; the URL policy is still the core's. */
  function fakePlatform(attachmentBytes = new Map<string, Uint8Array>()) {
    const sent: Array<{ channelId: string; text: string; nonce?: string }> = [];
    const downloaded: string[] = [];
    let deliver: (m: PlatformMessage) => Promise<void> = async () => {};
    let markReady: () => void = () => {};
    const ready = new Promise<void>((r) => (markReady = r));
    const platform: DiscordPlatform = {
      async connect(onMessage, _onError, onReady) {
        deliver = onMessage;
        onReady?.();
        markReady();
        await new Promise<void>((resolve) => {
          const t = setInterval(() => resolve(), 20);
          t.unref?.();
          setTimeout(() => clearInterval(t), 60_000).unref?.();
        });
      },
      async download(a) {
        downloaded.push(a.url);
        const bytes = attachmentBytes.get(a.url);
        if (!bytes) throw new Error(`fake platform has no bytes for ${a.url}`);
        return { bytes, name: a.name, mime: a.contentType ?? "application/octet-stream" };
      },
      async send(channelId, text, opts) {
        sent.push({ channelId, text, nonce: opts?.nonce });
      },
      async close() {},
    };
    return { platform, sent, downloaded, ready, push: (m: PlatformMessage) => deliver(m) };
  }

  it.each([
    { guildId: "g1", text: "please read this", expectedBody: "please read this" },
    { guildId: undefined, text: "", expectedBody: "Please see the attached file." },
  ])("attaches an allowlisted file without adding its contents to the prompt (guild=$guildId)", async ({ guildId, text, expectedBody }) => {
    const d = await daemonWithBarista();
    const seenOrders: Array<{ body: string; attachments?: Array<{ name: string; id: string }> }> = [];
    const b2 = await barista(d.addr, identity("reader", { description: "reads files" }), async (h) => {
      await h.ack();
      seenOrders.push({ body: h.order.body, attachments: (h.order.attachments ?? []).map((a) => ({ name: a.name, id: a.id })) });
      await h.reply("read it");
    });
    cleanups.push(() => b2.client.close());

    const stateDir = tempDir("cafe-discord-attach-");
    const { writeFileSync } = await import("node:fs");
    const url = "https://cdn.discordapp.com/attachments/1/notes.txt";
    const fake = fakePlatform(new Map([[url, new TextEncoder().encode("secret file body")]]));
    writeFileSync(
      stateDir + "/config.json",
      JSON.stringify({ token: "x", allowChannels: ["c1"], allowUsers: ["u1"], allowAttachments: true, allowDMs: true, requireMention: true }),
    );
    const reports: Array<Record<string, unknown>> = [];
    const main = createDiscordConnector({
      platform: async () => fake.platform,
      env: { CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k", CAFE_CONNECTOR_KEY: d.connectorKey, CAFE_CONNECTOR_STATE: stateDir, CAFE_CONNECTOR_NAME: "discord", CAFE_CONNECTOR_CONFIG: join(stateDir, "config.json") },
      heartbeatMs: 0,
      output: (report) => reports.push(report),
    });
    const runP = main.run();
    await fake.ready;
    expect(reports.filter((report) => report.type === "heartbeat")).toMatchObject([
      { connection: "connecting", pid: process.pid },
      { connection: "connected", pid: process.pid },
    ]);
    await fake
      .push(
        baseMsg({
          eventId: "e-att",
          guildId,
          text,
          mentionsBot: Boolean(guildId),
          attachments: [{ id: "a1", name: "notes.txt", url, size: 16, contentType: "text/plain" }],
        }),
      )
      .catch(() => {});
    await waitFor(() => fake.sent.some((s) => s.text === "read it"), 8_000);
    expect(fake.downloaded).toEqual([url]);
    const order = seenOrders.at(-1)!;
    expect(order.body).toBe(expectedBody);
    expect(order.body).not.toContain("secret file body");
    expect(order.attachments?.map((a) => a.name)).toEqual(["notes.txt"]);
    const snapshot = await fetch(`http://${d.addr}/api/snapshot`).then((res) => res.json());
    expect(snapshot.threads).toEqual(expect.arrayContaining([
      expect.objectContaining({ origin: "agent", via: expect.objectContaining({ address: expect.stringMatching(/^discord@/) }) }),
    ]));
    main.stop();
    await runP.catch(() => {});
  }, 20_000);

  it.each(["sent", "failed"] as const)("resumes the original known Order after a Discord send failure and cold adapter restart (%s)", async (savedStatus) => {
    const d = await daemonWithBarista();
    const stateDir = tempDir("cafe-discord-known-");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(stateDir, "config.json"), JSON.stringify({ token: "x", allowGuilds: ["g1"], allowChannels: ["c1"], allowUsers: ["u1"] }));
    const env = { CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k", CAFE_CONNECTOR_KEY: d.connectorKey, CAFE_CONNECTOR_STATE: stateDir,
      CAFE_CONNECTOR_NAME: "discord", CAFE_CONNECTOR_CONFIG: join(stateDir, "config.json") };
    const create = vi.spyOn(d.daemon, "createOrder");
    const fake = fakePlatform();
    const nonces: Array<string | undefined> = [];
    fake.platform.send = async (_channel, _text, opts) => {
      nonces.push(opts?.nonce);
      throw new Error("fixture: outgoing send failed");
    };
    const signalListeners = [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];
    const main = createDiscordConnector({ platform: async () => fake.platform, env, heartbeatMs: 0, output: () => {} });
    const first = main.run();
    try {
      await fake.ready;
      await fake.push(baseMsg({ eventId: "known-order" }));
    } finally {
      main.stop();
      await first;
    }
    expect([process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")]).toEqual(signalListeners);
    const known = new Outbox(stateDir).get("known-order");
    expect(known).toMatchObject({ status: "sent", threadId: expect.any(String), orderId: expect.any(String), error: expect.stringContaining("outgoing send failed") });
    expect(known?.delivered).not.toBe(true);
    expect(nonces).toHaveLength(1);
    const beforeRestart = new Outbox(stateDir);
    if (savedStatus === "failed") beforeRestart.markFailed("known-order", "persisted by the previous version");
    beforeRestart.add({ eventId: "ambiguous", channel: "c1", user: "u1", text: "/new would resubmit", status: "pending" });

    const sends: Array<{ content: string; nonce?: string; enforceNonce?: boolean }> = [];
    let unblock!: () => void;
    const held = new Promise<void>((resolve) => { unblock = resolve; });
    const channels: string[] = [];
    const listeners = new Map<string, (...args: any[]) => void>();
    class ColdClient {
      loggedIn = false;
      user = { id: "bot" };
      on(event: string, listener: (...args: any[]) => void) { listeners.set(event, listener); }
      isReady() { return this.loggedIn; }
      async login() { this.loggedIn = true; listeners.get("ready")?.(); }
      async destroy() { this.loggedIn = false; }
      channels = { fetch: async (id: string) => {
        expect(this.loggedIn).toBe(true);
        channels.push(id);
        return { guildId: "g1", send: async (options: typeof sends[number]) => {
          sends.push(options);
          if (options.nonce === nonces[0]) await held;
        } };
      } };
    }
    const mod = { Client: ColdClient, GatewayIntentBits: {}, Partials: {} };
    const cold = createDiscordConnector({ env, heartbeatMs: 0, output: () => {}, platform: () =>
      createDiscordJsPlatform(createConnectorContext({ env, output: () => {} }), { loadDiscordJs: () => mod }) });
    const retry = cold.run();
    try {
      await waitFor(() => sends.length > 0, 5000);
      expect(channels).toEqual(["c1"]); // No gateway traffic has seeded the cache yet.
      const channel = { guildId: "g1", send: async (options: typeof sends[number]) => { sends.push(options); } };
      for (const [id, content] of [["known-order", "replayed"], ["ambiguous", "/new would resubmit"], ["unrelated", "other message"]]) {
        listeners.get("messageCreate")?.({ id, content, guildId: "g1", channelId: "c1", author: { id: "u1" },
          channel, mentions: { users: { has: () => true } } });
      }
      await waitFor(() => sends.some((s) => s.content === "answered: other message"), 5000);
      expect(sends.filter((s) => s.nonce === nonces[0])).toEqual([{
        content: "answered: how do I deploy?", nonce: nonces[0], enforceNonce: true,
      }]);
      expect(create).toHaveBeenCalledTimes(2); // Original POST and unrelated control, no retry POST.
      expect(new Outbox(stateDir).get("ambiguous")).toMatchObject({ status: "pending" });
      unblock();
      await waitFor(() => new Outbox(stateDir).get("known-order")?.delivered === true, 5000);
      expect(new Outbox(stateDir).get("known-order")).toMatchObject({ threadId: known!.threadId, orderId: known!.orderId, delivered: true });
    } finally {
      unblock();
      cold.stop();
      await retry;
      create.mockRestore();
    }
  }, 20_000);

  it("keeps a stable outbound nonce per reply chunk so a resend cannot double-post", async () => {
    const d = await daemonWithBarista();
    const stateDir = tempDir("cafe-discord-nonce-");
    const { readFileSync, writeFileSync } = await import("node:fs");
    writeFileSync(join(stateDir, "config.json"), JSON.stringify({ token: "x", allowChannels: ["c1"], allowUsers: ["u1"], requireMention: false }));
    const env = { CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k", CAFE_CONNECTOR_KEY: d.connectorKey, CAFE_CONNECTOR_STATE: stateDir, CAFE_CONNECTOR_NAME: "discord", CAFE_CONNECTOR_CONFIG: join(stateDir, "config.json") };
    const connector = (p: typeof fake.platform) => createDiscordConnector({ platform: async () => p, env, heartbeatMs: 0 });
    const fake = fakePlatform();
    const main = connector(fake.platform);
    const runP = main.run();
    await fake.ready;
    await fake.push(baseMsg({ eventId: "e-nonce", text: "repeat me", mentionsBot: false })).catch(() => {});
    await waitFor(() => fake.sent.length > 0, 8_000);
    const firstNonces = fake.sent.map((s) => s.nonce);
    expect(firstNonces.every((n) => typeof n === "string" && n.length > 0)).toBe(true);
    main.stop();
    await runP.catch(() => {});

    // Simulate a crash between "posted to Discord" and "marked delivered": recovery must resend, and
    // the repeated nonce is what makes Discord drop the duplicate instead of posting twice.
    const outboxPath = join(stateDir, "outbox.json");
    const outbox = JSON.parse(readFileSync(outboxPath, "utf8")) as { items: Array<{ eventId: string; delivered?: boolean }> };
    const item = outbox.items.find((i) => i.eventId === "e-nonce")!;
    delete item.delivered;
    writeFileSync(outboxPath, JSON.stringify(outbox));

    const fake2 = fakePlatform();
    const main2 = connector(fake2.platform);
    const run2 = main2.run();
    await fake2.ready;
    await waitFor(() => fake2.sent.length > 0, 8_000);
    expect(fake2.sent.map((s) => s.nonce)).toEqual(firstNonces);
    main2.stop();
    await run2.catch(() => {});
  }, 20_000);
});

/** A fake Discord: records what was sent, lets the test push messages, runs nothing else. */
function fakePlatform() {
  const sent: Array<{ channelId: string; text: string }> = [];
  let deliver: (m: PlatformMessage) => Promise<void> = async () => {};
  let markReady: () => void = () => {};
  const ready = new Promise<void>((r) => (markReady = r));
  let closed = false;
  const platform: DiscordPlatform = {
    async connect(onMessage, _onError, onReady) {
      deliver = onMessage;
      onReady?.();
      markReady();
      // Stay connected until close(); connect() resolves on disconnect.
      await new Promise<void>((resolve) => {
        const t = setInterval(() => closed && resolve(), 20);
        t.unref?.();
      });
    },
    async send(channelId, text) {
      sent.push({ channelId, text });
    },
    async download(a) {
      throw new Error(`this fake has no attachment bytes (${a.id})`);
    },
    async close() {
      closed = true;
    },
  };
  return { platform, sent, ready, push: (m: PlatformMessage) => deliver(m) };
}

it("does not publish a sent Outbox row in memory if persistence fails", () => {
  const stateDir = tempDir("cafe-discord-outbox-write-");
  const outbox = new Outbox(stateDir);
  outbox.add({ eventId: "known", channel: "c1", user: "u1", text: "ask", status: "pending" });
  const path = join(stateDir, "outbox.json");
  renameSync(path, `${path}.preserved`);
  mkdirSync(path);
  expect(() => outbox.markSent("known", "thread", "order")).toThrow();
  expect(outbox.get("known")).toMatchObject({ status: "pending" });
  expect(outbox.get("known")?.orderId).toBeUndefined();
  expect(() => outbox.add({ eventId: "new", channel: "c1", user: "u1", text: "ask", status: "pending" })).toThrow();
  expect(outbox.get("new")).toBeUndefined();
});

it.each(["early EOF", "close without creation"])("does not confirm Discord delivery on %s", async (scenario) => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    const event = scenario === "early EOF" ? { type: "order.replied", final: true, text: "incomplete stream" } : { type: "order.closed" };
    res.end(`data: ${JSON.stringify({ threadId: "thread", orderId: "order", event })}\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const ctx = createConnectorContext({ env: { CAFE_DAEMON: `127.0.0.1:${port}`, CAFE_CONNECTOR_STATE: tempDir("cafe-discord-eof-") } });
  const item = ctx.outbox.add({ eventId: "known", channel: "c1", user: "u1", text: "ask", status: "sent", threadId: "thread", orderId: "order" });
  const platform = fakePlatform();
  try {
    await expect(followAndSend(ctx, platform.platform, item)).rejects.toThrow(/incomplete/);
    expect(platform.sent).toEqual([]);
    expect(new Outbox(ctx.stateDir).get(item.eventId)?.delivered).not.toBe(true);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it("retries a message whose attachment preparation stopped it before the Order POST", async () => {
  const d = await daemonWithBarista();
  const stateDir = tempDir("cafe-discord-prep-");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(stateDir, "config.json"), JSON.stringify({ token: "x", allowChannels: ["c1"], allowUsers: ["u1"], allowAttachments: true }));
  const fake = fakePlatform();
  let downloads = 0;
  fake.platform.download = async () => {
    if (++downloads === 1) throw new Error("fixture: download failed");
    return { bytes: Buffer.from("text"), name: "notes.txt", mime: "text/plain" };
  };
  const main = createDiscordConnector({ platform: async () => fake.platform, heartbeatMs: 0, output: () => {},
    env: { CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k", CAFE_CONNECTOR_KEY: d.connectorKey, CAFE_CONNECTOR_STATE: stateDir, CAFE_CONNECTOR_NAME: "discord", CAFE_CONNECTOR_CONFIG: join(stateDir, "config.json") } });
  const run = main.run();
  const attachment = { id: "a1", name: "notes.txt", url: "https://cdn.discordapp.com/notes.txt", size: 4, contentType: "text/plain" };
  try {
    await fake.ready;
    const message = baseMsg({ eventId: "pre-submit", text: "see the file", attachments: [attachment] });
    await fake.push(message);
    expect(downloads).toBe(1);
    expect(new Outbox(stateDir).get("pre-submit")).toBeUndefined();
    expect(d.daemon.store.listThreads(10)).toHaveLength(0);
    await fake.push(message);
    expect(downloads).toBe(2);
    await waitFor(() => fake.sent.some((s) => s.text === "answered: see the file"), 8000);
    const created = new Outbox(stateDir).get("pre-submit");
    expect(created).toMatchObject({ status: "sent", delivered: true });
    expect(created?.orderId).toBeTruthy();
    expect(d.daemon.store.listThreads(10)).toHaveLength(1);
  } finally {
    main.stop();
    await run;
  }
}, 20_000);

it("recovers later Orders while an earlier Order is still open", async () => {
  const server = createServer((req, res) => {
    const thread = /^\/api\/threads\/([^/]+)\/stream/.exec(req.url ?? "")?.[1];
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (thread === "first") return; // stays open: recovery must not wait for it
    res.end([
      { type: "order.created" }, { type: "order.replied", final: true, text: "second answer" }, { type: "order.closed" },
    ].map((event) => `data: ${JSON.stringify({ threadId: thread, orderId: "order", event })}\n\n`).join(""));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const ctx = createConnectorContext({ env: { CAFE_DAEMON: `127.0.0.1:${port}`, CAFE_CONNECTOR_STATE: tempDir("cafe-discord-open-") } });
  ctx.outbox.add({ eventId: "e1", channel: "c1", user: "u1", text: "first", status: "sent", threadId: "first", orderId: "order" });
  ctx.outbox.add({ eventId: "e2", channel: "c1", user: "u1", text: "second", status: "sent", threadId: "second", orderId: "order" });
  const platform = fakePlatform();
  const lifetime = new AbortController();
  const replay = recover(ctx, platform.platform, lifetime.signal);
  try {
    await waitFor(() => platform.sent.some((s) => s.text === "second answer"), 5000);
    expect(ctx.outbox.get("e1")?.delivered).not.toBe(true);
  } finally {
    lifetime.abort();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await replay;
  }
});

async function daemonWithBarista() {
  const d = await startDaemon("discord");
  cleanups.push(() => d.stop());
  const connectorKey = randomBytes(32).toString("hex");
  d.daemon.store.putCallerPrincipal({
    kind: "connector",
    credentialDigest: createHash("sha256").update(connectorKey).digest("hex"),
    principalId: "connector:test-discord",
  });
  const b = await barista(d.addr, identity("replier", { description: "answers questions" }), async (h) => {
    await h.ack();
    await h.reply(`answered: ${h.order.body}`);
  });
  cleanups.push(() => b.client.close());
  return Object.assign(d, { connectorKey });
}

it("adopts a committed Order whose POST response was lost instead of resubmitting (K1b D)", async () => {
  const d = await startDaemon("discord-adopt", { requestLookupFixture: true });
  cleanups.push(() => d.stop());
  const connectorKey = randomBytes(32).toString("hex");
  const credentialDigest = createHash("sha256").update(connectorKey).digest("hex");
  const principalId = d.daemon.store.putCallerPrincipal({ kind: "connector", credentialDigest, principalId: "connector:adopt" });
  const b = await barista(d.addr, identity("adopt-replier", { description: "answers questions" }), async (h) => {
    await h.ack();
    await h.reply(`answered: ${h.order.body}`);
  });
  cleanups.push(() => b.client.close());
  // The Order exists (created by the first, response-lost POST) but its Discord row has no IDs.
  const created = await d.daemon.createOrder({ body: "adopt me", kind: "order", idempotencyKey: "discord-msg-1" },
    undefined, undefined, { kind: "connector", credential: connectorKey });
  d.daemon.store.putRequestRecord({
    principalKind: "connector", principalId, requestKey: "discord-msg-1", fingerprint: "unused-here",
    state: "committed", threadId: created.threadId, orderId: created.orderId, createdAt: Date.now(),
  });
  const stateDir = tempDir("cafe-discord-adopt-");
  const ctx = createConnectorContext({ env: { CAFE_DAEMON: d.addr, CAFE_CONNECTOR_KEY: connectorKey, CAFE_CONNECTOR_STATE: stateDir } });
  const item = ctx.outbox.add({ eventId: "discord-msg-1", channel: "c1", user: "u1", text: "adopt me", status: "pending" });
  const platform = fakePlatform();
  try {
    await recover(ctx, platform.platform);
    expect(ctx.outbox.get(item.eventId)).toMatchObject({ orderId: created.orderId, threadId: created.threadId });
    await waitFor(() => platform.sent.some((line) => line.text.includes("answered: adopt me")), 8000);
  } finally {
    await platform.platform.close();
  }
});

describe("discord connector end to end (fake platform)", () => {
  it("turns a mention into an Order and posts the final answer back to the channel", async () => {
    const d = await daemonWithBarista();
    const stateDir = tempDir("cafe-discord-state-");
    const fake = fakePlatform();
    const { platform, sent, push, ready: fakeReady } = fake;
    const config = { token: "x", allowChannels: ["c1"], allowUsers: ["u1"] };
    const main = createDiscordConnector({
      platform: async () => platform,
      env: { CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k", CAFE_CONNECTOR_KEY: d.connectorKey, CAFE_CONNECTOR_STATE: stateDir, CAFE_CONNECTOR_NAME: "discord", CAFE_CONNECTOR_CONFIG: join(stateDir, "config.json") },
      heartbeatMs: 0,
    });
    // Provide the config file the SDK reads (token + allowlists).
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(stateDir, "config.json"), JSON.stringify(config));

    const runP = main.run();
    // connect() must be up before a message can be delivered.
    await fakeReady;
    await push(baseMsg({ eventId: "e1", text: "hello there" })).catch(() => {});
    await waitFor(() => sent.some((s) => s.text === "answered: hello there"), 8_000);
    main.stop();
    await runP.catch(() => {});
  }, 20_000);

  it("ignores a non-allowlisted channel", async () => {
    const d = await daemonWithBarista();
    const { writeFileSync } = await import("node:fs");
    const stateDir = tempDir("cafe-discord-skip-");
    const { platform, sent, push, ready: fakeReady } = fakePlatform();
    writeFileSync(join(stateDir, "config.json"), JSON.stringify({ token: "x", allowChannels: ["other"] }));
    const main = createDiscordConnector({
      platform: async () => platform,
      env: { CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k", CAFE_CONNECTOR_KEY: d.connectorKey, CAFE_CONNECTOR_STATE: stateDir, CAFE_CONNECTOR_NAME: "discord", CAFE_CONNECTOR_CONFIG: join(stateDir, "config.json") },
      heartbeatMs: 0,
    });
    const runP = main.run();
    await fakeReady;
    await push(baseMsg({ eventId: "e2", channelId: "c1" })).catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    expect(sent).toEqual([]);
    main.stop();
    await runP.catch(() => {});
  }, 20_000);
});
// A Discord channel used to map to one cafe Thread forever: a message the next day became a follow-up of
// yesterday's question, and the Web card still showed yesterday's title. Now a channel that has been quiet
// for `newThreadAfterHours` (default 6) starts a new Thread, and `/new` starts one by hand.
describe("discord conversations: when a message starts a new Thread", () => {
  async function start(config: Record<string, unknown>) {
    const d = await daemonWithBarista();
    const stateDir = tempDir("cafe-discord-new-");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(stateDir, "config.json"), JSON.stringify({ token: "x", allowChannels: ["c1"], ...config }));
    const fake = fakePlatform();
    const main = createDiscordConnector({
      platform: async () => fake.platform,
      env: { CAFE_DAEMON: d.addr, CAFE_TOKEN: "t0k", CAFE_CONNECTOR_KEY: d.connectorKey, CAFE_CONNECTOR_STATE: stateDir, CAFE_CONNECTOR_NAME: "discord", CAFE_CONNECTOR_CONFIG: join(stateDir, "config.json") },
      heartbeatMs: 0,
    });
    const runP = main.run();
    cleanups.push(async () => {
      main.stop();
      await runP.catch(() => {});
    });
    await fake.ready;
    const threads = async () =>
      ((await (await fetch(`http://${d.addr}/api/threads?limit=50`)).json()) as Array<{ summary: string; turns: number }>).sort((a, b) => a.summary.localeCompare(b.summary));
    const ask = async (eventId: string, text: string) => {
      await fake.push(baseMsg({ eventId, text }));
    };
    return { ...fake, threads, ask };
  }

  it("a message soon after is a follow-up; one after the channel was quiet starts a new Thread", async () => {
    const { ask, sent, threads } = await start({ newThreadAfterHours: 0.0003 }); // ~1 s
    await ask("e1", "first topic");
    await waitFor(() => sent.some((s) => s.text === "answered: first topic"), 8_000);
    await ask("e2", "more on it");
    await waitFor(() => sent.some((s) => s.text === "answered: more on it"), 8_000);
    expect(await threads()).toMatchObject([{ summary: "first topic", turns: 2 }]);

    await new Promise((r) => setTimeout(r, 1_300));
    await ask("e3", "a new topic");
    await waitFor(() => sent.some((s) => s.text === "answered: a new topic"), 8_000);
    expect(await threads()).toMatchObject([{ summary: "a new topic", turns: 1 }, { summary: "first topic", turns: 2 }]);
  }, 20_000);

  it("/new on its own confirms and the next message starts a new Thread; /new <question> asks it in a new Thread", async () => {
    const { ask, sent, threads } = await start({});
    await ask("e1", "first topic");
    await waitFor(() => sent.some((s) => s.text === "answered: first topic"), 8_000);

    await ask("e2", "<@42> /new");
    await waitFor(() => sent.some((s) => /new conversation/i.test(s.text)), 8_000);
    expect(await threads()).toHaveLength(1); // /new alone is not a question

    await ask("e3", "second topic");
    await waitFor(() => sent.some((s) => s.text === "answered: second topic"), 8_000);
    await ask("e4", "/new third topic");
    await waitFor(() => sent.some((s) => s.text === "answered: third topic"), 8_000);
    expect(await threads()).toMatchObject([
      { summary: "first topic", turns: 1 },
      { summary: "second topic", turns: 1 },
      { summary: "third topic", turns: 1 },
    ]);
  }, 20_000);
});
