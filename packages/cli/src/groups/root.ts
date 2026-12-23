import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { cafeHome, homeId, loadConfig, usesHub } from "../../../daemon/src/config.ts";
import { rootCheck } from "../../../daemon/src/health.ts";
import { fingerprintOf, localAddresses } from "../../../daemon/src/tls/certs.ts";
import { describeFetchError } from "../../../daemon/src/net-errors.ts";
import { readTlsConfig } from "../../../daemon/src/tls/trust.ts";
import { tlsAddressOf, trustCaForClient } from "../../../daemon/src/tls/bootstrap.ts";
import { daemonHttpUrl } from "@cafe/protocol/urls";
import { hubLink, MAX_TIMER_MS, type HubLinkInput } from "@cafe/protocol";
import { joinAddresses, parseSavedRootAddress, ROOT_ADDRESS_NEXT, ROOT_ADDRESS_REQUIREMENT } from "../../../daemon/src/net/addresses.ts";
import { CliError, PlainCliError } from "../errors.ts";
import { joinText } from "../join-text.ts";
import { integerOption } from "../numeric-options.ts";

import { api, base, out, ownDaemonRunning, setRootAndApply } from "../context.ts";

/** Round 92 (#319 v9 E2): the `root` commands, registered by main.ts in their original order. */
export function registerRoot(program: Command): void {

const root = program.command("root").description("Root Daemon address");
root
  .command("set")
  .argument("<host:port>")
  .description("point this daemon at a (moved) Root; updates config.yml and the live connection")
  .action(async (addr: string) => {
    const result = await setRootAndApply(addr);
    out(result.human, result.data);
  });
root
  .command("discover")
  .description("look for Root Daemons on the local network (mDNS)")
  .option("--timeout <ms>", "how long to listen", integerOption(1, MAX_TIMER_MS), 2000)
  .action(async (o) => {
    const { discoverRoots } = await import("../../../daemon/src/discovery.ts");
    const found = await discoverRoots(o.timeout);
    out(
      found.length ? found.map((r) => `${r.host.padEnd(20)} ${r.addr}    cafe root set ${r.addr}`).join("\n") : "(no root found on the local network)",
      found,
    );
  });
root
  .command("show")
  .description("print the Root this Daemon uses and the TLS CA fingerprint to enrol other Hosts")
  .action(async () => {
    const c = loadConfig();
    const tls = readTlsConfig(c);
    const caPath = tls.ca ?? join(cafeHome(), "tls", "ca.crt");
    const haveCa = existsSync(caPath);
    const where = c.mode === "root" ? "this host is the root" : (c.root ?? "(no root configured)");
    if (!haveCa && tls.mode === "tls" && tls.caFingerprint) {
      // A child that has not joined yet: the fingerprint it will accept is the one to compare with the
      // Root's `cafe root show` (doctor's "compare the CA fingerprint", #94).
      out(`${where}\nCA fingerprint: sha256:${tls.caFingerprint} (expected; this Host has not joined the network yet, so it has no CA — compare with \`cafe root show\` on the Root)`, {
        mode: c.mode,
        root: c.root,
        security: tls.mode,
        ca: null,
        expectedFingerprint: tls.caFingerprint,
      });
      return;
    }
    if (!haveCa) {
      out(`${where}\nCA fingerprint: none yet (no CA on this Host — TLS is ${tls.mode}${tls.mode === "tls" ? " but the CA is not written yet; start the daemon once" : ""})`, {
        mode: c.mode,
        root: c.root,
        security: tls.mode,
        ca: null,
      });
      return;
    }
    const fingerprint = fingerprintOf(readFileSync(caPath, "utf8"));
    // On the Root: the command another machine runs to join (the token is read here, never printed).
    // Every candidate address unless `advertise` pins one (#95).
    let candidates = joinAddresses({ advertise: c.advertise, port: c.port, tlsPort: tls.mode === "tls" ? tls.port : undefined, lan: localAddresses() });
    if (c.mode === "root" && tls.mode === "tls") {
      try {
        const signal = AbortSignal.timeout(500);
        const health = await fetch(`${base()}/api/health`, { signal }).then((response) => response.json());
        if (health.isRoot && health.homeId === homeId()) {
          const settings = await fetch(`${base()}/api/settings`, { signal }).then((response) => response.json());
          if (settings.join?.addresses?.length) candidates = settings.join;
          else if (settings.joinUnavailable === "join_address_unavailable" && settings.joinAddressProblem) {
            out(`${where}\nCA fingerprint: sha256:${fingerprint}\njoin address unavailable: ${settings.joinAddressProblem.detail}\nnext: ${settings.joinAddressProblem.next}`, {
              mode: c.mode, root: c.root, security: tls.mode, ca: caPath, fingerprint256: fingerprint,
              joinUnavailable: settings.joinUnavailable, joinAddressProblem: settings.joinAddressProblem, next: settings.joinAddressProblem.next,
            });
            return;
          }
        }
      } catch {
        // If the daemon is not reachable, the configured main address is the discovery endpoint.
      }
    }
    const joinInfo = c.mode === "root" ? joinText({ ...candidates, fingerprint, invitationRequired: tls.mode === "tls" }) : undefined;
    const howTo = joinInfo ? `\n${joinInfo.text}` : "";
    out(`${where}\nCA fingerprint: sha256:${fingerprint}${howTo}`, {
      mode: c.mode,
      root: c.root,
      security: tls.mode,
      ca: caPath,
      fingerprint256: fingerprint,
      ...(joinInfo ? { join: joinInfo.commands[0], joinCommands: joinInfo.commands } : {}),
    });
  });
root
  .command("test")
  .description("check this machine's connection to its Root (the running daemon's link, else a token probe)")
  .action(async () => {
    const c = loadConfig();
    // #428: while this Home's daemon runs, its own link is the answer. A token probe would pass for
    // a machine the hub has removed (the API takes the shared token), contradicting doctor. Read it
    // before needing `root`: an encrypted child may know its hub only by the pinned ID (usesHub).
    const own = await ownDaemonRunning().catch(() => false) ? await api<HubLinkInput>("/api/health").catch(() => undefined) : undefined;
    const tls = readTlsConfig(c);
    // #459: one classification (hubLink) and doctor's wording for it (rootCheck). Without a running
    // daemon the configuration says what this machine is meant to be; only a configured hub is probed.
    const link = hubLink(own ? own : { isRoot: c.mode === "root", root: c.root, rootHostId: tls.rootHostId, rootExpected: usesHub(c) });
    if (link.kind === "refused") {
      throw new PlainCliError(link.refusal.code, `root ${link.hub ?? c.root ?? "(the hub)"} refused this machine (${link.refusal.code}): ${link.refusal.message}${link.refusal.next ? `\nnext: ${link.refusal.next}` : ""}`);
    }
    if (link.kind === "online") {
      const hub = link.hub ?? c.root ?? "(the hub)";
      return out(`root ${hub} online (this machine's daemon is connected to it)`, { root: hub, online: true, via: "daemon" });
    }
    if (link.kind === "self" || link.kind === "local") {
      const detail = `${rootCheck(link).detail}${own ? "" : link.kind === "self" ? " (its daemon is not running; cafe daemon start)" : ""}`;
      return out(detail, { hub: link.kind === "self" ? "self" : "none", ok: true, detail });
    }
    const configured = (own?.root ?? c.root) || undefined;
    const address = configured ? parseSavedRootAddress(configured) : undefined;
    if (own?.rootConfigError || (configured && !address)) {
      throw new CliError("bad_config", `config.yml: ${ROOT_ADDRESS_REQUIREMENT}\nnext: ${ROOT_ADDRESS_NEXT}`);
    }
    if (!address) {
      // An encrypted child may know its hub only by the pinned Host ID: its daemon finds the address.
      throw new PlainCliError(own ? "root_unreachable" : "daemon_stopped", own
        ? `${rootCheck(link).detail}; this machine knows its hub only by Host ID ${tls.rootHostId ?? "(unknown)"}\nnext: cafe doctor`
        : `this Home's daemon is not running, and its hub is known only by Host ID ${tls.rootHostId ?? "(unknown)"}; the daemon finds its address\nnext: cafe daemon start, then cafe root test`);
    }
    try {
      // A TLS Root is reached over https; the CA is applied so the probe verifies rather than skips.
      let ca: string | undefined;
      if (tls.mode === "tls" && tls.caFingerprint) {
        const caPath = tls.ca ?? join(cafeHome(), "tls", "ca.crt");
        if (existsSync(caPath)) trustCaForClient((ca = readFileSync(caPath, "utf8")));
      }
      // The daemon's own rule for a Root address (resolveDaemonUrl): a main address is upgraded by
      // asking that machine for its TLS port. The daemon may save the hub's main address as `root`.
      const target = tls.mode === "tls" ? await tlsAddressOf(address, { ca }) : address;
      const res = await fetch(`${daemonHttpUrl(target, { tls: tls.mode === "tls" })}/api/health`, {
        headers: { authorization: `Bearer ${c.token}` },
        signal: AbortSignal.timeout(2000),
      });
      if (res.status === 401) throw new PlainCliError("unauthorized", `root ${address}: unauthorized: the token differs from the Root's\nnext: compare cafe config get token on both machines`);
      if (!res.ok) throw new PlainCliError("root_unreachable", `root ${address}: HTTP ${res.status}`);
      const info: any = await res.json();
      out(`root ${address} online (${info.host}${info.isRoot ? ", root" : ""}${info.version ? `, cafe ${info.version}` : ""})`, info);
    } catch (err) {
      if (err instanceof PlainCliError) throw err;
      // Round 164: undici's "fetch failed" hid whether the Root is stopped, asleep or unreachable.
      const why = describeFetchError(err, address);
      const next = why.code === "ECONNREFUSED" ? "\nnext: the Root machine is reachable, but no cafe daemon listens on that port: start it there (cafe daemon start); `cafe root show` on the Root prints the address to use"
        : why.code === "ETIMEDOUT" || why.code === "EHOSTUNREACH" || why.code === "ENETUNREACH" ? "\nnext: check that the Root machine is on, awake and on a network this machine can reach"
        : "";
      throw new PlainCliError("root_unreachable", `root ${address}: ${why.error}${next}`);
    }
  });
}
