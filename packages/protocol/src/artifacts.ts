import { existsSync, readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import type { Attachment } from "./index.ts";

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
};

/** Sends one request to the Daemon (plain loopback `fetch`, or the CLI's pinned-TLS request). */
export type ArtifactRequest = (path: string, init: RequestInit) => Promise<Response>;

/**
 * Upload one local file to the Daemon's staging area; the returned metadata goes on an Order or a
 * reply (v4-1). #319 v10 C8: the CLI, `cafe mcp` and the pi/omp extension each had a copy, and only
 * the CLI named the file's type. `missing` words the error for a path that does not exist.
 */
export async function uploadAttachment(
  request: ArtifactRequest,
  file: string,
  opts: { token?: string; missing?: (file: string) => string } = {},
): Promise<Attachment> {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error(opts.missing?.(file) ?? `cannot read ${file}`);
  const name = basename(path);
  const mime = MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
  const headers: Record<string, string> = { "content-type": "application/octet-stream" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await request(`/api/artifacts?name=${encodeURIComponent(name)}&mime=${encodeURIComponent(mime)}`, {
    method: "POST",
    body: readFileSync(path),
    headers,
  });
  const body = (await res.json().catch(() => ({}))) as { attachment?: Attachment; error?: string; message?: string };
  if (!res.ok || !body.attachment) throw new Error(`upload ${file} failed: ${body.error ?? res.status}: ${body.message ?? ""}`.trim());
  return body.attachment;
}
