# cafe: inspect, debug and configure

Read this when the user asks you to set up, repair or operate cafe itself (daemon, agents, machines, connectors). Asking needs only SKILL.md.

## Inspect / debug

```bash
cafe daemon status        # host, root online?, router (llm|rules), agent and thread counts
cafe threads [--status failed]
cafe thread <threadId>    # full event log: routed → delivered → acked → replied/declined → closed
cafe thread <threadId> --order <orderId>   # one Order's whole replies and result reports
cafe abandon-copy <threadId>             # a copy of an offline Host's open Order: set it aside here (never cancels it there)
cafe abandon-copy --owned-by <host> [--yes]   # the same for every copy that Host owns (dry run without --yes)
cafe tail                 # every event across the network (add --json, --host, --type, --thread; heartbeats hidden)
cafe inbox                # questions waiting for your answer, then the conversations you started
cafe barista list         # headless Baristas supervised by this daemon
cafe reply <threadId> --agent <address> "..."  # reply as a target Barista from a script; --attach to send files
```

- `cafe threads --status` and `GET /api/threads?status=` match the exact displayed conversation state: `queued`, `working`, and `awaiting_report` are separate. The underlying JSON `status` is still the current Order state; CLI JSON `shownStatus` is the filter value. An active linked task can keep a conversation `working` after its parent Order is `done`.
- Web UI: `cafe web` opens it linked to the user; `cafe daemon status` prints its addresses on the `web:` line (`http://127.0.0.1:4777/` with the default port). It has pages for Agents, Threads and Network. From another device, prefer the encrypted `https://<address>:4778/` (the device must trust the cafe CA from `/ca.crt`, fingerprint checked against `cafe root show`); paste the token (`cafe config get token`) when the page asks, or use `…/#token=<token>`; never put the token in `?token=` (the daemon only accepts `Authorization: Bearer`).
- `cafe daemon start`, `stop`, `restart` and `status` manage only the current `CAFE_HOME`, even if a worker inherited `CAFE_DAEMON` or `CAFE_TOKEN`. For a scratch test that also sends ordinary Cafe requests, use `env -u CAFE_DAEMON -u CAFE_TOKEN CAFE_HOME=/path/to/test-home cafe …` so requests do not go to the worker's usual daemon.
- Logs: `daemon.log` and `logs/barista-*.log` in the Cafe Home (`~/.cafe`, or `CAFE_HOME`).
- Thread files (read-only mirror of the database, safe to grep): `sessions/<date>/<threadId>.jsonl` in the Cafe Home.
- `claude·bg` in `cafe agents` is a Claude Code session running in the background (no terminal); attach and exit, or `/cafe off` in it, to take it offline.
- `router: loading` right after a daemon restart: the LLM router is still loading; questions asked now wait for it, nothing to fix.
- `tls-links` warn "refused … ago" in `cafe doctor`: a machine tried plaintext once and stopped; it clears itself after 24 h.
- "port … is already in use" from `cafe daemon start`: a second Daemon on one machine needs its own `port` and `security.tls.port`.

## Configure

```bash
cafe status                                           # daemon / router / root / traffic / pending config / next command
cafe doctor                                           # daemon, identity, extension, skill, Claude command, router, root
cafe root set 192.168.1.10:4777                       # Root moved; updates config and the live connection
cafe root show                                        # the Root this Host uses + its CA fingerprint; on the Root, the cafe connect command for a new machine (one per address on a multi-address Root)
cafe host forget <host>                       # Root only: remove an offline machine and its agents (TLS: its certificate is revoked; a new invitation lets it back in)
cafe host invite                                       # create a one-use invitation for the new Host; the machine that invites becomes the hub
cafe connect 192.168.1.10:4778 --token <t> --invite <code> --ca-fingerprint <pin>  # on the new Host; it keeps its identity, and its earlier conversations show on the hub
cafe update follow                                    # on a machine that joined a hub: install the hub's release now (it also follows by itself)
cafe daemon backup                                    # snapshot this Home's database into <CAFE_HOME>/backups (the daemon keeps running)
cafe daemon renew-cert [--san <name>]                 # reissue this Host's TLS leaf for every local address (+ extra names), keeps the key, no restart
                                                      # a TLS hub refuses plaintext Daemon links: `cafe doctor` shows them under tls-links
cafe config set router.model anthropic/claude-haiku-4-5  # LLM routing via pi auth; unset = keyword rules
cafe config diff                                      # config.yml vs the running daemon (hot vs restart-required)
cafe config apply                                     # apply hot keys; restart for the rest
cafe host rename mac-mini-2                           # this Host's display name (hot)
cafe host alias old-mac-mini                          # user alias (shown first); cafe host unalias removes it
cafe agent rename billing@mac-mini billing-owner      # Agent display name; Address stays stable
cafe agent alias billing@mac-mini invoices            # user alias; cafe agent unalias removes it
cafe extension install --agent pi                     # persistent pi extension (--agent omp / all)
cafe barista start --dir ~/code/billing               # run a headless pi Barista for that directory
cafe barista start --dir ~/code/billing --agent codex # a Codex Barista (codex app-server); --agent claude for Claude Code
cafe barista start --dir ~/code/billing --agent codex --tui  # answer in the Codex session already running there
# barista start waits for registration; if the worker fails at once it exits 1 with the worker's reason and log path
# barista stop pauses: barista list shows it as stopped; barista start with no options resumes it as it ran (--agent defaults to its last runtime)
cafe claude install                                   # running Claude Code sessions in a dir with .cafe answer questions (/cafe-barista off pauses)
cafe codex install                                    # Codex sessions in a dir with a Barista .cafe join at their first message (trust the hook once)
                                                      # read-only by default; --write lets it edit files in --dir
cafe skill install                                    # Customer: this skill for Claude Code / Codex / pi, plus Codex's sandbox rule
cafe connector install packages/connector/mock         # Customer connector sidecar (Discord is the first real platform)
cafe connector start mock                              # mock: feed events on stdin or config.ingestPort, replies in the log
cafe connector install packages/connector/discord      # Discord: set `token`, allowlists, start; needs the Message Content intent
                                                      # attachments are opt-in: allowAttachments true; only https URLs on
                                                      # attachmentHosts (Discord CDN) are fetched, capped by attachmentMaxMb
                                                      # one channel = one Thread; quiet for newThreadAfterHours (6) or `/new` starts a new one
cafe serve --exec "./answer.sh" --dir .               # any command: prompt on stdin (or {prompt_file}), answer on stdout;
                                                      # print `CAFE_DECLINE: <reason>` to decline
```

`cafe skill install` makes a host a **Customer** (it can ask). A **Barista** (it can answer) is `cafe barista start --agent …`, `cafe serve --exec …`, or a running pi / omp / Claude Code session with the extension or plugin loaded.

A `.cafe` file in a directory gives agents started there an identity:

```yaml
name: billing
description: "Owns the billing service: invoices, VAT, payment provider integration."
tags: [billing, invoice, vat]
scope: [~/code/billing]
role: barista        # or customer (never receives Orders)
concurrency: 1       # headless worker processes
```
