/**
 * Round 165: how this machine becomes the hub (the Root) of its network.
 *
 * The role lives in config.yml only (#386, Round 163). A person never has to name it in advance:
 * the machine where someone creates the first invitation becomes the hub (`cafe host invite`), and
 * `cafe daemon start --root` asks for it outright. Both go through `becomeRoot`, so the role is
 * saved, and a running daemon is restarted into it, the same way everywhere.
 */
import { setConfigValue, usesHub } from "../../daemon/src/config.ts";
import { TLS_INVITE_NEXT } from "../../daemon/src/net/addresses.ts";
import { CliError } from "./errors.ts";
import { api, base, ownDaemonRunning } from "./context.ts";
import { captureHome, localStatusApi, type HomeManagement } from "./local-management.ts";

/** Stop this Home's daemon and start it again: through the autostart job when there is one. */
export function restartDaemon(scope = captureHome(), opts?: { auto?: boolean }) {
  return scope.restart(opts);
}

/** `inProgress`: conversations working when the daemon was restarted (100 means 100 or more). */
export type BecameRoot = { becameRoot: boolean; restarted: boolean; inProgress?: number };

/**
 * Make this machine the Root and leave its daemon running as one. `implicit`: asked for by inviting
 * another machine, so a machine set to use someone else's hub (`usesHub`, the same test `cafe init`
 * and `cafe doctor` use) is refused instead of being turned into a second hub. An explicit `--root`
 * is the person's choice and is not second-guessed.
 */
export async function becomeRoot(opts: { implicit: boolean; scope?: HomeManagement }): Promise<BecameRoot> {
  // Invitations can be ordinary remote API requests. An explicit daemon start --root is local management.
  if (opts.implicit && process.env.CAFE_DAEMON) {
    if (await ownDaemonRunning() && (await api<{ isRoot: boolean }>("/api/health")).isRoot) return { becameRoot: false, restarted: false };
    throw new CliError("not_root", `the daemon at ${base()} is not the hub; make a machine the hub on that machine itself`);
  }
  const scope = opts.scope ?? captureHome();
  const config = scope.config();
  const observed = await scope.probe();
  const running = observed.instance;
  if (running?.health.isRoot) return { becameRoot: false, restarted: false };
  if (!running && (observed.holder || (observed.code && observed.code !== "ECONNREFUSED"))) throw scope.uncertain(observed);
  if (opts.implicit && usesHub(config)) {
    const at = config.root ? `the hub at ${config.root}` : "the hub it joined";
    throw new CliError("not_root", `this machine is set to use ${at}; invitations come from the hub\nnext: run cafe host invite on ${config.root ? `the machine at ${config.root}` : "that hub"}`);
  }
  if (opts.implicit && config.security.mode === "plaintext") {
    throw new CliError("tls_required", `a plaintext Home cannot issue Host invitations\nnext: ${TLS_INVITE_NEXT}`);
  }
  const already = config.mode === "root";
  if (!already) setConfigValue("mode", "root", scope.home);
  if (!running) {
    await scope.start();
    return { becameRoot: !already, restarted: false };
  }
  // A restart re-delivers what was in progress; say how much, so it is not a surprise.
  const inProgress = (await localStatusApi<unknown[]>(running, "/api/threads?status=working&limit=100").catch(() => [])).length;
  try {
    await restartDaemon(scope);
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
