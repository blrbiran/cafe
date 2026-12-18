// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { authHeaders, bootToken, takeTokenFromUrl, tokenStore } from "../packages/web/src/auth.ts";

// #97: the daemon accepts only `Authorization: Bearer` from a non-loopback caller, so the Web UI
// must never put the token in a URL. A link may still carry it once (`#token=` or the old
// `?token=`); the page keeps it in this browser and removes it from the address bar.

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() {
      return m.size;
    },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => void m.delete(k),
    setItem: (k, v) => void m.set(k, String(v)),
  };
}

describe("takeTokenFromUrl (#97)", () => {
  it("reads #token= and leaves the Feed route", () => {
    expect(takeTokenFromUrl("http://10.0.0.5:4777/#token=abc")).toEqual({ token: "abc", url: "/#/" });
  });
  it("reads the old ?token= and keeps the route hash", () => {
    expect(takeTokenFromUrl("http://10.0.0.5:4777/?token=abc#/agents")).toEqual({ token: "abc", url: "/#/agents" });
  });
  it("reads a token inside a hash route's query and keeps the other parameters", () => {
    expect(takeTokenFromUrl("http://h:4777/#/?filter=active&token=abc")).toEqual({ token: "abc", url: "/#/?filter=active" });
  });
  it("keeps other query parameters", () => {
    expect(takeTokenFromUrl("http://h:4777/?lang=zh&token=abc#/live")).toEqual({ token: "abc", url: "/?lang=zh#/live" });
  });
  it("returns no token and no rewrite when the URL has none", () => {
    expect(takeTokenFromUrl("http://h:4777/#/threads/t1")).toEqual({ url: undefined });
  });
  it("takes a one-use pair code from the fragment only, alone or with the token (spec 2026-12-19 one person)", () => {
    expect(takeTokenFromUrl("http://127.0.0.1:4777/#pair=ABC")).toEqual({ pair: "ABC", url: "/#/" });
    expect(takeTokenFromUrl("https://h:4778/#token=t0k&pair=ABC")).toEqual({ token: "t0k", pair: "ABC", url: "/#/" });
    expect(takeTokenFromUrl("http://h:4777/#/mine?pair=ABC")).toEqual({ pair: "ABC", url: "/#/mine" });
    expect(takeTokenFromUrl("http://h:4777/?pair=ABC#/")).toEqual({ url: undefined });
  });
});

describe("token storage (#97)", () => {
  it("a link's token is saved and the address bar is cleaned", () => {
    const s = memoryStorage();
    const boot = bootToken("http://h:4777/#token=abc", s);
    expect(boot).toEqual({ token: "abc", cleanUrl: "/#/" });
    expect(tokenStore(s).get()).toBe("abc");
  });
  it("without a link the saved token is used", () => {
    const s = memoryStorage();
    tokenStore(s).set("saved");
    expect(bootToken("http://h:4777/#/agents", s)).toEqual({ token: "saved", cleanUrl: undefined });
  });
  it("forget removes it", () => {
    const s = memoryStorage();
    const store = tokenStore(s);
    store.set("x");
    store.clear();
    expect(store.get()).toBeUndefined();
  });
  it("works when storage is unavailable (private window, blocked site data)", () => {
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } } as unknown as Storage;
    expect(bootToken("http://h:4777/#token=abc", broken)).toEqual({ token: "abc", cleanUrl: "/#/" });
    expect(tokenStore(undefined).get()).toBeUndefined();
  });
});

describe("requests carry the token in a header only (#97)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("authHeaders", () => {
    expect(authHeaders("abc")).toEqual({ authorization: "Bearer abc" });
    expect(authHeaders(undefined)).toEqual({});
  });

  it("no Web request, download link or WebSocket puts the token in a URL", async () => {
    // The page is opened from a link that carries the token; the Web modules load after that, as
    // they do in the browser.
    history.replaceState(null, "", "/#/?filter=active&token=abc");
    // A download hands the browser a blob link; it must not navigate this test page away.
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    const requests: { url: string; authorization: string | null }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: new URL(String(input), location.href).href, authorization: new Headers(init?.headers).get("authorization") });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }));
    // Uploads go through XMLHttpRequest for progress events.
    vi.stubGlobal("XMLHttpRequest", class {
      status = 200;
      statusText = "OK";
      responseText = JSON.stringify({ attachment: { id: "a1", name: "f.txt", size: 1, mime: "text/plain" } });
      upload: { onprogress?: unknown } = {};
      onload?: () => void;
      onerror?: () => void;
      #url = "";
      #authorization: string | null = null;
      open(_method: string, url: string) {
        this.#url = url;
      }
      setRequestHeader(name: string, value: string) {
        if (name.toLowerCase() === "authorization") this.#authorization = value;
      }
      send() {
        requests.push({ url: new URL(this.#url, location.href).href, authorization: this.#authorization });
        queueMicrotask(() => this.onload?.());
      }
    });
    class FakeSocket extends EventTarget {
      readyState = 0;
      sent: string[] = [];
      constructor(readonly url: string) {
        super();
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close() {}
    }
    const sockets: FakeSocket[] = [];
    vi.stubGlobal("WebSocket", FakeSocket);

    const { api, token, wsUrl } = await import("../packages/web/src/api.ts");
    const { start } = await import("../packages/web/src/store.ts");
    expect(token).toBe("abc");
    // The link's token left the address bar, and the route's other parameters stayed.
    expect(location.href).toBe(`${location.origin}/#/?filter=active`);

    // Every daemon call the Web UI can make.
    const file = new File(["x"], "f.txt", { type: "text/plain" });
    const args: Partial<Record<keyof typeof api, unknown[]>> = {
      threads: [{ createdAt: 1, threadId: "t" }, 10, "default", "A1"],
      createOrder: [{ body: "hi", to: "dev@solo" }],
      uploadAttachment: [file],
      setChannelHidden: ["x", true],
      startBarista: [{ dir: "/w" }],
    };
    for (const [name, call] of Object.entries(api) as [keyof typeof api, (...a: unknown[]) => unknown][]) {
      const before = requests.length;
      const result = await Promise.resolve(call(...(args[name] ?? ["x", "y", "z"]))).catch((err: Error) => err);
      if (name === "attachmentUrl") {
        // A plain link cannot carry a header; it must not carry the token either.
        expect(String(result)).not.toMatch(/token/);
        continue;
      }
      expect(requests.length, `${name} made a request: ${String(result)}`).toBeGreaterThan(before);
    }
    expect(requests.length).toBeGreaterThan(20);
    for (const r of requests) {
      expect(new URL(r.url).searchParams.has("token"), r.url).toBe(false);
      expect(r.url, r.url).not.toContain("abc");
      expect(r.authorization, r.url).toBe("Bearer abc");
    }

    // The live connection: the token travels in the initialize frame, not in the socket URL.
    expect(wsUrl()).not.toContain("abc");
    start();
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.url).not.toContain("abc");
    expect(new URL(sockets[0]!.url).searchParams.has("token")).toBe(false);
    // Once open, the page initializes with the token in the message body.
    sockets[0]!.dispatchEvent(new Event("open"));
    expect(sockets[0]!.sent.map((frame) => JSON.parse(frame))).toMatchObject([{ method: "initialize", params: { token: "abc" } }]);
  });
});
