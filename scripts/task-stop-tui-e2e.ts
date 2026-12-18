// #425: the task stop check with dev in a real Pi TUI (tmux), the installed Pi and a local scripted
// model (no paid model). Same journey as scripts/task-stop-e2e.ts: front (headless) delegates to dev,
// dev's model runs a long bash command, the person stops the task. Passes when the command process
// is gone, or the task never reads Stopped while it runs.
//
//   node scripts/task-stop-tui-e2e.ts        # needs tmux
//   TUI_GLOBAL_EXTENSIONS=1 node scripts/task-stop-tui-e2e.ts   # also load ~/.pi/agent/extensions,
//                                            # and Cafe from settings, as a person's TUI does
import { spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runDaemon } from "../packages/daemon/src/index.ts";
import { PI, piAgentDir, startLoopModel, startPiMember } from "./pi-loop.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const OWNER = "e".repeat(64);
const root = mkdtempSync(join(tmpdir(), "cafe-stop-tui-"));
const session = `cafe-stop-tui-${process.pid}`;
const log = (m: string) => console.log(`[tui-e2e] ${m}`);
const children: ChildProcess[] = [];
let failures = 0;
const check = (ok: boolean, what: string) => { log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) failures++; };
const model = await startLoopModel();
async function waitFor(fn: () => boolean | Promise<boolean>, ms: number, what: string): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 200)); }
  log(`timed out: ${what}`);
  return false;
}
const pane = () => spawnSync("tmux", ["capture-pane", "-p", "-t", session], { encoding: "utf8" }).stdout;

try {
  const agentDir = piAgentDir(root, model.port);
  const home = join(root, "cafe");
  mkdirSync(home);
  writeFileSync(join(home, "config.yml"), "host: tui-e2e\nmode: root\ndiscovery: false\nsecurity:\n  mode: plaintext\n");
  const daemon = await runDaemon({ home, bind: "127.0.0.1", port: 0, noSupervisor: true, log: () => {} });
  const addr = `127.0.0.1:${daemon.server.port}`;
  log(`daemon ${addr}, model :${model.port}, pi ${spawnSync(PI, ["--version"], { encoding: "utf8" }).stdout.trim()}`);
  children.push(startPiMember(root, "front", agentDir, addr, home));
  const devDir = join(root, "dev");
  mkdirSync(devDir, { recursive: true });
  writeFileSync(join(devDir, ".cafe"), "name: dev\ndescription: dev member\n");
  const env = { PI_CODING_AGENT_DIR: agentDir, CAFE_DAEMON: addr, CAFE_HOME: home };
  const cafeExt = join(repo, "packages/pi-extension/src/cafe.ts");
  const global = process.env.TUI_GLOBAL_EXTENSIONS === "1";
  if (global) {
    const own = join(homedir(), ".pi", "agent", "extensions");
    if (existsSync(own)) cpSync(own, join(agentDir, "extensions"), { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "loop", defaultModel: "script", extensions: [cafeExt] }));
  }
  const cmd = `${Object.entries(env).map(([k, v]) => `${k}='${v}'`).join(" ")} ${PI} --no-session --no-mcp ${global ? "" : `--no-extensions -e '${cafeExt}'`}`;
  spawnSync("tmux", ["new-session", "-d", "-s", session, "-x", "160", "-y", "50", "-c", devDir, cmd]);
  const registered = await waitFor(() => ["front", "dev"].every((n) => daemon.daemon.registry.all().some((r) => r.name === n && r.toolFeatures?.includes("order-start"))), 30_000, "both registered");
  check(registered, "front (headless) and dev (TUI) registered as managed sessions");
  if (!registered) log(pane());
  const res = await fetch(`http://${addr}/api/orders`, { method: "POST", headers: { "content-type": "application/json", "x-cafe-order-owner": OWNER }, body: JSON.stringify({ body: "build the parser", to: "front" }) });
  const task = await res.json() as { threadId: string; orderId: string };
  check(await waitFor(() => model.sleeping(), 30_000, "dev started its command"), "dev's TUI is running the command");
  model.stopped = true;
  const stop = await fetch(`http://${addr}/api/threads/${task.threadId}/orders/${task.orderId}/stop`, { method: "POST", headers: { "x-cafe-order-owner": OWNER } });
  log(`stop answered ${stop.status} ${JSON.stringify(await stop.json())}`);
  // The invariant: Stopped is never read while the command still runs.
  let lie = false;
  const ended = await waitFor(() => {
    if (daemon.daemon.taskStopOf(task.threadId, task.orderId)?.state === "stopped" && model.sleeping()) lie = true;
    return !model.sleeping();
  }, 15_000, "dev's command ended");
  check(ended, "dev's running command was interrupted");
  check(!lie, "the task never read Stopped while the command ran");
  const final = daemon.daemon.taskStopOf(task.threadId, task.orderId);
  log(`final stop view: ${JSON.stringify(final)}`);
  if (!ended) log(pane().split("\n").filter(Boolean).slice(-25).join("\n"));
  await daemon.stop();
} finally {
  spawnSync("tmux", ["kill-session", "-t", session]);
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
  model.close();
  rmSync(root, { recursive: true, force: true });
}
log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exitCode = failures ? 1 : 0;
