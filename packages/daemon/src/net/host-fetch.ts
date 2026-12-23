import { request } from "node:https";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";

export interface HostRequestInit { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }

/**
 * `fetch` for another Daemon's API; only `Daemon.hostRequest` and `requestAt` call it. An `https://`
 * target is verified against *this network's* CA explicitly (and its SAN, by Node's default identity
 * check), not the process-wide trust store, which holds one extra CA at a time and would make a request
 * depend on whichever Daemon set it last. The body streams, so a file is never held in memory.
 */
export function hostFetch(url: string, init: HostRequestInit, ca: string | undefined): Promise<Response> {
  if (!url.startsWith("https://") || !ca) return fetch(url, init);
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      // No `accept-encoding`: the answer is never compressed, so the body needs no decoding here.
      { host: u.hostname.replace(/^\[|\]$/g, ""), port: Number(u.port), path: u.pathname + u.search, method: init.method ?? "GET", headers: init.headers, ca, signal: init.signal, servername: /^[\d.]+$|:/.test(u.hostname) ? undefined : u.hostname },
      (res) => {
        const status = res.statusCode ?? 502;
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) res.resume();
        resolve(new Response(empty ? null : Readable.toWeb(res) as ReadableStream as unknown as BodyInit, { status }));
      },
    );
    req.on("error", (err) => reject(init.signal?.aborted ? init.signal.reason : err));
    req.end(init.body);
  });
}
