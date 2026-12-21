import { spawn } from "node:child_process";
import { Command } from "commander";
import { loadConfig } from "../../../daemon/src/config.ts";
import { api, base, ensureDaemon, localOperatorKey, orderOwnerKey, out, requireProtocol } from "../context.ts";

/**
 * Spec 2026-12-19 one person §4.2: `cafe web` opens the Web UI linked to you. It mints a one-use
 * pair code (this machine's operator credential plus the CLI owner key), and the page asks before
 * it links the browser, so the CLI and that browser act as one person (answer, cancel, stop, Mine).
 */
export function registerWeb(program: Command): void {
  program
    .command("web")
    .description("open the web UI linked to you (the same person as this cafe), or print a link for another device")
    .option("--print", "print the address instead of opening a browser")
    .option("--link", "print a one-use encrypted link for another device (a phone): works once within 5 minutes")
    .option("--unlink-all", "unlink every browser and device linked to you (a lost phone)")
    .action(async (o: { print?: boolean; link?: boolean; unlinkAll?: boolean }) => {
      // Opening the Web is a person asking for cafe to run, even after a `cafe daemon stop`.
      await ensureDaemon({ explicit: true });
      await requireProtocol(); // a terminal protocol repair may move the bound listener
      const headers = { "x-cafe-operator-key": localOperatorKey(), "x-cafe-order-owner": orderOwnerKey() };
      if (o.unlinkAll) {
        const r = await api<{ removed: number }>("/api/owner/unlink-all", { method: "POST", headers, redirect: "error" });
        return out(r.removed ? `unlinked ${r.removed} browser${r.removed === 1 ? "" : "s"}/device${r.removed === 1 ? "" : "s"}; each must run through cafe web again` : "no browser or device was linked", r);
      }
      let address = base().replace(/\/$/, "");
      let token: string | undefined;
      if (o.link) {
        const settings = await api<{ web?: { https: string[] } }>("/api/settings");
        const https = settings.web?.https?.[0];
        if (!https) {
          throw new Error("no encrypted address: a link for another device needs this machine on a TLS network (see docs/guides/network.md); owner credentials never travel over plain HTTP");
        }
        address = https.replace(/\/$/, "");
        token = loadConfig().token;
      }
      const { code, expiresAt } = await api<{ code: string; expiresAt: number }>("/api/owner/pair-codes", { method: "POST", headers, redirect: "error" });
      const fragment = token ? `#token=${encodeURIComponent(token)}&pair=${code}` : `#pair=${code}`;
      const url = `${address}/${fragment}`;
      const minutes = Math.max(1, Math.round((expiresAt - Date.now()) / 60_000));
      if (o.link) {
        return out(`open this on the other device (works once within ${minutes} minutes; it asks before linking):\n${url}`, { url, expiresAt });
      }
      if (!o.print && (await openUrl(url))) return out(`opened the web UI; confirm "Link" on the page to act as you there (the link works once within ${minutes} minutes)`, { url, expiresAt });
      out(`open this address in your browser (works once within ${minutes} minutes; it asks before linking):\n${url}`, { url, expiresAt });
    });
}

/** Open a URL with the system opener; false when there is none (print it instead). */
function openUrl(url: string): Promise<boolean> {
  const [cmd, args] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  return new Promise((resolve) => {
    try {
      const child = spawn(cmd, args as string[], { stdio: "ignore", detached: true });
      child.once("error", () => resolve(false));
      child.once("spawn", () => {
        child.unref();
        resolve(true);
      });
    } catch {
      resolve(false);
    }
  });
}
