import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { MAX_HTTP_JSON_BYTES } from "@cafe/protocol";
import { CliError } from "./errors.ts";

export function preflightAskBody(body: string): void {
  // A JSON escape costs at most six bytes per UTF-16 unit. Skip re-encoding short inputs.
  if (body.length * 6 + '{"body":""}'.length > MAX_HTTP_JSON_BYTES) checkAskJsonSize(JSON.stringify({ body }));
}

export function checkAskJsonSize(payload: string): void {
  if (Buffer.byteLength(payload) > MAX_HTTP_JSON_BYTES) {
    throw new CliError("body_too_large", "--body-file or argument exceeds the 1 MiB JSON request budget; use --attach for large content");
  }
}

async function readBounded(chunks: AsyncIterable<Buffer>): Promise<Buffer> {
  const buffers: Buffer[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.length;
    if (size > MAX_HTTP_JSON_BYTES) {
      throw new CliError("body_too_large", "--body-file exceeds the 1 MiB JSON request budget; use --attach for large content");
    }
    buffers.push(chunk);
  }
  return Buffer.concat(buffers, size);
}

export async function readAskBodyFile(source: string): Promise<string> {
  const label = source === "-" ? "--body-file - (stdin)" : `--body-file ${JSON.stringify(source)}`;
  let bytes: Buffer;
  try {
    if (source === "-") bytes = await readBounded(process.stdin);
    else {
      // Check the opened descriptor, not the path. Opening a substituted FIFO must not block.
      const file = await open(source, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      try {
        if (!(await file.stat()).isFile()) throw new Error("expected a regular file");
        // Inclusive end: even if the file grows after open we read at most the cap plus one.
        bytes = await readBounded(file.createReadStream({ end: MAX_HTTP_JSON_BYTES, autoClose: false }));
      } finally {
        await file.close();
      }
    }
  } catch (error) {
    if (error instanceof CliError) throw error;
    throw new CliError("body_read_failed", `cannot read ${label}: ${(error as Error).message}`);
  }
  if (!bytes.length) throw new CliError("empty_body", `${label} is empty; provide an Order body`);
  let body: string;
  try {
    // ignoreBOM means do not treat a BOM specially: keep it as the first code point.
    body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new CliError("invalid_body_encoding", `${label} must be valid UTF-8 text`);
  }
  return body;
}
