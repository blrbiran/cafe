import { Writable } from "node:stream";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { receiveUpload } from "../packages/daemon/src/api/artifact-upload.ts";

describe("attachment upload backpressure", () => {
  it("keeps queued bytes bounded with a slow destination", async () => {
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    const source = Readable.from(Array.from({ length: 64 }, () => chunk));
    let peakQueued = 0;
    let written = 0;
    const sink = new Writable({
      highWaterMark: 64 * 1024,
      write(bytes, _encoding, done) {
        peakQueued = Math.max(peakQueued, this.writableLength);
        written += bytes.length;
        setTimeout(done, 1);
      },
    });
    const result = await receiveUpload(source, sink, 8 * 1024 * 1024);
    expect(written).toBe(4 * 1024 * 1024);
    expect(result.size).toBe(4 * 1024 * 1024);
    expect(peakQueued).toBeLessThanOrEqual(256 * 1024);
  });

  it("stops at the byte limit and surfaces its structured RpcError", async () => {
    const source = Readable.from([Buffer.alloc(700), Buffer.alloc(700)]);
    const sink = new Writable({ write(_bytes, _encoding, done) { done(); } });
    await expect(receiveUpload(source, sink, 1024)).rejects.toMatchObject({ code: "attachment_too_large" });
  });
});
