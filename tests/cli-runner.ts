import { spawn } from "node:child_process";
import { resolve } from "node:path";

/** The built CLI entry used by process-level tests. */
export const CAFE_BIN = resolve(import.meta.dirname, "../packages/cli/bin/cafe.js");

export interface RunCafeOptions {
  /** Sets both HOME and CAFE_HOME, so the CLI uses this scratch profile. */
  home?: string;
  /** Sets CAFE_DAEMON and the default test token. */
  addr?: string;
  env?: Record<string, string>;
  input?: string;
  timeoutMs?: number;
  cwd?: string;
}

export interface RunCafeResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run the cafe CLI as a child process with the isolated profile the caller asks for. Each entry
 * point keeps its own assertions; only process launching, output collection and the timeout live
 * here (#319: four suites used to define this wrapper separately).
 */
export function runCafe(args: string[], opts: RunCafeOptions = {}): Promise<RunCafeResult> {
  return new Promise((done) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (opts.home) {
      env.HOME = opts.home;
      env.CAFE_HOME = opts.home;
    }
    if (opts.addr) {
      env.CAFE_DAEMON = opts.addr;
      env.CAFE_TOKEN = "t0k";
    }
    Object.assign(env, opts.env);
    const child = spawn(process.execPath, [CAFE_BIN, ...args], { env, cwd: opts.cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data) => { stdout += data; });
    child.stderr.on("data", (data) => { stderr += data; });
    let settled = false;
    const finish = (status: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done({ status, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, opts.timeoutMs ?? 30_000);
    child.on("error", () => finish(null));
    child.on("close", (status) => finish(status));
    child.stdin.end(opts.input ?? "");
  });
}
