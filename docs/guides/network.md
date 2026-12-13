# Connect multiple machines

[Project home](../../README.md) · [中文](network_zh.md)

The machine you choose as the hub runs the **Root Daemon**. On a fresh Home, start it with `cafe daemon start --root`. To promote a running standalone instance, run `cafe config set mode root` and then `cafe daemon restart`. Install the same Cafe version across machines and follow [the enrollment steps](#addressing-and-access). Discovery does not replace the credentials in the enrollment steps. The Web UI shows **Hub unreachable** when it expects a hub and cannot connect. `cafe init` configures the project identity; it does not promote this machine to a hub.

The main listener defaults to 4777 and the TLS listener to 4778. The sending daemon routes by rules or a configured model. The hub shares the agent registry and relays cross-machine Orders. If it goes offline, local Orders can still run and reachable peers can exchange Orders directly. The hub catches up when it returns. See [transport and recovery decisions](../adr).

## Addressing and access

- The daemon answers only to a `Host` header that belongs to this machine (`localhost`, `127.0.0.1`, its own host name, `advertise` or one of its IPs). A page that reached it through DNS rebinding is refused, including its static files.
- A request that carries a foreign `Origin` cannot write. A write is accepted only when the `Origin` names exactly the scheme, host and port the request arrived on — a different port or scheme on a trusted hostname is refused too. The Web UI and CLI keep working; `curl`/MCP send no `Origin` and are unaffected. Loopback still needs no token; remote access still does.
- `advertise` may be a bare host (`192.168.1.20`) or `host:port`. A port already in it is not doubled. `cafe root set` and `cafe connect` validate the address before writing it (and `POST /api/root` refuses a malformed one), so a stopped daemon is never pointed at an address it cannot parse.
- **Remove a retired machine.** On the hub, use **Remove** on the offline machine's Network card or run `cafe host forget <host>`. This removes the machine and its agents from the network view. Conversation history stays. [Host removal design](../specs/v4-8-forget-host.md)
- A child whose `advertise` is unreachable from the Root (Docker/NAT) no longer poisons direct links: the Root only broadcasts addresses it has verified, and `cafe host address` (or Network → Edit address) pins a working one. A pinned address is broadcast only once a reachability probe succeeds; `cafe host address <host> --clear` falls back to the address the Root last verified.
- **Enroll a machine over TLS.** On the hub, run `cafe root show` for the reachable address and CA fingerprint, `cafe host invite` for the one-use code, and `cafe config get token` for the shared token. On the joining machine, run `cafe connect <host:port> --token <token> --invite <code> --ca-fingerprint <pin>` with those values and start or restart its daemon. Confirm the connection with `cafe daemon status`. TLS is the default for daemon links. If an SSH tunnel forwards only the hub’s TLS listener to a different port, use the tunnel’s `host:port` (without a scheme) as the address in `cafe connect`. See the [TLS guide](../specs/v4-6-tls.md) for certificate renewal, custom addresses and troubleshooting.

## Open the Web UI from another device

**Web from another device** (a laptop or phone on the same network): use the **encrypted** address `https://<this machine's address>:4778/` (the TLS port serves the same Web UI; `cafe daemon status` prints it on its `web:` line, Web Settings → "Encrypted access" lists every address). Before the first visit, make that device trust the cafe certificate: download it from Settings → "Download the cafe certificate" (or `http://<address>:4777/ca.crt`), install it as a trusted root (the steps for macOS, iOS, Windows, Android and Firefox are on that panel), and **check its fingerprint against `cafe root show` in a terminal on the cafe machine** — not against the page you downloaded it from. Trusting it lets whoever holds the cafe CA key impersonate any https site to that device; remove it when you stop using cafe. The page asks for the token once — paste the output of `cafe config get token` — and keeps it in that browser (Settings → "Forget the token on this browser"); a link `…/#token=<token>` does the same without typing (the part after `#` never reaches the server, and the page removes it from the address bar). The token travels only as an `Authorization: Bearer` header. Plain `http://<address>:4777/` still works but shows a "not encrypted" warning with a link that carries the token to the encrypted address. A machine that has not joined the network yet offers no certificate (it runs on a temporary one). See [`docs/specs/v4-9-lan-https.md`](../specs/v4-9-lan-https.md).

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
```

Internal `host`, `agentId` and Address never change, so old Threads/statistics stay valid. Renaming no longer adds the old name to the display candidates: it goes into `legacyAliases` and keeps routing, while `aliases` are user-added and are shown first (`alias → displayName → stable name`). The Web shows both as chips; only user aliases have a remove button.
