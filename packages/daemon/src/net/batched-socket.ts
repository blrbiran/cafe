import type { FrameSocket } from "@cafe/protocol/peer";
import type { WebSocket } from "ws";

/** The part of a `net.Socket` / `tls.TLSSocket` this module uses. */
interface Corkable {
  cork(): void;
  uncork(): void;
}

/**
 * #319 v10 A3: frames a daemon sends to one socket within one synchronous run (a gate release after a
 * group commit, a fan-out loop) leave in one write instead of one `writev` per frame. The first send
 * corks the underlying socket and a `process.nextTick` uncorks it; `ws` corks per frame itself, and
 * Node counts nested corks, so the frames are flushed together when ours is released. Order and bytes
 * are unchanged. A socket without an underlying stream (not connected yet) is sent to as before.
 */
export function batchedFrames(ws: WebSocket): FrameSocket {
  let corked: Corkable | undefined;
  const release = (): void => {
    const raw = corked;
    corked = undefined;
    raw?.uncork();
  };
  return {
    send(data: string): void {
      if (!corked) {
        const raw = (ws as unknown as { _socket?: Corkable | null })._socket;
        if (raw && typeof raw.cork === "function") {
          raw.cork();
          corked = raw;
          process.nextTick(release);
        }
      }
      ws.send(data);
    },
    close: () => ws.close(),
  };
}
