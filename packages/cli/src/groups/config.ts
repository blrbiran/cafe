import { Command } from "commander";
import { cafeHome, configKeyPath, describeConfigChange, diffConfig, loadConfig, readConfigForDisplay } from "../../../daemon/src/config.ts";

import { api, assertConfigKey, healthy, notInitialized, out, setAndApply } from "../context.ts";
import { CliError } from "../errors.ts";

/** Round 92 (#319 v9 E2): the `config` commands, registered by main.ts in their original order. */
export function registerConfig(program: Command): void {

const config = program.command("config").description("~/.cafe/config.yml");
config
  .command("get")
  .argument("[key]")
  .option("--reveal", "with no key: print the whole file, including the token")
  .description("print one value (no key: the whole file, token redacted); an unset value prints (not set)")
  .action((key: string | undefined, o: { reveal?: boolean }) => {
    if (key) assertConfigKey(key);
    const home = cafeHome();
    const c = readConfigForDisplay(home);
    if (!c) throw notInitialized(home);
    if (key === "token" && c.token === undefined) {
      throw new CliError("token_not_configured", "this CAFE_HOME has no token in config.yml.\nnext: set a stable token with `cafe config set token <token>` and restart the daemon if it is running");
    }
    if (!key) {
      // The token is a full-access credential: showing the whole config must not leak it by default.
      const shown = o.reveal ? c : { ...c, ...(typeof c.token === "string" ? { token: "<redacted; `cafe config get token` or --reveal to show>" } : {}) };
      out(JSON.stringify(shown, null, 2), shown);
      return;
    }
    const v = configKeyPath(key).reduce<unknown>((value, k) => (value as Record<string, unknown> | undefined)?.[k], c);
    if (v === undefined) {
      out("(not set)", null);
      return;
    }
    out(typeof v === "string" ? v : JSON.stringify(v, null, 2), v);
  });
config
  .command("set")
  .argument("<key>")
  .argument("<value>")
  .description("set a value (e.g. router.model anthropic/claude-haiku-4-5) and reload the running daemon")
  .action(async (key: string, value: string) => {
    if (key === "displayName") {
      const { editCurrentHost } = await import("./names.ts");
      const { record, saved } = await editCurrentHost({ displayName: value }, true);
      const displayName = record?.displayName ?? saved?.displayName;
      return out(record ? `renamed ${record.host} to ${displayName}` : `${displayName} (saved; takes effect when the daemon starts)`, { displayName, applied: !!record });
    }
    const r = await setAndApply(key, value);
    out(r.human, r.data);
  });
config
  .command("diff")
  .description("compare config.yml with the running daemon; mark each change hot or restart-required")
  .action(async () => {
    const file = loadConfig();
    if (!(await healthy())) {
      out("daemon is not running; config.yml will be used on the next start", { running: false });
      return;
    }
    const running = await api<any>("/api/config");
    const rows = diffConfig(file, running);
    if (!rows.length) {
      out("no differences: the running daemon uses config.yml", rows);
      return;
    }
    out(["running -> config.yml:", ...rows.map((r) => `  ${describeConfigChange(r)}`)].join("\n"), rows);
  });
config
  .command("apply")
  .description("apply hot changes (router/root) to the running daemon and list what still needs a restart")
  .action(async () => {
    if (!(await healthy())) throw new Error("daemon is not running; start it with `cafe daemon start`");
    const res = await api<any>("/api/reload", { method: "POST" });
    const running = await api<any>("/api/config");
    const pending = diffConfig(loadConfig(), running).filter((r) => r.mode === "restart-required");
    const lines = [`router: ${res.router}${res.model ? ` (${res.model})` : ""}`];
    lines.push(pending.length ? `restart required for: ${pending.map((r) => r.key).join(", ")}; run \`cafe daemon restart\`` : "no restart-required changes");
    out(lines.join("\n"), { ...res, pending });
  });

const router = program.command("router").description("LLM routing: pick a model and see what is actually running");
router
  .command("models")
  .argument("[search]")
  .description("list the provider/model ids pi knows (optionally filtered)")
  .action(async (search?: string) => {
    const { listRouterModels } = await import("../../../daemon/src/router.ts");
    const models = await listRouterModels(search);
    out(models.join("\n") || "(no models found)", models);
  });
router
  .command("set")
  .argument("<model>")
  .description("validate and apply a model; a failure leaves the old router in place")
  .action(async (model: string) => {
    const r = await setAndApply("router.model", model);
    out(r.human, r.data);
  });
router
  .command("status")
  .description("show the configured router and the one actually running")
  .action(async () => {
    const c = loadConfig();
    const running: any = (await healthy()) ? await api("/api/health") : { router: "daemon not running" };
    const lines = [
      `configured: ${c.router.model ? `llm (${c.router.model})` : "rules"}`,
      `running:    ${running.routerLoading ? "loading (Orders wait for it)" : `${running.router}${running.model ? ` (${running.model})` : ""}`}`,
      ...(running.error ? [`last error: ${running.error}`] : []),
    ];
    out(lines.join("\n"), { configured: c.router.model ?? null, running });
  });
router
  .command("apply")
  .description("apply the configured router to the running daemon")
  .action(async () => {
    const res = await api<any>("/api/reload", { method: "POST" });
    out(`router: ${res.router}${res.model ? ` (${res.model})` : ""}${res.error ? `\nlast error: ${res.error}` : ""}`, res);
    if (!res.ok) process.exitCode = 1;
  });
}
