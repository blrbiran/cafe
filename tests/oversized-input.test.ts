import { expect, it } from "vitest";
import { WebSocket } from "ws";
import { MAX_CLIENT_FRAME_BYTES, MAX_CLIENT_REQUEST_BYTES } from "@cafe/protocol";
import { validationFailure } from "@cafe/protocol/validation";
import { loadConfig } from "../packages/daemon/src/config.ts";
import { customer, startDaemon, useCleanup } from "./helpers.ts";
import { z } from "zod";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const cleanup = useCleanup();

it("stops at the limit of a list instead of checking every item (GHSA-mrhx-c7xc-m3w5)", () => {
  const parsed = z.object({ hosts: z.array(z.string()).max(64) }).safeParse({ hosts: new Array(500_000).fill(1) });
  expect(parsed.error!.issues).toHaveLength(1);
});

it("closes a connection that sends more than the limit, and goes on serving", async () => {
  const d = await startDaemon("big", { mode: "root" });
  cleanup.push(d.stop);
  const ws = new WebSocket(`ws://${d.addr}/ws`);
  ws.on("error", () => {});
  await new Promise((r) => ws.once("open", r));
  const closed = new Promise<number>((r) => ws.once("close", r));
  ws.send("x".repeat(MAX_CLIENT_FRAME_BYTES + 1));
  expect(await closed).toBe(1009);
  expect((await fetch(`http://${d.addr}/api/threads`)).status).toBe(200);
});

it("refuses a request that would not fit a Host link, and keeps the connection", async () => {
  const d = await startDaemon("big2", { mode: "root" });
  cleanup.push(d.stop);
  const c = await customer(d.addr);
  cleanup.push(() => c.close());
  await expect(c.ask({ body: "x".repeat(MAX_CLIENT_REQUEST_BYTES) })).rejects.toMatchObject({ code: "too_large", message: expect.stringContaining("attach") });
  expect(await (await fetch(`http://${d.addr}/api/threads`)).json()).toEqual([]);
  await c.ask({ body: "short" }).catch((e) => expect(e.code).not.toBe("closed"));
});

it("fills the defaults of a config section that is absent or empty", () => {
  const home = mkdtempSync(join(tmpdir(), "cafe-defaults-"));
  writeFileSync(join(home, "config.yml"), "security: {}\nrouter: {}\n");
  expect(loadConfig(home)).toMatchObject({
    router: { fallback: "rules", learn: true, timeoutMs: 10_000, concurrency: 2 },
    attachments: { maxMb: 25, threadMaxMb: 100, maxCount: 10 },
    security: { mode: "tls", tls: { port: 4778, pins: {}, sans: [] } },
  });
});

it("says what is wrong with a field in words", () => {
  const text = (schema: z.ZodType, value: unknown) => validationFailure(schema.safeParse(value).error!.issues, schema).message;
  expect(text(z.object({ n: z.number().int().min(1) }), { n: 0 })).toBe("n: Must be at least 1");
  expect(text(z.object({ n: z.number().int() }), { n: 1.5 })).toBe("n: Expected an integer");
  expect(text(z.object({ s: z.string().max(3) }), { s: "abcd" })).toBe("s: Must have at most 3 characters");
  expect(text(z.object({ s: z.string() }), {})).toBe("s: Required");
  expect(text(z.object({ s: z.string().min(1) }), { s: [] })).toBe("s: Expected string, received array");
  expect(text(z.object({ s: z.string() }), { s: 1 })).toBe("s: Expected string, received number");
  expect(text(z.object({ l: z.array(z.strictObject({ name: z.string() })) }), { l: [{ name: "a", nam: 1 }] })).toBe("l.0.nam: unknown field (did you mean name?)");
});
