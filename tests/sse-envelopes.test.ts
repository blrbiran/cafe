import { describe, expect, it } from "vitest";
import { CafeSseDecoder, sseEnvelopes } from "../packages/protocol/src/sse.ts";

describe("sseEnvelopes", () => {
  it("skips named control frames and yields data-only envelopes", () => {
    const decoder = new CafeSseDecoder();
    const frames = [...decoder.push(new TextEncoder().encode(
      'event: gap\ndata: {"reason":"slow_consumer"}\n\n' +
      'id: e1\ndata: {"eventId":"e1"}\n\n' +
      ': comment\n\n' +
      'data: {"eventId":"e2"}\n\n',
    ))];
    expect([...sseEnvelopes<{ eventId: string }>(frames)]).toEqual([{ eventId: "e1" }, { eventId: "e2" }]);
  });
});
