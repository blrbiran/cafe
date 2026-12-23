# Connect multiple machines

[Project home](../../README.md) · [中文](network_zh.md)

The machine where you create the first invitation (`cafe host invite`) becomes the hub, the **Root Daemon**: the command saves the role in `config.yml`, restarts this machine's daemon when needed, and says so on its first line. A machine that already joined another network is not turned into a second hub; the command tells you which machine to invite from. Scripted setups can still use `cafe daemon start --root` (a running daemon is restarted as the hub). Install the same Cafe version across machines once (from then on, a machine that joined over an encrypted network follows its hub by itself) and follow [the enrollment steps](#addressing-and-access). Discovery does not replace the credentials in the enrollment steps. The Web UI shows **Hub unreachable** when it expects a hub and cannot connect. `cafe init` configures the project identity; it does not promote this machine to a hub.

The main listener defaults to 4777 and the TLS listener to 4778. The sending daemon routes by rules or a configured model. The hub shares the agent registry and relays cross-machine Orders. If it goes offline, local Orders can still run and reachable peers can exchange Orders directly. The hub catches up when it returns. See [transport and recovery decisions](../adr).

## Ask a workstation from your laptop

**Machine A** is the laptop where you ask. **Machine B** is the workstation that hosts the repo, the Hub, and the answering agent.

Use fresh Cafe Homes on both machines (a Cafe Home is the directory cafe keeps its state in: `~/.cafe`, or the path in `CAFE_HOME`). Install the same Cafe on both (`npm install -g @blrbiran/cafe`) and check that `cafe --version` prints the same version, 0.2.0 or later: machines on different versions cannot connect, and the one-use invitation below needs 0.2.0.

<!-- until-published -->
> **0.2.0 is not on npm yet.** Until it is, `npm install -g @blrbiran/cafe` installs 0.1.5, which cannot follow this guide: install from source on both machines ([CONTRIBUTING.md](../../CONTRIBUTING.md)).
<!-- /until-published -->

### Machine B · Start the Hub and agent

With a signed-in Codex CLI, run these commands from a repo with no `.cafe` file.

```bash
cafe init --yes --name project-agent --description "Answers questions about this project"
cafe daemon start
cafe barista start --agent codex
cafe root show
cafe host invite --name laptop
```

Wait for `registered as`. The first invitation says this machine became the hub. The invitation prints a runnable `cafe connect` command with the shared token, a one-use code and the CA fingerprint. Share the command privately with A. The command pins B's CA fingerprint; if the channel could be altered, read the fingerprint from `cafe root show` on B to the person at A, who checks it matches the one in the command before running it. Use a B address reachable from A. The invite usually names the TLS listener (default 4778). If you use B's main address instead (default port 4777), A also needs to reach the TLS listener.

### Machine A · Connect, ask, and follow up

Run the `cafe connect` command printed on B. It works whether or not A has used Cafe before: A keeps its own identity and history, and a running daemon is restarted into the network by the command. **A's earlier conversations then become visible on B**, like the ones it has from now on; if they should stay private, join from a separate Home (`CAFE_HOME=<empty folder>` before the command). A joins B's network on B's cafe release: when B moves to a newer release, A follows it by itself (`cafe update follow` does it at once; [upgrading](operations.md#upgrading-across-protocol-versions)).

```bash
cafe daemon start      # only if the command says so
cafe daemon status
cafe agents
```

Wait until the Root shows `(online)` in `cafe daemon status` and the workstation agent appears in `cafe agents`. Paste that agent's full address at the prompt below.

```bash
printf 'Workstation agent address: '
read -r ADDRESS
cafe ask --to "$ADDRESS" "Where do this project's tests live?"
```

The reply should name the test paths in the workstation's repo. Copy the ID from the `thread` line of the first ask. Paste it at the prompt below.

```bash
printf 'Thread ID: '
read -r THREAD_ID
cafe ask --thread "$THREAD_ID" "Which test covers follow-ups?"
```

The follow-up should show the same Thread ID and reach the agent that answered on B.

## Addressing and access

- The daemon answers only to a `Host` header that belongs to this machine (`localhost`, `127.0.0.1`, its own host name, `advertise` or one of its IPs). A page that reached it through DNS rebinding is refused, including its static files.
- A request that carries a foreign `Origin` cannot write. A write is accepted only when the `Origin` names exactly the scheme, host and port the request arrived on — a different port or scheme on a trusted hostname is refused too. The Web UI and CLI keep working; `curl` sends no `Origin` and are unaffected. Loopback still needs no token; remote access still does.
- `advertise` may be a bare host (`192.168.1.20`) or `host:port`. A port already in it is not doubled. `cafe root set` and `cafe connect` validate the address before writing it (and `POST /api/root` refuses a malformed one), so a stopped daemon is never pointed at an address it cannot parse.
- **Remove a retired machine.** On the hub, use **Remove** on the offline machine's Network card or run `cafe host forget <host>`. This removes the machine and its agents from the network view. Conversation history stays. On a TLS network (the default) the machine's certificate is revoked at the same time: its daemon cannot join the network again, and every other machine closes its links to it. The machine still knows the network token, which opens the hub's Web and API; change the token too if that matters. Removed machines are listed under **Removed machines** on the hub's Network page (and by `cafe host removed`). To let one back in, choose **Invite back** there (on the hub itself) or run `cafe host invite --replace <host>`, then run the `cafe connect … --invite <code>` command it prints on that machine (it redeems the new invitation even though the machine was enrolled before). Until then, `cafe status`, `cafe doctor` and `cafe root test` on the removed machine say that the hub refused it and what to run. On a plaintext network a removed machine that still has the token reappears when it connects. [Host removal design](../specs/v4-8-forget-host.md) · [revocation](../superpowers/specs/2026-12-18-cafe-host-revocation-design.md)
- A child whose `advertise` is unreachable from the Root (Docker/NAT) no longer poisons direct links: the Root only broadcasts addresses it has verified, and `cafe host address` (or Network → Edit address) pins a working one. A pinned address is broadcast only once a reachability probe succeeds; `cafe host address <host> --clear` falls back to the address the Root last verified.
- **What a machine is called.** A machine joins under its own host name. `cafe host invite --name <name>` also gives it a display name, which works in addresses. If the hub already has a machine with that host name, an unused machine becomes `<host>-2`; a machine that already has conversations or teams keeps its name, so the hub refuses it and says what to do. A machine removed from the network can come back with any new invitation; `--replace <host>` is for a reinstalled machine that should take over the old one's place, or a machine whose key was lost.
- **Enroll a machine over TLS.** On the hub, run `cafe root show` for the reachable address and CA fingerprint, `cafe host invite` for the one-use code, and `cafe config get token` for the shared token. On the joining machine, run `cafe connect <host:port> --token <token> --invite <code> --ca-fingerprint <pin>` with those values; a running daemon is restarted into the network, otherwise start it with `cafe daemon start`. Confirm the connection with `cafe daemon status`. TLS is the default for daemon links. If an SSH tunnel forwards only the hub’s TLS listener to a different port, use the tunnel’s `host:port` (without a scheme) as the address in `cafe connect`. See the [TLS guide](../specs/v4-6-tls.md) for certificate renewal, custom addresses and troubleshooting.

## Open the Web UI from another device

**Web from another device** (a laptop or phone on the same network): use the **encrypted** address `https://<this machine's address>:4778/` (the TLS port serves the same Web UI; `cafe daemon status` prints it on its `web:` line, Web Settings → "Encrypted access" lists every address). Before the first visit, make that device trust the cafe certificate: download it from Settings → "Download the cafe certificate" (or `http://<address>:4777/ca.crt`), install it as a trusted root (the steps for macOS, iOS, Windows, Android and Firefox are on that panel), and **check its fingerprint against `cafe root show` in a terminal on the cafe machine** — not against the page you downloaded it from. Trusting it lets whoever holds the cafe CA key impersonate any https site to that device; remove it when you stop using cafe. The page asks for the token once — paste the output of `cafe config get token` — and keeps it in that browser (Settings → "Forget the token on this browser"); a link `…/#token=<token>` does the same without typing (the part after `#` never reaches the server, and the page removes it from the address bar). The token travels only as an `Authorization: Bearer` header. **Act as you from that device:** run `cafe web --link` on the cafe machine and open the printed link on the phone or laptop (it works once within 5 minutes and carries the token too). The page asks before it links; then that browser answers, cancels and stops your conversations like the terminal (and can cancel or stop any task running on that machine, including ones an agent started), and Mine lists them. Lost the device? `cafe web --unlink-all` unlinks every linked browser; each browser can also unlink itself in Settings → "This browser". Linking is per address (`127.0.0.1`, `localhost` and the https address are separate) and never happens over plain HTTP. Plain `http://<address>:4777/` still works but shows a "not encrypted" warning with a link that carries the token to the encrypted address. A machine that has not joined the network yet offers no certificate (it runs on a temporary one). See [`docs/specs/v4-9-lan-https.md`](../specs/v4-9-lan-https.md).

## Names and aliases

Renaming and aliases (routing keys and history are untouched; see [ADR-0007](../adr/0007-display-names-and-aliases.md)):

```bash
cafe host rename mac-mini-2         # this Host's display name (hot)
cafe host alias old-mac-mini        # a user alias; shown first, removable
cafe host unalias old-mac-mini      # remove a user alias (automatic old names stay routable)
cafe agent rename billing@mac-mini billing-owner   # Agent display name; Address unchanged
cafe agent alias billing@mac-mini invoices         # user alias (alias-first display)
cafe agent unalias billing@mac-mini invoices
cafe daemon rename ssh1 ssh1-docker # from the Root: rename another Daemon's display name
cafe host address ssh1 192.0.2.10:4777   # Root only: pin the address others use for a machine
cafe host address ssh1 --clear             # forget the pinned address
cafe host forget ssh9                      # Root only: remove an offline machine and its agents (Network → Remove)
cafe host removed                          # Root only: machines removed from a TLS network, and how to invite one back
```

Internal `host`, `agentId` and Address never change, so old Threads/statistics stay valid. Renaming no longer adds the old name to the display candidates: it goes into `legacyAliases` and keeps routing, while `aliases` are user-added and are shown first (`alias → displayName → stable name`). The Web shows both as chips; only user aliases have a remove button.
