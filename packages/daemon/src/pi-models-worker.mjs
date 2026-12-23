// The model thread (Round 183): the only place cafe itself loads pi's SDK. See pi-models.ts.
import { parentPort } from "node:worker_threads";
import * as pi from "@earendil-works/pi-coding-agent";

/** model → what a call needs. The loader (skills/context scanning) is the expensive part; keep it. */
const prepared = new Map();

async function prepare(model) {
  const [provider, ...rest] = model.split("/");
  const runtime = await pi.ModelRuntime.create();
  const found = runtime.getModel(provider, rest.join("/"));
  if (!found) throw new Error(`unknown model ${model}`);
  let system;
  let loaded;
  const loader = new pi.DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: pi.getAgentDir(),
    systemPromptOverride: () => system,
    appendSystemPromptOverride: () => [],
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
  });
  /** Calls that arrive while the prompt loads wait for the same load. */
  const use = (text) => {
    if (text !== system) {
      system = text;
      loaded = loader.reload();
      // A failed load is tried again by the next call, not remembered.
      loaded.catch(() => { system = undefined; });
    }
    return loaded;
  };
  return { found, runtime, loader, use };
}

const operations = {
  async prepare({ model, system }) {
    const ready = await prepare(model);
    await ready.use(system);
    prepared.set(model, ready);
  },
  async complete({ model, system, prompt }, signal) {
    if (!prepared.has(model)) await operations.prepare({ model, system });
    const { found, runtime, loader, use } = prepared.get(model);
    await use(system);
    const { session } = await pi.createAgentSession({
      model: found,
      modelRuntime: runtime,
      thinkingLevel: "off",
      resourceLoader: loader,
      sessionManager: pi.SessionManager.inMemory(),
      noTools: "all",
    });
    const onAbort = () => void session.abort().catch(() => {});
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal.aborted) throw new Error("aborted");
      await session.prompt(prompt);
      return session.getLastAssistantText() ?? "";
    } finally {
      signal.removeEventListener("abort", onAbort);
      session.dispose();
    }
  },
  async list() {
    return (await pi.ModelRuntime.create()).getModels().map((m) => `${m.provider}/${m.id}`).sort();
  },
};

const running = new Map();
parentPort.on("message", async ({ id, op, input, abort }) => {
  if (abort) { running.get(id)?.abort(); return; }
  const controller = new AbortController();
  running.set(id, controller);
  try {
    parentPort.postMessage({ id, value: await operations[op](input, controller.signal) });
  } catch (error) {
    parentPort.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  } finally {
    running.delete(id);
  }
});
