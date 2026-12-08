import { Command } from "commander";
import { type AgentRecord, type DaemonRecord } from "@cafe/protocol";
import { cafeHome, loadConfig, saveConfig, setConfigValue } from "../../../daemon/src/config.ts";
import { joinCommandsFor } from "../../../daemon/src/net/addresses.ts";
import { inviteText } from "../join-text.ts";

import { api, healthy, localOperatorKey, out } from "../context.ts";
import { entryHere } from "../context.ts";

/** Round 92 (#319 v9 E2): the `names` commands, registered by main.ts in their original order. */
export function registerNames(program: Command): void {
  const here = entryHere();

const host = program.command("host").description("this Host's display name and aliases (internal ids and Addresses stay stable)");
host
  .command("rename")
  .argument("<name>")
  .description("change the name shown in the UI and CLI (hot; no restart)")
  .action(async (name: string) => {
    if (await healthy()) {
      const rec = await api<DaemonRecord>("/api/host", { method: "POST", body: JSON.stringify({ displayName: name }) });
      out(`renamed ${rec.host} to ${rec.displayName}`, rec);
    } else {
      setConfigValue("displayName", name);
      out(`${name} (saved; takes effect when the daemon starts)`, { displayName: name });
    }
  });
host
  .command("invite")
  .description("Root only: create a one-use invitation for another Host (printed once; expires in 30 minutes)")
  .option("--name <name>", "the joining Host's routing name")
  .option("--replace <host>", "re-enroll this offline Host after a key change")
  .action(async (o: { name?: string; replace?: string }) => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const r = await api<{ inviteCode: string; hostId: string; host: string; expiresAt: number }>("/api/host/invites", {
      method: "POST",
      headers: { "x-cafe-operator-key": localOperatorKey() },
      body: JSON.stringify({ ...(o.name ? { name: o.name } : {}), ...(o.replace ? { replaceHost: o.replace } : {}) }),
    });
    // #247: the person is on the Root and holds the token, so print the command ready to run.
    const settings = await api<{ join?: { addresses?: string[]; address?: string; caFingerprint?: string } }>("/api/settings").catch(() => ({}) as { join?: undefined });
    const addresses = settings.join?.addresses?.length ? settings.join.addresses : settings.join?.address ? [settings.join.address] : ["<root-address>"];
    // The token this CLI just authenticated with is the Root's (CAFE_TOKEN wins over config, as in api()).
    const token = process.env.CAFE_TOKEN || loadConfig().token || "<token>";
    const [command] = joinCommandsFor({ addresses: addresses.slice(0, 1), token, inviteCode: r.inviteCode, caFingerprint: settings.join?.caFingerprint ?? "<root-ca>" });
    const incomplete = /<[^>]+>/.test(command!);
    const text = inviteText({ host: r.host, expiresAt: r.expiresAt, command: command!, otherAddresses: addresses.slice(1) });
    out(incomplete ? `${text}\nwarning: this Root's address, CA pin or token could not be read; replace the <...> parts (cafe root show).` : text, { ...r, command, otherAddresses: addresses.slice(1), ...(incomplete ? { incomplete: true } : {}) });
  });

host
  .command("identity")
  .description("show this Host's stable Host ID and pinned Root Host ID")
  .action(async () => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const h = await api<{ host: string; hostId?: string; rootHostId?: string; isRoot: boolean }>("/api/health");
    out(`${h.host}\nHost ID: ${h.hostId ?? "(legacy)"}\nRoot Host ID: ${h.rootHostId ?? "(not pinned)"}`, h);
  });

host
  .command("alias")
  .argument("<alias>")
  .description("add a name that still identifies this Host in addresses")
  .action(async (alias: string) => {
    if (await healthy()) {
      const rec = await api<DaemonRecord>("/api/host", { method: "POST", body: JSON.stringify({ aliases: [alias] }) });
      out(`aliases: ${rec.aliases.join(", ") || "(none)"}`, rec);
    } else {
      const c = loadConfig();
      saveConfig({ ...c, aliases: [...new Set([...c.aliases, alias])] }, cafeHome());
      out(`${alias} (saved; takes effect when the daemon starts)`, { alias });
    }
  });

host
  .command("unalias")
  .argument("<alias>")
  .description("remove a user-added Host alias (legacy names stay routable)")
  .action(async (alias: string) => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const rec = await api<DaemonRecord>("/api/host", { method: "POST", body: JSON.stringify({ removeAliases: [alias] }) });
    out(`aliases: ${rec.aliases.join(", ") || "(none)"}`, rec);
  });

host
  .command("address")
  .argument("<host>")
  .argument("[url]")
  .description("Root only: set (or with --clear, forget) the host:port other Hosts use to reach <host>")
  .option("--clear", "forget the pinned address and go back to what the Host reports")
  .action(async (hostName: string, url: string | undefined, o: { clear?: boolean }) => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    if (!o.clear && !url) throw new Error("give a host:port address, or pass --clear");
    const rec = await api<DaemonRecord>("/api/hosts/address", { method: "POST", body: JSON.stringify({ host: hostName, url: o.clear ? null : url }) });
    out(`${rec.host}: ${rec.url || "(no address)"}`, rec);
  });

host
  .command("forget")
  .argument("<host>")
  .description("Root only: remove an offline machine and its agents from the network (conversations are kept; it reappears if it connects again)")
  .action(async (hostName: string) => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const r = await api<{ host: string; agents: number; config: string[]; openCopies?: number }>("/api/hosts/forget", { method: "POST", body: JSON.stringify({ host: hostName }) });
    out(
      `removed ${r.host} (${r.agents} agent${r.agents === 1 ? "" : "s"}); conversations are kept, and it reappears if it connects again.\n` +
        (r.openCopies ? `${r.openCopies} open Order${r.openCopies === 1 ? "" : "s"} ${r.host} started still show as open here; set them aside with: cafe threads --owned-by ${r.host} --abandon-copies --yes\n` : "") +
        "to keep it out for good, change the network token (cafe config set token <new>); every machine then reconnects with it",
      r,
    );
  });

host
  .command("pin")
  .argument("[peer]")
  .description("list the per-peer leaf-key pins another Host is held to (host:port); with --clear, forget one")
  .option("--clear", "forget this peer's pin so the next connection pins its current key (TOFU again)")
  .action(async (peer: string | undefined, o: { clear?: boolean }) => {
    const pins = loadConfig().security.tls.pins;
    if (!peer) {
      const rows = Object.entries(pins);
      out(rows.length ? rows.map(([k, v]) => `${k}  ${v}`).join("\n") : "(no peer pins yet; each is recorded on first contact)", rows);
      if (o.clear) throw new Error("name the peer to clear (e.g. cafe host pin hub:4778 --clear)");
      return;
    }
    if (!o.clear) {
      const v = pins[peer];
      out(v ? `${peer}  ${v}` : `${peer} is not pinned`, { peer, pin: v ?? null });
      return;
    }
    // A running daemon reads the pins from its own config object, so it must clear them in memory too;
    // otherwise the next connection would still compare against the stale pin until a restart.
    if (await healthy()) {
      await api("/api/tls/pins", { method: "POST", body: JSON.stringify({ peer, clear: true }) });
    }
    if (peer in pins) {
      const next = loadConfig();
      delete next.security.tls.pins[peer];
      saveConfig(next, cafeHome());
    }
    out(`cleared the pin for ${peer}; the next connection pins its current key`, { peer, cleared: true });
  });

const agent = program.command("agent").description("display names and aliases for Agents (agentId and Address stay stable)");
agent
  .command("rename")
  .argument("<address>")
  .argument("<name>")
  .description("change an Agent's display name; the old name keeps resolving")
  .action(async (address: string, name: string) => {
    const rec = await api<AgentRecord>("/api/agents/rename", { method: "POST", body: JSON.stringify({ address, displayName: name }) });
    out(`${rec.address} is now ${rec.displayName}`, rec);
  });
agent
  .command("alias")
  .argument("<address>")
  .argument("<alias>")
  .description("add another name that resolves to this Agent")
  .action(async (address: string, alias: string) => {
    const rec = await api<AgentRecord>("/api/agents/rename", { method: "POST", body: JSON.stringify({ address, alias }) });
    out(`aliases: ${rec.aliases.join(", ") || "(none)"}`, rec);
  });
agent
  .command("unalias")
  .argument("<address>")
  .argument("<alias>")
  .description("remove a user-added Agent alias (legacy names stay routable)")
  .action(async (address: string, alias: string) => {
    const rec = await api<AgentRecord>("/api/agents/rename", { method: "POST", body: JSON.stringify({ address, removeAlias: alias }) });
    out(`aliases: ${rec.aliases.join(", ") || "(none)"}`, rec);
  });
}
