/**
 * Round 165: how this machine becomes the hub (the Root) of its network.
 *
 * The role lives in config.yml only (#386, Round 163). A person never has to name it in advance:
 * the machine where someone creates the first invitation becomes the hub (`cafe host invite`), and
 * `cafe daemon start --root` asks for it outright. Both go through `becomeRoot`, so the role is
 * saved, and a running daemon is restarted into it, the same way everywhere.
 */
import { cafeHome, loadConfig, setConfigValue, usesHub } from "../../daemon/src/config.ts";
import { CliError } from "./errors.ts";
import { api, assertNotForeign, awaitManagedStart, base, ensureDaemon, healthy, ownDaemonRunning, stdoutLogMark, waitForMaintenance } from "./context.ts";

/** Stop this Home's daemon and start it again: through the autostart job when there is one. */
export async function restartDaemon(): Promise<void> {
  const home = cafeHome();
  // An update in progress owns the daemon: wait for it before stopping anything (code review I2).
  if (await waitForMaintenance(home) && await healthy()) return;
  const shutdown = async () => { await api("/api/shutdown", { method: "POST" }); };
  const waitStopped = async () => {
    for (let i = 0; i < 50; i++) {
      if (!(await healthy())) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (await healthy()) throw new Error(`daemon at ${base()} did not stop; no replacement was started`);
    await (await import("../../daemon/src/release/maintenance-lock.ts")).waitDaemonLeaseFree(home);
  };
  const mark = stdoutLogMark(home);
  const managed = await (await import("./service.ts")).restartManagedService(home, {
    verifyRunning: () => assertNotForeign(home), shutdown, waitStopped,
  });
  if (managed) return awaitManagedStart(home, mark, `the autostart job for ${home} was restarted`);
  if (await ownDaemonRunning()) {
    await shutdown();
    await waitStopped();
  }
  await ensureDaemon({ root: loadConfig().mode === "root", explicit: true });
}

/** `inProgress`: conversations working when the daemon was restarted (100 means 100 or more). */
export type BecameRoot = { becameRoot: boolean; restarted: boolean; inProgress?: number };

/**
 * Make this machine the Root and leave its daemon running as one. `implicit`: asked for by inviting
 * another machine, so a machine set to use someone else's hub (`usesHub`, the same test `cafe init`
 * and `cafe doctor` use) is refused instead of being turned into a second hub. An explicit `--root`
 * is the person's choice and is not second-guessed.
 */
export async function becomeRoot(opts: { implicit: boolean }): Promise<BecameRoot> {
  const running = (await ownDaemonRunning()) ? await api<{ isRoot: boolean }>("/api/health") : undefined;
  if (running?.isRoot) return { becameRoot: false, restarted: false };
  // The role is this Home's config.yml; a CAFE_DAEMON target is some other daemon this CLI cannot restart.
  if (process.env.CAFE_DAEMON) throw new CliError("not_root", `the daemon at ${base()} is not the hub; make a machine the hub on that machine itself`);
  const config = loadConfig();
  if (opts.implicit && usesHub(config)) {
    const at = config.root ? `the hub at ${config.root}` : "the hub it joined";
    throw new CliError("not_root", `this machine is set to use ${at}; invitations come from the hub\nnext: run cafe host invite on ${config.root ? `the machine at ${config.root}` : "that hub"}`);
  }
  const already = config.mode === "root";
  if (!already) setConfigValue("mode", "root");
  if (!running) {
    await ensureDaemon({ root: true, explicit: true });
    return { becameRoot: !already, restarted: false };
  }
  // A restart re-delivers what was in progress; say how much, so it is not a surprise.
  const inProgress = (await api<unknown[]>("/api/threads?status=working&limit=100").catch(() => [])).length;
  try {
    await restartDaemon();
  } catch (err) {
    throw new Error(`${(err as Error).message}\nmode: root is saved in config.yml; the daemon becomes the hub when it starts (cafe daemon restart)`);
  }
  return { becameRoot: true, restarted: true, ...(inProgress ? { inProgress } : {}) };
}

/** The line that says so, printed before whatever the command does next. */
export function becameRootLine(r: BecameRoot): string | undefined {
  if (!r.becameRoot) return undefined;
  const restart = r.restarted ? `; its daemon was restarted${r.inProgress ? `, and ${r.inProgress >= 100 ? "100+" : r.inProgress} conversation${r.inProgress === 1 ? " that was" : "s that were"} in progress continue${r.inProgress === 1 ? "s" : ""}` : ""}` : "";
  return `this machine is now the hub (the Root) of its network (mode: root in config.yml${restart})\n  wrong machine? before anyone joins: cafe config set mode daemon, then cafe daemon restart`;
}
