/**
 * The "add another machine" text `cafe root show` prints on a Root (#18, #95). A Root on a LAN and a
 * VPN is reached at a different address from each network; only the person knows which one the other
 * machine can reach, so every candidate is printed unless `advertise` pins one.
 */
export function joinText(j: { addresses: string[]; advertised: boolean; fingerprint?: string; invitationRequired?: boolean }): { commands: string[]; text: string } {
  const invite = j.invitationRequired ? " --invite <code>" : "";
  const commands = j.addresses.map((a) => `cafe connect ${a} --token <token>${invite}${j.fingerprint ? ` --ca-fingerprint sha256:${j.fingerprint}` : ""}`);
  // #281: with TLS a join needs a one-use code, and one code = one command (§4 round 43). Printing a
  // template per address next to "<code>" read as N runnable commands for one code. The person is on
  // the Root already, so point at the one step that prints the real command, and list the addresses.
  // `commands` keeps its shape for `--json` (join / joinCommands).
  if (j.invitationRequired) {
    const lines = [
      "to add another machine, run `cafe host invite` on this Root: it prints one command, ready to run there (the token and a one-use code filled in).",
    ];
    if (j.addresses.length > 1) {
      lines.push(`  this Root has ${j.addresses.length} addresses: ${j.addresses.join(", ")}; the invite uses the first, and names the others for a machine that cannot reach it.`);
      lines.push("  (to offer only one address: cafe config set advertise <address>, then cafe daemon restart)");
    } else if (j.addresses[0]) {
      lines.push(`  address: ${j.addresses[0]}`);
    }
    return { commands, text: lines.join("\n") };
  }
  // #247: the ready-to-run form (real token, fresh invite, the first address carrying it) comes from
  // `cafe host invite`; this text is the shape, so it says where the runnable one is.
  const token = "  (<token>: run `cafe config get token` on this Root)" +
    (j.invitationRequired ? "\n  (<code>: run `cafe host invite` on this Root — it prints this command ready to run, with the token and a fresh one-use code)" : "");
  if (commands.length <= 1) return { commands, text: `to add another machine, run there:\n  ${commands[0] ?? ""}\n${token}` };
  const text = [
    `to add another machine, run there (this Root has ${commands.length} addresses; use the one that machine can reach):`,
    ...commands.map((c) => `  ${c}`),
    token,
    "  (to offer only one address: cafe config set advertise <address>, then cafe daemon restart)",
  ].join("\n");
  return { commands, text };
}

/**
 * #247: what `cafe host invite` prints. The person is on the Root and holds the token already, so the
 * command runs as-is. One one-use code exists, so there is one command (the first, recommended
 * address); the other addresses are listed for a machine that cannot reach it.
 */
export function inviteText(i: { name?: string; replaceHost?: string; expiresAt: number; command: string; otherAddresses: string[] }, now = Date.now()): string {
  // Round 166: a bare clock time had no date; say how long it lasts, then when.
  const minutes = Math.max(1, Math.round((i.expiresAt - now) / 60_000));
  const at = new Date(i.expiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const lines = [
    `Invitation ${i.replaceHost ? `to let ${i.replaceHost} back in` : i.name ? `for a machine to be called ${i.name}` : "for another machine"} (one use; expires in ${minutes} minute${minutes === 1 ? "" : "s"}, at ${at})`,
    "run this on that machine:",
    `  ${i.command}`,
  ];
  // §4 (round 43): one one-use invite = one command. Other addresses are named, not repeated as commands.
  if (i.otherAddresses.length) lines.push(`if that machine cannot reach this address, change it in the command to one of: ${i.otherAddresses.join(", ")}`);
  lines.push("a cafe already running there reconnects by itself, and that machine's earlier conversations will also show on this hub; if cafe is not running there, start it with cafe daemon start. The code is shown once and stored only as a digest on this Root.");
  return lines.join("\n");
}
