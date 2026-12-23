import { Worker } from "node:worker_threads";

/**
 * Round 183: pi's SDK runs in a thread of its own. Loading it evaluates thousands of files without
 * yielding: 0.4–0.7 s from a warm disk cache, and 20–72 s on a busy or just-booted Mac. On the main
 * thread that froze the whole daemon (its port was not even open yet). One thread serves every model;
 * it does not keep the process alive when idle, and one that died is started again by the next call.
 */
interface Operations {
  prepare: { input: { model: string; system: string }; output: void };
  complete: { input: { model: string; system: string; prompt: string }; output: string };
  list: { input: undefined; output: string[] };
}
type Reply = { id: number; value?: unknown; error?: string };

/** Same directory in a source run and in the release's `dist/`. */
const SCRIPT = new URL("./pi-models-worker.mjs", import.meta.url);

class ModelThread {
  private worker?: Worker;
  private nextId = 1;
  private readonly calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
  private readonly script: URL;

  constructor(script: URL) {
    this.script = script;
  }

  async call(op: string, input: unknown, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) throw new Error("aborted");
    const worker = this.worker ??= this.start();
    const id = this.nextId++;
    const abort = () => {
      worker.postMessage({ id, abort: true });
      this.calls.get(id)?.reject(new Error("aborted"));
    };
    try {
      return await new Promise((resolve, reject) => {
        this.calls.set(id, { resolve, reject });
        worker.ref();
        signal?.addEventListener("abort", abort, { once: true });
        worker.postMessage({ id, op, input });
      });
    } finally {
      signal?.removeEventListener("abort", abort);
      this.calls.delete(id);
      if (!this.calls.size) this.worker?.unref();
    }
  }

  private start(): Worker {
    const worker = new Worker(this.script);
    let failure: Error | undefined;
    worker.on("message", ({ id, value, error }: Reply) => {
      const call = this.calls.get(id);
      if (error === undefined) call?.resolve(value);
      else call?.reject(new Error(error));
    });
    worker.on("error", (error) => { failure = error instanceof Error ? error : new Error(String(error)); });
    worker.on("exit", (code) => {
      this.worker = undefined;
      const error = failure ?? new Error(`the model thread stopped (code ${code})`);
      for (const call of this.calls.values()) call.reject(error);
    });
    return worker;
  }
}

/** Exported for tests; production uses the one thread below. */
export function modelThread(script: URL = SCRIPT) {
  const thread = new ModelThread(script);
  return <K extends keyof Operations>(op: K, input?: Operations[K]["input"], signal?: AbortSignal) =>
    thread.call(op, input, signal) as Promise<Operations[K]["output"]>;
}

export const piModels = modelThread();
