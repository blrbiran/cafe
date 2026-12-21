import { readFileSync } from "node:fs";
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

/** The file could not be read locally; transport and daemon failures are separate. */
export class AttachmentReadError extends Error {}

/** The server rejected the upload or returned no attachment metadata. */
type UploadErrorBody = { error?: string; message?: string } | null | undefined;
export class AttachmentUploadError extends Error {
  readonly status: number;
  readonly body: UploadErrorBody;
  constructor(file: string, status: number, body: UploadErrorBody) {
    super(`upload ${file} failed: ${body?.error ?? status}: ${body?.message ?? ""}`.trim());
    this.status = status;
    this.body = body;
  }
}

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
  let bytes: Buffer<ArrayBuffer>;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    const cause = error as NodeJS.ErrnoException;
    const missing = cause.code === "ENOENT" || cause.code === "ENOTDIR";
    throw new AttachmentReadError(missing ? opts.missing?.(file) ?? `cannot read ${file}` : cause.message, { cause });
  }
  const name = basename(path);
  const mime = MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
  const headers: Record<string, string> = { "content-type": "application/octet-stream" };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const res = await request(`/api/artifacts?name=${encodeURIComponent(name)}&mime=${encodeURIComponent(mime)}`, {
    method: "POST",
    body: bytes,
    headers,
  });
  const body = await res.json().catch(() => undefined) as { attachment?: Attachment; error?: string; message?: string } | null | undefined;
  if (!res.ok || !body?.attachment) throw new AttachmentUploadError(file, res.status, body);
  return body.attachment;
}
