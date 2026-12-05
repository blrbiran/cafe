interface CafeSseFrame {
  event?: string;
  id?: string;
  data?: string;
}

/** Cafe's LF-delimited wire frames. The consumer owns JSON and connection lifecycle. */
export class CafeSseDecoder {
  private readonly decoder = new TextDecoder();
  private buf = "";

  /** Drain the current chunk before pushing the next. EOF leaves incomplete frames unconsumed. */
  *push(chunk: Uint8Array): IterableIterator<CafeSseFrame> {
    this.buf += this.decoder.decode(chunk, { stream: true });
    let start = 0;
    try {
      for (let end = this.buf.indexOf("\n\n", start); end >= 0; end = this.buf.indexOf("\n\n", start)) {
        const lines = this.buf.slice(start, end).split("\n");
        start = end + 2;
        const frame: CafeSseFrame = {};
        for (const line of lines) {
          if (frame.data === undefined && line.startsWith("data: ")) frame.data = line.slice(6);
          else if (frame.id === undefined && line.startsWith("id: ")) frame.id = line.slice(4);
          else if (frame.event === undefined && line.startsWith("event: ")) frame.event = line.slice(7);
        }
        yield frame;
      }
    } finally {
      if (start) this.buf = this.buf.slice(start);
    }
  }
}
