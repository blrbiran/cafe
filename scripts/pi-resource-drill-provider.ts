import assert from "node:assert/strict";
import { lstatSync, realpathSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";

export const fixtureKey = "loopback-fixture-only";

type Message = { role: string; content: unknown; tool_call_id?: string };
type Parameters = { properties?: Record<string, { type?: string }> };
type Request = { model: string; stream: boolean; messages: Message[]; tools: Array<{ function: { name: string; parameters?: Parameters } }> };
export type Turn = {
  model: string;
  context: string;
  question: string;
  skill: string;
  skillBody: string;
  output: string;
  outputName: string;
  text: string;
};

function complete(response: ServerResponse, model: string, delta: object, finish: "tool_calls" | "stop") {
  response.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (data: object, finish_reason: string | null) => `data: ${JSON.stringify({
    id: "chatcmpl-cafe-fixture", object: "chat.completion.chunk", model, created: 1,
    choices: [{ index: 0, delta: data, finish_reason }],
  })}\n\n`;
  response.end(chunk({ role: "assistant", ...delta }, null) + chunk({}, finish) + "data: [DONE]\n\n");
}

function useTool(response: ServerResponse, model: string, name: "read" | "write", args: object) {
  complete(response, model, { tool_calls: [{ index: 0, type: "function", id: `fixture_${name}`, function: {
    name, arguments: JSON.stringify(args),
  } }] }, "tool_calls");
}

export async function startProvider() {
  let turn: Turn | undefined;
  let requests = 0;
  let failure: Error | undefined;
  const handlers = new Set<Promise<void>>();
  async function handle(request: IncomingMessage, response: ServerResponse) {
    try {
      assert.ok(turn, "unexpected model request outside a fixture Order");
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      assert.ok(request.headers.authorization === `Bearer ${fixtureKey}`, "incorrect fixture credential");
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        assert.ok(size <= 1024 * 1024, "fixture provider request too large");
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Request;
      assert.equal(body.model, turn.model, "Pi selected a different model");
      assert.equal(body.stream, true);
      const prompt = body.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
      assert.ok(prompt.includes(turn.context), "current AGENTS.md did not reach the model");
      const advertised = [...prompt.matchAll(/<skill>([\s\S]*?)<\/skill>/g)].filter((match) => match[1]?.includes("<name>cafe-resource-test</name>"));
      assert.equal(advertised.length, 1, "expected one fixture skill in the actual model request");
      const skill = advertised[0]?.[1]?.match(/<location>([^<]+)<\/location>/)?.[1];
      assert.ok(skill, "fixture skill location missing");
      assert.equal(realpathSync(skill), realpathSync(turn.skill), "Pi advertised a skill from a different source");
      assert.ok(body.messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes(turn!.question)), "unexpected Order in model request");
      const tools = new Map(body.tools.map(({ function: tool }) => [tool.name, tool.parameters]));
      for (const [name, fields] of Object.entries({ read: ["path"], write: ["path", "content"], cafe_result: ["threadId", "orderId"] })) {
        for (const field of fields) assert.equal(tools.get(name)?.properties?.[field]?.type, "string", `missing model-facing ${name}.${field} parameter`);
      }
      assert.ok(!tools.has("cafe_ambient_canary"), "ambient tool reached the model");

      requests++;
      if (requests === 1) {
        assert.ok(!JSON.stringify(body.messages).includes(turn.skillBody), "body marker leaked into the initial prompt");
        useTool(response, body.model, "read", { path: skill });
      } else if (requests === 2) {
        const results = body.messages.filter((message) => message.role === "tool" && message.tool_call_id === "fixture_read");
        assert.ok(results.length === 1 && JSON.stringify(results[0]?.content).includes(turn.skillBody), "Pi did not read the expected skill bytes");
        useTool(response, body.model, "write", { path: turn.outputName, content: turn.text });
      } else {
        assert.equal(requests, 3, "unexpected model retry or duplicate execution");
        const results = body.messages.filter((message) => message.role === "tool" && message.tool_call_id === "fixture_write");
        assert.ok(results.length === 1 && JSON.stringify(results[0]?.content).includes("Successfully wrote to "), "successful write result missing");
        assert.ok(lstatSync(turn.output).isFile(), "fixture write did not produce a regular file");
        assert.equal(readFileSync(turn.output, "utf8"), turn.text, "write did not reach the fixture workspace");
        complete(response, body.model, { content: turn.text }, "stop");
      }
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
      if (!response.headersSent) response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "fixture request did not match the expected Order" } }));
    }
  }
  const server = createServer((request, response) => {
    const active = handle(request, response);
    handlers.add(active);
    void active.then(() => handlers.delete(active), (error: Error) => {
      failure ??= error;
      handlers.delete(active);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as AddressInfo).port,
    expect(expected: Turn) {
      assert.ifError(failure);
      assert.equal(turn, undefined);
      turn = expected;
      requests = 0;
    },
    check() { assert.ifError(failure); },
    finish() {
      assert.ifError(failure);
      assert.equal(requests, 3);
      turn = undefined;
    },
    async close() {
      const closed = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      server.closeAllConnections();
      await closed;
      await Promise.allSettled(handlers);
    },
  };
}
