import { Command } from "commander";
import { type AgentRecord, type DaemonRecord } from "@cafe/protocol";
import { cafeHome, loadConfig, patchConfig } from "../../../daemon/src/config.ts";
import { acquireWriterLease } from "../../../daemon/src/writer-lease.ts";
import { editHostNames, type HostNameEdit } from "../../../daemon/src/host-names.ts";
import { joinCommandsFor } from "../../../daemon/src/net/addresses.ts";
import { CliError } from "../errors.ts";
import { inviteText } from "../join-text.ts";

import { api, base, healthy, localOperatorKey, lockHolder, out } from "../context.ts";

export async function editCurrentHost(edit: HostNameEdit, localOnly = false) {
  const target = process.env.CAFE_DAEMON;
  const home = cafeHome();
  if (localOnly && target) {
    const scope = (await import("../local-management.ts")).captureHome(home);
    if ((await scope.status()).instance?.url !== base()) {
      throw new CliError("foreign_daemon", "config set displayName only edits the current Home\nnext: unset CAFE_DAEMON, or use cafe host rename to change the selected daemon");
    }
  }
  if (await healthy()) {
    return { record: await api<DaemonRecord>("/api/host", { method: "POST", body: JSON.stringify(edit) }) };
  }
  const unavailable = () => new CliError("daemon_unreachable", `Cannot reach ${target || "this Home's running daemon"}; no names were saved.\nnext: cafe daemon status`);
  if (target || lockHolder(home)) throw unavailable();
  const release = acquireWriterLease(home);
  if (!release) throw unavailable();
  try {
    // Offline validation has only this Home's data; on reconnect route selection handles collisions.
    let saved!: ReturnType<typeof editHostNames>;
    patchConfig(home, (raw) => {
      const config = loadConfig(home);
      saved = editHostNames(config, edit);
      return [
        ...(raw.host === undefined ? [[["host"], config.host]] as const : []),
        ...(raw.token === undefined ? [[["token"], config.token]] as const : []),
        [["displayName"], saved.displayName], [["aliases"], saved.aliases], [["legacyAliases"], saved.legacyAliases],
      ];
    });
    return { saved };
  } finally { release(); }
}

/** Round 92 (#319 v9 E2): the `names` commands, registered by main.ts in their original order. */
export function registerNames(program: Command): void {

const host = program.command("host").description("this Host's display name and aliases (internal ids and Addresses stay stable)");
host
  .command("rename")
  .argument("<name>")
  .description("change the name shown in the UI and CLI (hot; no restart)")
  .action(async (name: string) => {
    const { record, saved } = await editCurrentHost({ displayName: name });
    if (record) out(`renamed ${record.host} to ${record.displayName}`, record);
    else out(`${saved.displayName} (saved; takes effect when the daemon starts)`, { displayName: saved.displayName });
  });
host
  .command("invite")
  .description("create a one-use invitation for another machine (printed once; expires in 30 minutes); the machine that invites is the hub")
  .option("--name <name>", "the joining Host's routing name")
  .option("--replace <host>", "re-enroll this Host: to let a removed machine back in, or after a key change (it must be offline)")
  .action(async (o: { name?: string; replace?: string }) => {
    // Round 165: inviting is what makes a machine the hub; nobody has to know about `--root` first.
    const hub = await import("../hub.ts");
    // Letting a removed machine back in presumes a network this machine already runs as its hub.
    if (o.replace && !(await healthy() && (await api<{ isRoot: boolean }>("/api/health")).isRoot)) {
      throw new CliError("not_root", `--replace lets a removed machine back into a network; this machine is not its hub\nnext: run cafe host invite --replace ${o.replace} on the hub`);
    }
    const role = await hub.becomeRoot({ implicit: true });
    const roleLine = hub.becameRootLine(role);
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
    const shown = incomplete ? `${text}\nwarning: this Root's address, CA pin or token could not be read; replace the <...> parts (cafe root show).` : text;
    out(roleLine ? `${roleLine}\n${shown}` : shown, { ...r, command, otherAddresses: addresses.slice(1), ...(incomplete ? { incomplete: true } : {}), ...(role.becameRoot ? { becameRoot: true } : {}) });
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
    const { record } = await editCurrentHost({ aliases: [alias] });
    if (record) out(`aliases: ${record.aliases.join(", ") || "(none)"}`, record);
    else out(`${alias.trim()} (saved; takes effect when the daemon starts)`, { alias: alias.trim() });
  });

host
  .command("unalias")
  .argument("<alias>")
  .description("remove a user-added Host alias (legacy names stay routable)")
  .action(async (alias: string) => {
    const { record, saved } = await editCurrentHost({ removeAliases: [alias] });
    if (record) out(`aliases: ${record.aliases.join(", ") || "(none)"}`, record);
    else out(`aliases: ${saved.aliases.join(", ") || "(none)"} (saved; takes effect when the daemon starts)`, { aliases: saved.aliases });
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
  .description("Root only: remove an offline machine and its agents from the network (conversations are kept). On a TLS network its certificate is revoked; elsewhere it reappears if it connects again")
  .action(async (hostName: string) => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const r = await api<{ host: string; agents: number; config: string[]; openCopies?: number; revoked?: boolean }>("/api/hosts/forget", { method: "POST", body: JSON.stringify({ host: hostName }) });
    out(
      `removed ${r.host} (${r.agents} agent${r.agents === 1 ? "" : "s"}); conversations are kept` +
        (r.revoked ? `, and its certificate is revoked: its daemon cannot join the network again.\n` : ", and it reappears if it connects again.\n") +
        (r.openCopies ? `${r.openCopies} open Order${r.openCopies === 1 ? "" : "s"} ${r.host} started still show as open here; set them aside with: cafe abandon-copy --owned-by ${r.host} --yes\n` : "") +
        (r.revoked
          ? `to let it back in later: cafe host invite --replace ${r.host}, then cafe connect <hub> --invite <code> on that machine.\n` +
            "it still knows the network token, which opens the hub's Web and API; to cut that too, change the token (cafe config set token <new>)"
          : "to keep it out for good, change the network token (cafe config set token <new>); every machine then reconnects with it"),
      r,
    );
  });
host
  .command("removed")
  .description("Root only: machines removed from a TLS network (certificate revoked), and how to invite one back")
  .action(async () => {
    if (!(await healthy())) throw new Error("cafe daemon is not running");
    const rows = await api<Array<{ host: string; hostId: string }>>("/api/hosts/removed");
    out(
      rows.length
        ? rows.map((r) => `${r.host}  (invite back: cafe host invite --replace ${r.host})`).join("\n")
        : "no removed machines",
      rows,
    );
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
