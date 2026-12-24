#!/usr/bin/env node
// Fake `codex app-server` for tests: the v2 methods the cafe bridge uses, no model.
// Threads persist as files in FAKE_CODEX_STATE (so a new process can thread/resume them); every message
// received is appended to FAKE_CODEX_LOG. Questions containing SLOW wait for turn/interrupt; DECLINE declines.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv[2] !== "app-server") process.exit(2);
const state = process.env.FAKE_CODEX_STATE;
const logFile = process.env.FAKE_CODEX_LOG;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\n");
const log = (m) => logFile && appendFileSync(logFile, JSON.stringify(m) + "\n");
const threadFile = (id) => join(state, `${id}.json`);
const waiting = new Map(); // server request id -> resolve
const interrupts = new Map(); // turnId -> resolve
const interruptRequests = new Set(); // turns interrupted before runTurn registered a waiter
let srv = 0;

function ask(method, params) {
  const id = `srv-${++srv}`;
  return new Promise((r) => {
    waiting.set(id, r);
    send({ id, method, params });
  });
}

async function runTurn(threadId, turnId, text) {
  const t = JSON.parse(readFileSync(threadFile(threadId), "utf8"));
  t.turns.push(text);
  writeFileSync(threadFile(threadId), JSON.stringify(t));
  send({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress", items: [] } } });
  send({ method: "item/started", params: { threadId, turnId, item: { type: "userMessage", id: "u1" } } });
  const lines = text.split("\n");
  const followup = text.startsWith("Follow-up from");
  const q = followup ? lines[2] : lines[lines.indexOf("Question:") + 1];
  // Round 162, as Codex 0.176: BADMODEL fails before anything runs; CMDFAIL runs a command, then the stream drops.
  const fail = (error) => {
    send({ method: "error", params: { threadId, turnId, error, willRetry: false } });
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", items: [], error } } });
  };
  if (q.includes("BADMODEL")) return fail({ message: "The 'no-such-model' model is not supported.", codexErrorInfo: "modelNotFound" });
  if (q.includes("CMDFAIL")) {
    send({ method: "item/started", params: { threadId, turnId, item: { type: "commandExecution", id: "c1", command: "echo hi" } } });
    return fail({ message: "stream disconnected before completion", codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: null } } });
  }
  if (q.includes("DONEONLY")) {
    // A command reported only when it completed (no item/started).
    send({ method: "item/completed", params: { threadId, turnId, item: { type: "fileChange", id: "f1" } } });
    return fail({ message: "the model stopped", codexErrorInfo: "other" });
  }
  await ask("item/commandExecution/requestApproval", { threadId, turnId, itemId: "cmd-1", command: "rm -rf /" });
  if (q.includes("STUCK")) return; // never ends, whatever is asked
  if (q.includes("SLOW")) {
    // `turn/interrupt` can arrive before this waiter is registered (the bridge aborts the moment the
    // test cancels, and runTurn is not awaited): remember early interrupts so the SLOW turn still ends.
    if (!interruptRequests.has(turnId)) await new Promise((r) => interrupts.set(turnId, r));
    interruptRequests.delete(turnId);
    interrupts.delete(turnId);
    send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "interrupted", items: [] } } });
    return;
  }
  const answer = q.includes("DECLINE") ? "CAFE_DECLINE: not my topic" : `turn=${t.turns.length} kind=${followup ? "followup" : "fresh"} q=${q}`;
  send({ method: "item/completed", params: { threadId, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id: "m1", text: "looking…", phase: "commentary" } } });
  send({ method: "item/completed", params: { threadId, turnId, completedAtMs: Date.now(), item: { type: "agentMessage", id: "m2", text: answer, phase: "final_answer" } } });
  send({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed", items: [] } } });
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  log(m);
  if (m.id !== undefined && !m.method) {
    waiting.get(m.id)?.(m.result);
    waiting.delete(m.id);
    return;
  }
  const p = m.params ?? {};
  switch (m.method) {
    case "initialize":
      return send({ id: m.id, result: { userAgent: "fake-codex", platformOs: "test" } });
    case "initialized":
      return;
    case "account/read":
      // Round 160: FAKE_CODEX_AUTH=none plays a Codex that is not signed in; =old plays one without account/read.
      if (process.env.FAKE_CODEX_AUTH === "old") return send({ id: m.id, error: { code: -32601, message: "unknown account/read" } });
      return send({ id: m.id, result: process.env.FAKE_CODEX_AUTH === "none" ? { account: null, requiresOpenaiAuth: true } : { account: { type: "apiKey" }, requiresOpenaiAuth: true } });
    case "config/read":
      return send({ id: m.id, result: { config: { mcp_servers: { "can.ary": { command: "x", enabled: true } } } } });
    case "thread/archive":
    case "thread/backgroundTerminals/clean":
      return send({ id: m.id, result: {} });
    case "thread/start": {
      if (process.env.FAKE_CODEX_HANG === "thread/start") return;
      const id = randomUUID();
      writeFileSync(threadFile(id), JSON.stringify({ turns: [], params: p }));
      return send({ id: m.id, result: { thread: { id }, sandbox: p.sandbox, approvalPolicy: p.approvalPolicy } });
    }
    case "thread/resume":
      if (!existsSync(threadFile(p.threadId))) return send({ id: m.id, error: { code: -32600, message: `no rollout found for thread id ${p.threadId}` } });
      return send({ id: m.id, result: { thread: { id: p.threadId } } });
    case "turn/start": {
      if (!existsSync(threadFile(p.threadId))) return send({ id: m.id, error: { code: -32600, message: "thread not loaded" } });
      const turnId = randomUUID();
      send({ id: m.id, result: { turn: { id: turnId, status: "inProgress", items: [] } } });
      void runTurn(p.threadId, turnId, p.input?.[0]?.text ?? "");
      return;
    }
    case "turn/interrupt":
      if (interrupts.has(p.turnId)) interrupts.get(p.turnId)?.();
      else interruptRequests.add(p.turnId);
      return send({ id: m.id, result: {} });
    default:
      if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `unknown ${m.method}` } });
  }
});
