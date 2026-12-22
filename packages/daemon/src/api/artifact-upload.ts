import { createHash } from "node:crypto";
import type { Readable, Writable } from "node:stream";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { RpcError } from "@cafe/protocol/peer";

/** Stream one upload with backpressure and hashing; stop at maxBytes without buffering the rest. */
export async function receiveUpload(source: Readable, destination: Writable, maxBytes: number): Promise<{ size: number; sha256: string }> {
  const hash = createHash("sha256");
  let size = 0;
  const meter = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > maxBytes) {
        done(new RpcError("attachment_too_large", `file exceeds ${Math.floor(maxBytes / 1024 / 1024)}MB`));
        return;
      }
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(source, meter, destination);
  return { size, sha256: hash.digest("hex") };
}
