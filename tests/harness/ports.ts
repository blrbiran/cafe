import { createServer } from "node:net";

/** Below every OS's own range (macOS 49152+, Linux 32768+). */
const FIRST = 20_000;
const LAST = 31_999;
let next = FIRST + Math.floor(Math.random() * (LAST - FIRST + 1));

const canListen = (port: number, host?: string) => new Promise<boolean>((resolve) => {
  const server = createServer();
  server.once("error", () => resolve(false));
  server.listen(port, host, () => server.close(() => resolve(true)));
});

/**
 * A port nothing listens on, for a server that starts later or a peer that must be unreachable.
 *
 * `listen(0)` and close is not that: the port goes back to the OS, which hands it to the next
 * outgoing connection or `port: 0` server of the tests running beside this one. The OS never hands
 * these out by itself, and one process never returns the same one twice.
 */
export async function freePort(): Promise<number> {
  for (let tries = 0; tries < 200; tries++) {
    const port = next;
    next = port === LAST ? FIRST : port + 1;
    if (await canListen(port) && await canListen(port, "127.0.0.1")) return port;
  }
  throw new Error("could not find a free port");
}
