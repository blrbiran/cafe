import { Agent, request } from "node:http";
import { createConnection, Socket } from "node:net";
import { z } from "zod";
import type { PanelConnection, PanelReply, PanelSession } from "./orca-handoff.ts";

const config = z.object({ schema: z.literal("orca-control-config-v1"), epoch: z.string().min(1),
  repositories: z.array(z.object({ repoId: z.string().min(1), displayName: z.string().min(1) })),
});

async function session<T>(socketPath: string, run: (panel: PanelSession) => Promise<T>): Promise<T> {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let connected = false;
  agent.createConnection = () => {
    if (!connected) {
      connected = true;
      return createConnection({ path: socketPath });
    }
    // A socket path can be reused by another panel. After the epoch check the session may use only the first connection.
    const refused = new Socket();
    queueMicrotask(() => refused.destroy(new Error("Orca panel session disconnected")));
    return refused;
  };
  function send(method: "GET" | "POST", path: string, bytes?: string) {
    return new Promise<PanelReply>((resolve, reject) => {
      const req = request({ agent, socketPath, method, path, signal: AbortSignal.timeout(8_000), headers: {
        "x-orca-client": "cli", ...(bytes === undefined ? {} : { "content-type": "application/json", "content-length": Buffer.byteLength(bytes) }),
      } }, (res) => {
        let size = 0;
        const chunks: Buffer[] = [];
        res.on("error", reject);
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) res.destroy(new Error("Orca handoff response exceeded its size limit"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          try { resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); }
          catch (error) { reject(error); }
        });
      });
      req.on("error", reject);
      req.end(bytes);
    });
  }
  try { return await run({ get: (route) => send("GET", route), post: (route, bytes) => send("POST", route, bytes) }); }
  finally { agent.destroy(); }
}

async function readConfig(panel: PanelSession) {
  const result = await panel.get("/api/control/config");
  if (result.status !== 200) throw new Error(`Orca panel config returned HTTP ${result.status}`);
  return config.parse(result.body);
}

/** The isolated driver reads the epoch only from the socket it started. */
export function readOrcaConfig(socketPath: string) {
  return session(socketPath, readConfig);
}

export const withOrcaPanel: PanelConnection = (target, run) => session(target.socketPath, async (panel) => {
  if ((await readConfig(panel)).epoch !== target.epoch) throw new Error("Orca panel instance changed");
  return run(panel);
});
