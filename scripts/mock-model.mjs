// Minimal OpenAI-compatible chat-completions mock for isolated runtime tests.
// Speaks the streaming and non-streaming shapes pi/omp use, and can be told to fail a named
// chunk by removing a file so the runtime hits a module-load error.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";

const port = Number(process.argv[2] ?? 18081);
const answerFile = process.argv[3];

const sse = (res, obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

const server = createServer((req, res) => {
  if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
    res.writeHead(404).end("not found");
    return;
  }
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    let answer = "ack";
    try { answer = readFileSync(answerFile, "utf8").trim() || answer; } catch { /* default */ }
    const wantsStream = /"stream"\s*:\s*true/.test(body);
    if (!wantsStream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-mock", object: "chat.completion", created: Math.floor(Date.now() / 1000),
        model: "mock", choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    const id = "chatcmpl-mock";
    const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "mock" };
    sse(res, { ...base, choices: [{ index: 0, delta: { role: "assistant", content: answer }, finish_reason: null }] });
    sse(res, { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
    res.write("data: [DONE]\n\n");
    res.end();
  });
});

server.listen(port, "127.0.0.1", () => console.log(`mock model on 127.0.0.1:${port}`));
