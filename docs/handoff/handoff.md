# cafe — handoff

Read this document first if you are taking over cafe. It records what exists, why it is that way, how to run and test it, what is waiting on the user, and the traps already found. Vocabulary is in [`GLOSSARY.md`](../../GLOSSARY.md). Architecture decisions are in [`docs/adr/`](../adr/). Feature specs are in [`docs/specs/`](../specs/). See §5 first for the newest batch. Usage is in [`README.md`](../../README.md) and [`skills/cafe/SKILL.md`](../../skills/cafe/SKILL.md).

> Start with the newest entry in §5 and the operational notes in §8. Run `git status --short --branch` and `git log --oneline -5` to establish the checkout and recent commits. Run `cafe daemon status` separately to check the process that is serving requests.

## 1. What cafe is

cafe is an agent network. A message (an **Order**) is routed to the agent or agents best placed to answer it (**Baristas**). The design borrows from DNS.

- Each machine (**Host**) runs one **Daemon**. One of them is the **Root Daemon**, shown as "中心节点 / Hub" in the UI.
- The Root holds the authoritative **Registry** of all agents and replicates it to every Daemon.
- The Daemon where an Order starts makes the **Routing Decision**:
  - When `router.model` is set, a pi-SDK LLM decides; otherwise keyword rules decide (CJK text is split into bigrams).
  - Recent declines are a **weak hint** (`router.learn`, default on): they only reorder Baristas that tie on the description. See `docs/specs/v2-1-routing-hints.md`.
  - With no clear owner, the rules and LLM routers ask at most **3 candidates (top-k)**, not everyone; a question with two separable owners is multicast. `cafe ask --broadcast` (Web "ask everyone") is the only path to a full broadcast. A multicast/broadcast Thread closes `graceMs` (default 2 s) after the first final answer and marks silent targets **skipped** (`order.declined` + `unavailable`). Rules stem English plurals and weight action/specific words (`README` → docs). See `docs/specs/v4-4-routing-accuracy.md`.
  - An explicit address skips routing (`--to`). A **Follow-up** goes to whoever already answered in that Thread.
- While the Root is online, every Order goes through it (ADR-0001), so the Root's web UI shows all traffic. **While the Root is offline, cross-host Orders go over a direct Daemon-to-Daemon link** and are backfilled to the Root when it returns (ADR-0004).
- On a LAN a Daemon without `root` finds the Root over mDNS. `cafe daemon install` gives autostart (launchd / systemd --user).
- Daemons exchange their cafe version in `initialize`: a different `PROTOCOL_VERSION` (2 since Round 94, #319 v10 B1) is refused with `protocol_mismatch` and an upgrade hint; a different cafe version on the same protocol only warns (`cafe daemon status`, Network page). `/api/health` reports `protocolVersion`; the CLI checks it once before a write and the MCP server before each ask (this replaced the per-feature checks for `teams`/`channels`/`escalate`/`collect`/`team-sessions`; `requireFeature` stays for `caller-auth-v1`). `cafe update` refuses a release on another protocol and prints the manual upgrade steps (README, "Upgrading to protocol 2"). Published as the npm package `@blrbiran/cafe` (command `cafe`).
- **Transport security (v4-6 #61).** `security.mode: tls` is the default. A Root generates a CA once (`~/.cafe/tls/ca.crt` + `ca.key` 0600) and each Daemon presents a leaf signed by it on `security.tls.port` (default **4778**); plaintext **4777** keeps serving the Web UI and loopback. Verification is fail-closed (no plaintext fallback); the CA fingerprint is the trust anchor, and every Daemon link checks the **exact SAN** plus the per-peer **Host ID + key fingerprint binding recorded at enrolment** (`linkOptions`). The address-keyed leaf TOFU pin (`security.tls.pins`, `cafe host pin`, `/api/tls/pins`) was removed in Round 94 (#319 v10 B2); an old config.yml still loads and the key is ignored; **`root:` is the Root's main address** — a child learns the TLS port from public `GET /api/tls`, does not dial the Root at all until it has joined (enrolment retries 5 s→5 min), and on a TLS network every Daemon address is `wss://<host>:<tls port>` (v4-6 §10.3); `caFingerprint` authenticates the trust anchor at enrolment (TOFU, `cafe connect --ca-fingerprint`). `cafe root show` prints the fingerprint; `cafe daemon renew-cert` reissues a leaf on demand, and a leaf is also renewed automatically before expiry (inside 21 days, checked every 5 min while running, which also reissues when a local address is missing from the SAN — #91).
- Ways to be a Barista: pi with the cafe extension (TUI or headless `pi --mode rpc`, supervised by the Daemon); the same extension inside **oh-my-pi** (`--agent omp`); **native Codex / Claude Code** (`cafe barista start --agent codex|claude`, a **Bridge** process supervised by the Daemon, read-only by default, follow-ups continue the same Codex thread / Claude session; ADR-0005); `cafe serve --exec/--preset claude|codex` for any prompt-in / answer-out command (no session); **a running Claude Code session** (the cafe Claude Code plugin, a mod, installed with `cafe claude install`; ADR-0006; the plugin's `/cafe-barista off|on` pauses/resumes, while `/cafe` is the Customer command) and **a running Codex session** (`cafe barista start --agent codex --tui`, Orders go into the session's queue; ADR-0006).
- Ways to be a Customer: any agent, the `cafe` CLI plus the cafe skill (`cafe skill install` also writes Codex's sandbox rule; **`cafe mcp` was retired in Round 160 and removed in Round 161**), the web UI, or **`cafe connector`** (out-of-process platform connectors; the SDK, supervisor and a mock connector are implemented, Discord is the first real platform).
- First use: `cafe init` writes a commented `.cafe` (interactive or `--yes --name …`), `cafe extension install` puts the extension into pi's settings and links it with omp, `cafe doctor` checks daemon / identity / extension / skill / router / root and prints the next command. `cafe config get` prints `(not set)` for unset known keys and fails for unknown ones.
- Display names: `cafe host rename|alias`, `cafe agent rename|alias`, `cafe daemon rename` (Root). Internal `host` / `agentId` / Address never change; old names become aliases (ADR-0007). `knownDaemons` is written only after the Root can reach the child (prevents Docker-internal IPs).
- Routing control: `cafe router models|set|status|apply`; `router.model` can be switched and cleared on a running daemon, unknown models are rejected and rolled back. `router.timeoutMs` (10 s) and `router.concurrency` (2) bound the LLM. `cafe daemon restart` applies restart-required config; `cafe config set` says whether a change was applied or needs a restart.
- A Thread holds several turns. A Barista can decline ("不归我管"). Operational declines carry `unavailable` and do not count against a topic. Heartbeats renew the liveness lease. A unicast Order also has a 10-minute default deadline, which an explicit `deadlineMs` can override. See §5 for CLI wait and cancellation behavior.
- **Attachments (v4-1 phases 1 and 2)** support Orders and replies across Hosts. Blobs live under `CAFE_HOME/artifacts/<threadId>/`. Use `cafe ask --attach`, `cafe reply --attach`, `cafe thread --download`, or the Web composer. Bridge/serve replies can declare files with `CAFE_ATTACH:`. Reply pulls can retry when the Customer comes back online. Limits are `attachments.maxMb|threadMaxMb|maxCount` (25/100/10). **Pass only local paths to a Barista.** See [`v4-1-attachments.md`](../specs/v4-1-attachments.md).
- **Provenance**: an Order records `origin: human | agent` and, for relays, `via: { id?, address, name? }`. Web sends `human`; the CLI defaults to `agent` inside Codex/Claude Code (`callerDefaults`, Round 160) and `human` elsewhere, with `--origin`/`--via` overriding; a registered Agent asking over RPC is `agent` automatically. The Thread title stays on the **first** question; `summaryTurn` no longer follows follow-ups. Threads created before this batch have no `origin`/`via` (the UI shows nothing).

## 2. Code map

npm workspaces, TypeScript run directly by Node ≥ 22.18 (type stripping, no build step except for the web UI).

| Path | What it does |
|---|---|
| `packages/protocol/src/index.ts` | zod wire types: Order (`origin`, `via` provenance, `attachments`), `Attachment` (metadata + origin `host`), ThreadEvent, ThreadMeta (`origin`, `via`, `summaryTurn`, `attachments`), AgentRecord (`displayName`, `aliases`), DaemonRecord (`hostId`, `displayName`, `aliases`), RoutingDecision (`demoted`, `llmError`), RoutingHint, ClientKind (`agent/daemon/ui/peer`), the method list (incl. `agent/session/get|set`, `agent/rename`, `host/identity`) |
| `packages/protocol/src/peer.ts` | Symmetric RPC over a socket (codex app-server style, no `jsonrpc` field) |
| `packages/protocol/src/version.ts` | Dependency-free `PROTOCOL_VERSION`, `DEFAULT_PORT`, `onlineVersions()` — the web UI imports only this (`@cafe/protocol/version`), never the zod index |
| `packages/protocol/src/client.ts` | `CafeClient`: register (resumes agentId), `onOrder` (delivered attachments carry the local `path`), `onCancel`, `ask`, `keepAlive`, `decline(reason, {unavailable})`, `getSession` / `setSession`, `recentEvents(threadId?)` (last 500 events, so a listener attached after a fast thread closed can still read it); reconnect handles `error` and `close`, waits at most 5 s for a local daemon, 30 s for a remote one |
| `packages/daemon/src/daemon.ts` | Core: Root/child modes, Registry replication, Order lifecycle, follow-ups, `recover()` (only unfinished threads), Root relay/fan-out, routing hints (record/compute/push), direct links + backfill, display names/aliases + remote rename + **name-conflict checks**, `knownDaemons` reachability probe, `testHost` / `reconnectHost` (Web Network actions), prune/search, **`summaryMeta()` (clips replies/declines for list/snapshot payloads), paged `thread()`**, **attachments (stage → commit to Thread → cross-host pull → download proxy), `runtimeConfig().pending`, `doctor()`** |
| `packages/daemon/src/hints.ts` | Tokenizer (CJK bigrams), order keywords, time-decayed decline topics, penalty (< 1) |
| `packages/daemon/src/router.ts` | `RulesRouter`, `LlmRouter` (weak hints, 10 s timeout, single-candidate short circuit, concurrency gate, `confidence`/`whyNot`/`fanout` observability), `piComplete()` (reuses one ResourceLoader, aborts on timeout), `listRouterModels()` |
| `packages/daemon/src/routing-stats.ts` | Pure aggregate over recent `ThreadMeta`: unicast/multicast/broadcast counts, average fan-out, first-reply and close latency; `formatRoutingStats()` for `cafe stats` |
| `packages/daemon/src/discovery.ts` | mDNS advertise (Root) / discover (`multicast-dns`) |
| `packages/daemon/src/order-facts.ts` | Round 83: the named journal-fact queries the daemon asks (`OrderFacts`), with a scan implementation and a projection-backed one that reads at recorded byte offsets. |
| `packages/daemon/src/order-projection.ts` | Round 83: the pure fold from one journal event to the derived `order_facts` / `order_deliveries` rows. Shared by the live append path and `rebuildOrderProjection`. |
| `packages/daemon/src/domain/order-core.ts` | Round 87: the one Order delivery state machine. `reduceOrder(state, input, ctx) -> {state, effects}` is shared by the live path and restart replay; inputs are events, timer expiries, commands and `resume`; effects are emit/close/dispatch/probe/leases/clear. Pure (protocol imports only, enforced by `architecture-boundaries`). |
| `packages/daemon/src/net/addresses.ts` | Round 88: `joinCommandsFor`, `joinAddresses`, `lanAddress`, `hostWithPort`, `bareHost`, `advertisedAddress`, `assertDaemonAddress`. Pure rules; moved out of `daemon.ts`. |
| `packages/daemon/src/artifacts.ts` | Round 88: attachment staging/commit, blob read, cross-Host pull, the pull-later queue with its bounded retry, staged cleanup and orphan GC. Injected: log, origin URL, stopping flag. |
| `packages/daemon/src/mirrors.ts` | Round 88: v4-20 copies of another Host's open Order — hostSeen bookkeeping, set-aside marks, the derived `mirrorOf` judgement. Owner-state/forgotten/staleness are injected. |
| `packages/daemon/src/store.ts` | SQLite: thread metadata, registry cache (upsert instead of delete+insert), `agent_events` (+ `identity`, `tokens`), `agent_sessions`, **`artifacts` (blob metadata; blob paths are derived)**, `kv`. **Round 85: `events` is the single read model** (named fact columns + indexes; `event-columns.ts` is the only mapping) and JSONL is an export after the commit. **Round 86: `events.origin_host`/`origin_seq` + `replication_cursor`** give every event a replication position; JSONL/import are the only code that reads a file. Thread contents are JSONL under `~/.cafe/sessions/<date>/` (ADR-0003) |
| `packages/daemon/src/store/` | Round 90–92: `Store` (`store.ts`) is the composition root and the only place that opens a transaction (`tx()`); domains issue statements only: `hosts.ts`, `artifacts.ts`, `agents.ts`, `threads.ts` (rows, channel counters, participants, follow-up cursor), `replication.ts`, `principals.ts`, `inbox.ts`, `search.ts`; `core.ts` holds the shared decoders and the bounded statement cache. Callers use `store.<domain>.*` |
| `packages/daemon/src/services/` | Round 92: Daemon services that own their state, with explicit per-call deps: `routing-hints.ts` (`daemon.hints`), `observer-digest.ts` (`daemon.digests`), `retention.ts` (`daemon.retention`: search, backfills, prune timer), `roster-cas.ts` (`daemon.rosterCas`: child-side roster CAS). May not import daemon/server/store |
| `packages/daemon/src/teams/resolution.ts`, `teams/write-scope.ts`, `proc/runtime-probe.ts`, `proc/process-group.ts` | Round 92: pure modules split from `daemon.ts`/`supervisor.ts` — team-name resolution over a `TeamView` snapshot; member write-scope geometry; the read-only runtime probe; verified process-group kill |
| `packages/cli/src/main.ts`, `context.ts`, `groups/` | Round 92: `main.ts` (≈120 lines) builds the program and calls `register*` from `groups/*.ts` in the original order (pinned by `tests/cli-command-tree.test.ts`); `context.ts` holds the shared helpers; the entry path is injected with `initEntry` (never compute `MAIN` elsewhere) |
| `packages/daemon/src/journal-import.ts` | Round 85/86: the only code that reads a `.jsonl`. Strict/tolerant line parsing with bounded pages (`readJournalFile`), `prefixHash`/`statSignature` for "is this file still ours", and `journalIoStats` — the deterministic counters the append-cost gate asserts on. |
| `packages/daemon/src/tls/` | v4-6 TLS: `certs.ts` (forge CA + RSA leaf, SANs, fingerprint), `trust.ts` (CA-fingerprint enrolment policy, `readTlsConfig`), `store.ts` (`CAFE_HOME/tls/` paths, `ensureCa/Leaf`, `readLeaf/writeLeaf`), `bootstrap.ts` (`bootstrapCa`, `fetchRootCa`, `fetchLeafFromRoot`, `trustCaForClient`) |
| `packages/daemon/src/summary.ts` | Faithful list titles: word/sentence-boundary truncation with `…` |
| `packages/daemon/src/server.ts` | Two listeners sharing one handler: plaintext **4777** (HTTP API, `/ws`, static web UI) and optional TLS **4778** (`security.mode: tls`, `SNICallback` hot renew). `/api/tls` (CA + fingerprint + `web` encrypted addresses, public), **`/ca.crt` (installable CA, v4-9)**, `/api/tls/leaf` (Root issues a child leaf), `/api/tls/renew`. `?token=` is gone — Authorization: Bearer only. New: `/api/host`, `/api/hosts/rename`, **`/api/hosts/test`, `/api/hosts/reconnect`**, `/api/agents/rename`, `/api/router/models`, `POST /api/router`, `POST /api/baristas` (start), `GET /api/settings` (root + masked token), **`GET /api/config` (running config + `pending`, no token; for `cafe config diff`), `GET /api/doctor`**, **`POST /api/artifacts` (streaming upload) and `GET /api/artifacts/:id` (local file or origin proxy)**, `GET /api/events` (SSE with `id:` lines and `Last-Event-ID` replay from a 500-event ring), **`GET /api/events/history?after=` (JSON backfill for the WebSocket reconnect)**, structured `/api/reload` (`ok/router/model/error`), **`/api/snapshot` summary threads (replies/declines clipped) and `webStale`**, **paged `/api/threads/:id?limit=&before=` and SSE `?after=`** |
| `packages/daemon/src/events.ts` | Global event filters for `GET /api/events` / `cafe tail` (host, type, thread, heartbeats hidden by default); `replayAfter()` for SSE resume |
| `scripts/router-eval.ts` | `npm run routing:eval`: offline rules eval over 53 labelled cases (`tests/routing-fixtures.ts`); `--model provider/model [--repeat N] [--json] [--out file]` for a real-model sample (costs money, never in `npm test`) |
| `packages/daemon/src/supervisor.ts`, `proc/` | Headless workers under a guard that dies with the Daemon; per-Barista `bin` (pi / omp) or `agent` (codex / claude → `node <defaultCliBin()> barista run`), `access`, `model`, `tui` + `thread` (codex only; one worker whatever the concurrency) |
| `packages/daemon/src/index.ts` | `runDaemon()`, lock, discovery start/stop |
| `packages/cli/src/main.ts` | The `cafe` command. New: `init`, `doctor`, `extension install|status|uninstall`, `router models|set|status|apply`, `host rename|alias`, `agent rename|alias`, `daemon rename|restart`, `connect`, `root test`, `tail`, **`config diff|apply`**, **`commands status|install|uninstall`**, **`ask --attach`, `thread --download`**; help has a Quick start; unknown commands fail even with `--help` |
| `packages/cli/src/commands.ts` | Slash-command entry points: `cafe commands status` (pi/omp extension, Claude plugin + `/cafe-ask`, Codex `$cafe`), installs `~/.claude/commands/cafe-ask.md` with a marker, refuses to overwrite a person's file unless `--force`, uninstall only removes its own file |
| `packages/cli/src/init.ts`, `doctor.ts`, `extension.ts`, `errors.ts` | Guided `.cafe` creation; health checks; pi/omp extension install/status; daemon API error formatting |
| `packages/cli/src/service.ts` | launchd plist / systemd unit generation and (un)install; `servicePath()` drops transient PATH entries; `startOrRunDaemon` holds the job lock through the start decision and spawn. |
| `packages/cli/src/service-job.ts` | OS job lock and four-state readback. Linux `ExecStart` and `Environment` use typed D-Bus properties. Unknown jobs refuse managed mutation and detached startup, with the established no-user-bus exception. |
| `scripts/perf-tls.ts` | `npm run perf:tls`: TLS vs plaintext round trip / new connection on one scratch Root (report, not a gate; #61) |
| `scripts/build-release.mjs` | esbuild → `release/` (publishable package `@blrbiran/cafe`), see `docs/specs/v2-7-publishing.md` |
| `scripts/test-release.mjs` | `npm run test:release`: pack, install into a temp prefix, smoke-test the installed `cafe` (no model; includes a supervised Codex Barista on the fake app-server). Run before every publish |
| `scripts/sim-hosts.sh` | Three local Daemons (Root + 2 children) running the section 6 failure cases without a model; run before a real multi-machine test |
| `packages/cli/src/serve.ts` | `cafe serve`; `buildPrompt` / `buildFollowup` / `DECLINE_MARKER` are shared with the Bridges |
| `packages/cli/src/connector.ts` | `cafe connector install|list|status|start|stop|restart|logs|config|remove`: manifest check, copy + SDK symlinks, detached process with `CAFE_CONNECTOR_*` env, log tail, pid/restart state, foreign-dir removal guard |
| `packages/connector/` | `@cafe/connector` SDK (`defineConnector`, HTTP/SSE client, atomic `threads.json` / `seen-events.json` / `outbox.json`, stdout heartbeat protocol) + `mock/` connector (stdin JSON lines or local HTTP `ingestPort`) |
| `packages/cli/src/bridge/` | v3-1 Bridges: `barista.ts` (register, queue one turn at a time, cancel, decline, session mapping via the Daemon; `tui` option), `codex.ts` (`AppServer` stdio client, `CodexEngine`, `refuseServerRequest()`), `codex-tui.ts` (`CodexTuiEngine`: `thread/list` → `thread/queue/add` → poll `thread/turns/list` (summary view); one `itemsView: "full"` read when a turn fails or is interrupted; withdraw with `thread/queue/delete`; `tuiSession()` = `thread/read` originator `codex-tui`), `failure.ts` (Round 162: `stoppedReason` — the one wording for a member's failed turn; `transientError` per runtime; `codexActed`; `codexErrorKind`), `claude.ts` (`claude -p` per turn, `claudeArgs()`), `engine.ts` (types), `session-host.ts` (`cafe session-host`, hidden: the network side of a running Claude Code session; JSON lines on stdout, HTTP over a Unix socket back). Run as `cafe barista run --agent …` |
| `packages/cli/src/claude-plugin.ts` | `cafe claude install|uninstall`: writes `CAFE_HOME/claude-marketplace` (plugin copy + `cafe.json` with absolute node + cafe.js) and runs `claude plugin marketplace add` + `claude plugin install cafe@cafe-local`; `refreshClaudePlugin` keeps that copy current at every `cafe daemon run` (Round 161) |
| `packages/cli/src/codex-hook.ts`, `packages/cli/bin/codex-hook.mjs` | Round 162: `cafe codex install|uninstall` merges one fixed command (`/bin/sh '<CAFE_HOME>/codex/hook.sh'`) into `$CODEX_HOME/hooks.json` for `SessionStart`/`SessionEnd`; `hook.sh` runs the plain-Node `codex-hook.mjs` with the node/entry in `codex/hook.json`; `refreshCodexHook` at every `cafe daemon run`; the hook spawns hidden `cafe codex session <start|end>` (log `<CAFE_HOME>/codex-hook.log`) → `POST /api/codex-session` → `Supervisor.codexSession` |
| `claude-plugin/` | The cafe Claude Code plugin (not an npm workspace, not in the root tsconfig): `hooks/register.ts` (the mod: spawns `cafe session-host`, `$.prompt.submit`, matches `turn.start` by `[cafe order <id>]`, answers from `turn.complete`, `$.turn.abort`, `/cafe on|off`), `tests/register.test.ts` (`npm run test:claude-plugin`). Shipped in the release package |
| `packages/cli/src/agent-hosts.ts` | what `cafe skill install|uninstall` and doctor know about agent hosts: skill links, the managed `<codexHome>/rules/cafe.rules`, retired `cafe mcp` registrations. `caller.ts`: `callerDefaults` (origin/as/wait from `CODEX_THREAD_ID`/`CLAUDECODE`). `mcp-retired.ts`: the one-release stub |
| `packages/pi-extension/src/cafe.ts` | pi extension (entry named `cafe.ts`, not `index.ts`, so omp/pi derive the name `cafe`, #313); also runs under oh-my-pi (`isOmp()`), see below; registers the `/cafe agents|ask|status|thread|help` command (a user-owned `/cafe` wins; tools and skill still work) |
| `packages/web/` | React 19 + Vite 6 + Tailwind v4; zh/en; single store with `useSyncExternalStore`; fixed Shell, compact feed with whole-card click and 2-column list at ≥1800 (drawer closed), right detail drawer / three-pane at ≥1600, info rail at ≥1920, nav Agents sublist (open by default on desktop, remembered; agent rows open the rename/alias menu on right-click or Shift+F10 — no per-row ⋯ button, which used to fall onto a second grid line; menus close on outside click/Esc); Agent cards show the working directory and a separate 负责范围/scope row; Settings drawer (machines + remote rename, start/stop Baristas, routing, connection root/token hint, **pending config + health checks**), Live page, drawer open/close animation and click-outside close; feed has "load older" and full-text search; cards show `你`/`代问` provenance and **📎 attachment count**; **displayName shown in Network/Agents/Live/Shell; Network cards can test/reconnect/rename/copy CLI**; a banner appears when the built Web UI on disk is newer than the daemon's in-memory copy; long Threads load older events; Live backfills events after a WebSocket reconnect; snapshot 200-thread payload is clipped; **composer uploads 0–N files, Thread shows/downloads attachments**; **token from another device: `auth.ts` + `ui/TokenGate.tsx` (#97); encrypted access: `security.ts` + `ui/Security.tsx` (banner, Settings section, v4-9)** |
| `skills/cafe/SKILL.md` | Skill for Claude Code / Codex / pi; `cafe skill install` symlinks it |
| `tests/` | vitest, **1231 tests** (2026-12-01, round 43) (+6 mod tests via `npm run test:claude-plugin`): **order intake recovery (`intake-recovery.test.ts`: acked-only redelivered after restart, dispatched not; #257), playbook/skill observer parity (`playbook-skill-consistency.test.ts`; #245), CLI follow timeout and SSE stop (`cli-follow.test.ts`, `cli-follow-timeout.test.ts`; #258), delegation wake and per-child binding (`pi-extension.test.ts`; #260), digest content activity (`observer-digest.test.ts`; #261), doctor forwarding (`doctor.test.ts`; #262), CA backfill (`tls-bootstrap.test.ts`; #263), team prune (`teams-api.test.ts`; #264), process start + capabilities (`agent-process-start.test.ts`, `playbook-capabilities.test.ts`, `team-tool-features.test.ts`; #222/#200), join commands (`join-commands.test.ts`, `web-join-copy.test.ts`; #247), clarification agreement (`clarification-restart.test.ts`; #244), sidebar row link (`web-nav-agent-link.test.ts`; #259)**, **TLS transport (`tls-certs|trust|server|client|child|bootstrap|renew|cli|untrusted|lifecycle|renewal-predicate|runtime-renewal|san-coverage|peer-pin`, `security-token`)**, **per-target sub-questions (`per-target-questions`)**, **web tab icon (`web-icon`), resizable sidebar (`web-nav-width`)**, **scratch configs stay off 4778 (`scratch-configs`)**, identity/display names/aliases, legacy names and removal (`identity.test.ts`), provenance (`provenance.test.ts`), **attachments (`attachments.test.ts`: local, cross-host pull/proxy, limits, CLI upload/download)**, **daemon health endpoint (`doctor-api.test.ts`)**, **health metrics and search stats (`metrics.test.ts`)**, **heartbeat lease regression (`heartbeat.test.ts`)**, **routing observability and `/api/routing/stats` (`routing-observability.test.ts`), routing aggregates (`routing-stats.test.ts`)**, connector SDK/mock/CLI/idempotency/crash-restart (`connector.test.ts`, restart wait deflaked), Discord connector core + fake-platform end-to-end (`discord-connector.test.ts`), FTS search + prune index cleanup (`retention.test.ts`), bounded caches (`cache-bounds.test.ts`), claude install exit code + commands status (`commands.test.ts`), `knownDaemons` reachability (`known-daemons.test.ts`), router control/timeout/concurrency (`router-control.test.ts`), rules eval + hints (`routing-eval.test.ts` over `routing-fixtures.ts`, 53 strict + `EXTRA_CASES` overlap/morphology/multicast/top-k/variants/stability), rules decisions (`routing-rules.test.ts`), fan-out grace (`routing-grace.test.ts`), follow-up race (`until-closed.test.ts`), bounded metadata (`bounded.test.ts`), reply entry (`reply-entry.test.ts`), controlled update + drain (`update.test.ts`), global event filters, SSE resume and the WebSocket backfill endpoint (`events.test.ts`), config contract incl. pending and the write API (`config-contract.test.ts`), thread paging, limit validation, unknown-stream 404 and snapshot summaries (`thread-paging.test.ts`), client event buffer (`client-recent.test.ts`), CLI init/help/config/redaction/status/aliases (`cli-init.test.ts`, `cli.test.ts`), extension/doctor (`extension.test.ts`, `doctor.test.ts`), thread summaries (`thread-summary.test.ts`), `.cafe` discovery (`cafe-file.test.ts`), store tail/recovery (`store.test.ts`), service retarget (`service.test.ts`), plus session host, Codex TUI, e2e (incl. the slow-ack heartbeat regression), follow-up/recovery, pi extension (incl. `/cafe`), serve (incl. preset safety), supervisor, routing hints, direct links, discovery, retention/search, client reconnect, versions, Bridges, MCP |

**pi extension behaviour**
- Orders queue (FIFO), are acked and heartbeated on arrival, and are injected only when idle with `sendMessage({customType:"cafe-order"}, {triggerTurn, deliverAs:"followUp"})`.
- The reply is the last assistant text after that message's `message_end` and before the next human message.
- Run end: `agent_settled` on pi; on omp the `agent_end` without `willContinue` (abort read from the last assistant `stopReason`).
- System prompt: pi `systemPromptOptions.sections.cafe`; omp returns `{systemPrompt: [...]}`.
- Watchdog `CAFE_INJECT_TIMEOUT_MS` (120 s) declines as `unavailable`. Cancel drops a queued Order or `ctx.abort()`s a running one.
- Tools: `cafe_ask`, `cafe_agents`, `cafe_reply`, `cafe_decline`.

## 3. Run / verify

```bash
npm install
npm run typecheck          # use the npm script, NOT `npx tsc` (see traps)
npm test                   # vitest; baseline ~1298 tests in two projects (in-process, then process); `npx vitest run` is the same isolated run
npm run routing:eval       # offline rules eval: 67 scored cases, 3 blocked team cases, no model cost
npm run check --workspace @cafe/web && npm run build:web
npm run test:claude-plugin # claude plugin validate + claude plugin test (needs Claude Code ≥ 2.1.3xx on PATH, see traps)
npm run test:release       # only when packaging/paths changed; ~1 min, no model
node packages/cli/bin/cafe.js daemon start --root     # or `npm link --workspace @cafe/cli` then `cafe ...`
open http://127.0.0.1:4777/
```

The same gate runs in CI (`.github/workflows/ci.yml`) on every push/PR: typecheck, the full test
suite, `routing:eval` (rules only), web check + build, and `test:release`. The Claude plugin test is a
separate job that is skipped when `claude` is not on the runner. The `native-service` job (Round 164)
runs `node scripts/check-native-service.ts --real-service` on `macos-latest` and `ubuntu-latest`: the real
`cafe daemon install/stop/start/restart/uninstall` against launchd and systemd --user, judged by
launchctl/systemctl. It uses the production job name, so it refuses to run where a cafe service exists;
never run it on the user's Mac. Locally it runs in the OrbStack VM `round128-native-check`; for macOS push
a branch and use `gh workflow run ci --ref <branch>` (the workflow has `workflow_dispatch`).

Scratch home for experiments (never touch the user's `~/.cafe`); turn discovery off so it does not answer on the LAN:

```bash
export CAFE_HOME=$(mktemp -d); printf 'port: 47821\nhost: test\nmode: root\ndiscovery: false\n' > $CAFE_HOME/config.yml
```

Tests run with `CAFE_DISCOVERY=0` (vitest.config.ts); `tests/discovery.test.ts` opts back in on a private service name.

Real checks done so far: Network-page version banner checked in a browser (Root 0.1.1 + child started with version 0.1.0); pi TUI (tmux) and headless; `claude -p` via `cafe serve --preset claude`; **omp 18.17.0 real Q&A** (headless answer, follow-up to the same Barista, Order shown in omp's TUI as `☕ Order from …`; ~$0.11); **`cafe daemon install` on the user's Mac** (launchd runs the Root now; `kill -9` → relaunched, `cafe daemon stop` → stays stopped, `cafe daemon start` → kickstarts the service, the pi TUI Barista reconnects); `scripts/sim-hosts.sh` all six steps pass; the packed `@blrbiran/cafe` tarball installed into a temp prefix passes a smoke test (web, serve, headless pi with the bundled extension, skill install, LLM router from the optional dependency); web UI for the routing-hint display checked in a browser against a scripted scenario. **v3-1 (no model cost):** the real `codex app-server` (codex-cli 0.170.0) driven through `CodexEngine` with the ccloop codex-qa mock Responses model and an isolated `CODEX_HOME`: fresh turn, follow-up, `thread/resume` in a new process, unknown thread → new thread, `turn/interrupt` (scripts were in the session scratchpad; recipe in `docs/specs/v3-1-native-codex-claude.md`). Real `claude` 2.1.327 accepts every flag the Bridge passes and prints `No conversation found with session ID` for a missing session. **Real-model Bridge Q&A (2026-11-19, approved):** Claude 2.1.327 (local login) and Codex 0.170.0 (the user's provider `group/smart`), each in a scratch `CAFE_HOME`: answer, follow-up continues the same session, cancel (no leftover process; the next question still works), an edit request refused in read-only mode (file hash unchanged). Codex also resumed its thread after a Barista restart; a Codex usage-limit error became an `unavailable` decline. `cafe mcp` over stdio answered `cafe_ask` + a follow-up from the Codex Barista; the user ran `cafe mcp install` and this Claude Code session loads the `cafe` tools (`cafe_agents` lists the user's `cafe#1`). v3-2 agent-kind tags checked in a browser (Agents page, conversation page). **v3-1 phase 2 (no model cost, 2026-11-19):** a real Claude Code 2.1.328 TUI in tmux with `--plugin-dir`, an isolated `CLAUDE_CONFIG_DIR` and a fake Anthropic API (answer, follow-up, `CAFE_DECLINE`, cancel, `/cafe off|on`, `/exit` cleanup); a real Codex 0.170.0 TUI (`--no-daemon`, like cmux) with the ccloop mock model and an isolated `CODEX_HOME`, driven through `cafe barista run --agent codex --tui` (answer ~6 s, follow-up, 120 s withdraw). Recipes and findings in the phase-2 section of `docs/specs/v3-1-native-codex-claude.md`. **No real-model run of phase 2 yet.** The user allows real-model tests with their pi model (`magpie/group/smart`), a few prompts each, but **every new paid run needs its own approval**.

## 4. Decisions you must not silently undo

- **ADR-0008: loopback = the same system user.** The local Web may read the token and mint join commands; operator credential gates operations, not reading the token. No worker isolation on one machine; real isolation would be a new ADR (separate OS user/sandbox, or stop trusting loopback). **ADR-0009: `pending_events` is the causal buffer and stays** (gate `tests/causal-reorder.test.ts`); do not reopen its retirement without a new ADR.
- **Round 93: one transaction per recorded event.** The SQLite commit is the commit point; the JSONL export is an after-commit action; the export watermark rides the next transaction (it may lag in memory, import heals a lost one). Do not add a standalone autocommit on the event path, do not publish inside a transaction, and do not set "landed" in-memory state (witness, `seen`) before the commit.
- **Round 94: protocol 2 (owner's flag day).** `PROTOCOL_VERSION` is 2 and `initialize` refuses every other protocol — Host links *and* Agent clients (a pi/omp TUI session that loaded the old extension must be restarted). Do not add compatibility branches back; the next breaking change bumps the protocol again. `Store.appendEvent` returns the seq it assigned: use it instead of `lastSeq()` around an append (an `order.replaced` projection still reads the last seq at projection time, because `finishTracking` appends nested events). Daemon sockets are `batchedFrames(ws)` (cork for one synchronous run). The leaf TOFU pin is gone: the CA fingerprint is the trust anchor and the Host ID + key binding recorded at enrolment is the per-peer check.
- Terminology is fixed in `GLOSSARY.md`. Do not use "producer" or "consumer".
- ADR-0001: the Root relays every Order while online and does not re-route. ADR-0002: Registry replication, routing at the origin. ADR-0003: JSONL + SQLite. **ADR-0004: direct links only while the Root is offline**, backfill on return. **ADR-0005: Codex / Claude Baristas are Bridges; read-only by default, never full access; Claude uses the local login with `--setting-sources user` (`--bare` with an API key); session mapping lives in the Daemon.** **ADR-0006: running Claude Code sessions join through a mod (not channels), automatically in a dir with a Barista `.cafe`, `/cafe off` pauses; running Codex sessions through `thread/queue/add` (`--tui`), and since Round 162 automatically through a Codex hook (`cafe codex install`: the daemon decides; only `originator: codex-tui` threads join; only session-joined members are rebound or ended; a manual Barista is never taken over; the hook command never changes because Codex keys trust by it); both use the session's own permissions (approvals stay with the person), and an Order not started within 120 s is withdrawn and declined as unavailable.**
- Every running instance is its own Agent, including two in the same directory.
- **Round 168: one supervised agent per `.cafe`.** Plain (non-team) workers are keyed by their `.cafe` realpath (`Worker.cafe`, `workerKey()`, `agentKey()`): a second live start in the same `.cafe` tree is refused, `stop(dir)` finds the agent from any directory of its tree (or the worker's exact dir), `save()` keeps one spec per agent. `--dir` only *locates* the agent: a start with no runtime option resumes exactly as last time **including the directory**, so remembered write access only ever comes back with its own directory; the server refuses when that directory is gone or now has its own `.cafe`. A worker still listed (failed) beats the stop-time memory. Unsupervised TUI/session Agents are outside this rule (previous bullet). **A final reply is the result:** pi does not send a report after a person's `finalResult` (#348); delegated work finishing later is reported on its own wake and the task projects `awaiting_report` until then. Do not bring back the automatic report or a text-based dedup.
- Injected Orders start immediately. `accept: confirm` was **removed at the user's request**; do not bring it back. `followUp` (not `steer`, not omp `aside`).
- Routing: descriptions are primary. History is auxiliary: penalty < 1, never excludes, never beats a better description match, only declines count (no bonus for answering). Operational declines do not count against topics.
- Web UI: conversation-first, plain language, no protocol jargon, internals collapsed, zh/en; **prototype and get approval before UI changes** (the 2026-11-19 night batch's drawer/nav changes were requested directly by the user).
- **A Thread is titled by its first question.** Follow-ups no longer overwrite `summary`/`summaryTurn`; the card shows `N 轮` instead. Do not reintroduce "title follows the latest turn".
- **Provenance is recorded, not inferred**: `origin` (human/agent) and `via` (relaying Agent) come from the caller (Web, the CLI's `callerDefaults` or flags, a registered peer). Do not try to guess it from the text.
- Routing LLM: routing only; the Order text passes through unmodified; rules fallback must work without an LLM. **Per-target variants (#39) only customise the delivered prompt text** — they never change routing, the recorded `body`, or history.
- **TLS is fail-closed (v4-6).** Never add a plaintext fallback on a handshake error, never disable certificate verification to "make it connect", and keep the CA fingerprint (trust anchor) distinct from the per-peer Host ID + key binding recorded at enrolment. `security.mode: plaintext` is only ever chosen explicitly by a person.
- Data safety: nothing is deleted automatically unless the user sets `retention.days`; `cafe prune` is a dry run unless `--yes`.
- **TLS fail-closed holds on the accepting side too (#89).** With TLS on, a `daemon`/`peer` `initialize` on the plaintext port is refused (`tls_required`); never relax this for "compatibility". The CLI never probes the Root over `http://` with the token while TLS is on.
- **Forgetting a Host (v4-8; revocation 2026-12-18).** On a plaintext network `forgetHost` only removes what the network remembers; a machine with the token rejoins. On a TLS network it also revokes the Host's certificate binding (revision + 1): the machine is refused (`host_revoked`) until `cafe host invite --replace <host>` re-enrolls it. Online Hosts are refused (`host_online`). [Spec](../superpowers/specs/2026-12-18-cafe-host-revocation-design.md)
- **Discord: one channel = one Thread, until** the channel is quiet for `newThreadAfterHours` (default 6, from the Thread's `lastActivityAt`) or the person sends `/new` (user decision 2026-11-24). Conversation cards show the latest activity time; the title stays the first question.
- **Liveness is transport-level (v4-10 #99, revised by v4-18 #276).** `daemon|peer` sockets: 30 s × 2 misses. **Agent sockets are pinged too** (15 s × 3 misses) and a dead one is terminated so the ordinary close path takes it offline; an Order that fails `no ack` probes its target at once. `offline` = "the connection is gone"; **never add an "online but unresponsive" state.** UI sockets are not pinged. A `CafeClient` with `reconnect` sends `cafe/ping` after 45 s of inbound silence and reconnects on a timeout (any answer, even `unknown_method`, proves the link). The no-ack probe skips a target that is `busy` (it may be blocked in a long step; the periodic ping still covers it). The watcher starts on `open`, stops on `close`, and `Daemon.stop()` clears every watcher.
- **`config.root` belongs to the person (v4-10 #104).** Failover rotates `config.root` → `lastRoot` (kv) → `root/moved` candidates and never rewrites the file; a learned candidate that answers as a different Root is refused, only a person-set address may change which Root a Host belongs to. mDNS re-discovery backs off (30 s → 5 min, 6 tries).
- **An address pin is proven before it is saved (v4-10 #103).** `setHostAddress` probes first; a failed probe is not written to `config.yml` and never hides the address of a Host that is online. An offline Host may still pre-set one (it is never broadcast while unverified).
- **`barista --tui` never guesses a session (v4-10 #100).** One session in the directory is used and named; several → list them and require `--thread <id>`; a session with a running turn is skipped when choosing between several.
- **A grace skip is not a decline (v4-10 #101).** `order.declined` may carry `skipped: true`; it stays in the log for audit but is not booked in outcomes or `meta.declines`.
- **A sub-order is a sub-Thread (v4-11).** `escalate: true` (with `parentOrderId`) creates a NEW Thread linked by `parentThreadId`; never a second open Order in the parent Thread (`ThreadMeta` is a one-Order aggregate). `parentOrderId` alone keeps its legacy provenance meaning and must not be re-read as escalation. Explicit `to:` bypasses the chain (bounded by `MAX_ORDER_DEPTH`); an escalation never falls back to the router or an implicit broadcast.
- **Channels are scopes, not permissions (v4-11).** `eligible()` filters by `channels` and excludes observers; an explicit `to:` may cross channels. A registered agent's fresh Order defaults to its home channel (`channels[0]`). One `.cafe` = one team; rosters replicate to the Root with a revision and persist in `teams.json`.
- **`collect: all` has no grace (v4-11).** Deadline silences are `order.declined {skipped: true, reason: "deadline"}`, never declines; `ThreadMeta.targetStates` is the display truth.
- **Observers are never routed to (v4-11).** They receive one digest per interval per channel; a child digest is `partial` while the Root is offline. Digests are display-only (r37 #152/#172); an observer is woken only for a failed Order, a member waiting at a dialog (v4-25), or an Order addressed to it. A "watch" is digests plus the front door's end-of-run question (v4-26).
- **A team has exactly one orchestrator (v4-13).** A `.cafe` team with 0 or >1 orchestrators is a hard error; the orchestrator is the team's front door. `to: <team>` and a fresh message in the team channel with no `to:` reach **only** the orchestrator; reaching everyone requires an explicit `broadcast: true`. A team with no orchestrator cannot be addressed as a team (`no_orchestrator`).
- **A follow-up never falls back to the router (v4-13).** Targets are the previous turn's final responders, then that turn's `targetStates` targets, then `responders_offline`. An explicit `to:` or `broadcast: true` overrides. Do not reintroduce a rules/LLM fallback for follow-ups.
- **An authoritative `.cafe` roster owns membership (v4-13).** `publishRoster` publishes the full roster and sets `authoritative`; `teams()` never grows an authoritative roster from live registrations; a member removed from `.cafe` is not eligible even while its process runs. `contentHash` makes an identical re-publish a no-op.
- **Removal is a tombstone, not a delete (v4-13).** `removed: true` with a newer revision stays in `teams.json`; a delayed `team/upsert` loses; only `cafe team start`/`team sync` (a person action) clears it.
- **`team-sessions` is a separate feature flag (v4-13).** `teams` (v4-11) is not enough: a v4-12 daemon would multicast `to: <team>`. A new client refuses channel/escalate/`collect: all`/team identity/team target on a daemon that does not advertise the capability, **before** the Order exists; a warning is not a downgrade.
- **Root owns the complete digest while online (v4-13 #109).** The Root publishes for every observer in its registry; a child publishes `partial` only while the Root is offline. `digestId` is `host:seq`; the client dedupes by id and `(publisher, channel, since)`.
- **A child's conclusion is a system event on the parent, never a reply (round 37, #194).** `subthread.closed` has no `agentId`, is not in `replies`, and is not a report. It is written **only by the Daemon that holds the parent Thread** (`parent.from.host === this.host`); a child on another Host is covered by the projection. Do not turn it into an implicit answer or synthesize a Barista reply on the parent.
- **`awaiting_report` exits on timestamp evidence, not on guessing (round 37, #237/#120/#219).** A report is `order.reported` **or** a parent final reply later than every linked child's `closedAt` (`taskReported()` in `packages/protocol`). Never fabricate `done` from a partial child view, and keep `awaiting_report` out of the Web "in progress" bucket. There is no `unreported` status and no downgrade timer (the user chose this).
- **A deadline measures progress (round 37, #181/#156).** The default unicast window is idle-based (`deadline_idle`) with an absolute `deadlineHardMs` cap (`deadline_hard`). An **explicit** `deadlineMs` is still the caller's absolute bound (`deadline`), and a target that never acks is an ack failure, not a deadline. Do not let an ack or heartbeat extend the hard cap.
- **One live roster member per Host (round 37, #165), but two ordinary Agents are still two Agents.** `member_already_online` applies only to a member named in an authoritative roster; §4's "every running instance is its own Agent" still holds for non-roster agents. A headless member started outside its roster directory is a `memberDirMismatch` **diagnostic**, not a refusal (manual worktree starts are legitimate).
- **A clarification follows the member's roster identity across a restart (round 37, #208).** Resolution is by (team, channel, member); a plain same-named Agent is still refused, and the parent delivery/authorization check on the answer path is unchanged.
- **A delegated multi-step job continues after the parent Order closes (round 41, #120/#197, v4-15 rev.4).** Do not "hold the parent Order open while a child runs" — rev.3 tried that and review rejected it (it drops the heartbeat and risks an idle-deadline failure, and a child-only wake has no `current` to finalize). The parent closes normally; the extension records the parent binding on `delegate:true`, is woken once on the child's `order.closed` with the exact parent IDs, and `cafe_ask({delegate:true, parentThreadId, parentOrderId})` dispatches the next step **against the closed parent**. The daemon authorizes it through the existing `parentAgentDelivery` branch (`wasDelivered`) — **do not add a hold/suspension state**. `cafe_reply({finalResult:true})` with no `current` reports via the idempotent explicit report path. Scope: team front-door path (report needs durable `agent-proof`); connected session only; no cross-Host `subthread.closed`; no process-restart replay.
- **A timeout stops the CLI even when the SSE reader is stuck (round 43, #258).** `follow()` races the reader against a stop signal; do not go back to "rely on `abort()` reaching `for await (res.body)`", and do not add `redirect: "error"` to a streaming request. A timeout cancels; `--wait-timeout` never does.
- **Digest activity is content activity, not raw activity (round 43, #261).** `lastActivityAt` may move on any event (list order, card time); the observer digest pages on `contentActivityAt`/`threads.content_activity`. A lease event (heartbeat) must never re-enter a digest.
- **The CLI doctor forwards every daemon check (round 43, #262).** No whitelist. Dedupe by name; the more severe wins; a local `fail` is never softened; `root` is the daemon's only when the CLI delegated it (TLS uplink).
- **A playbook may only name a tool capability the member declared (round 43, #200).** `toolFeatures` come from registration; `processStartedAt` (not `registeredAt`) is the process's start. Do not fall back to naming `delegate: true` for a member that declared capabilities without it.
- **One one-use host invite = one command (round 43, #247).** `joinCommandsFor()` puts the invite on the first address only. Never repeat it across addresses, and never render "placeholders" copy next to a runnable minted command.
- **A clarification's list state and its answer must use the same predicate (round 43, #244).** Reachability is proven by any plain delivery to the asker or its roster successor; an `assignmentId` is not required. Do not reintroduce a stricter test on the answer path.
- **Ack is a delivery receipt, not a claim (round 42, #257, v4-16).** A durable-queue row is claimed only when the Order is handed to the runtime (`OrderHandle.markDispatched()`), never inside `ack()`. An acked-but-not-dispatched row stays recoverable and is redelivered after a client restart; a dispatched row is not. pi/omp mark in `message_end` (proof the injection landed); Bridges mark at hand-off (they have no `message_end`). A durable target that ACKED is **not** failed on disconnect — the lease/deadline governs it — because failing it would strand the recoverable row. The inject watchdog declines at a 4× hard ceiling even while the session reports busy, and stops the heartbeat there. Do not reintroduce claim-on-ack: it made "acked" mean "gone forever", even when the ack failed or the Order was never injected.
- **The test suite isolates itself and runs in two groups (round 44, #265).** `vitest.config.ts` (not only `scripts/test.mjs`) sets a scratch `CAFE_HOME`, `CAFE_DAEMON=127.0.0.1:1` and drops `CAFE_TOKEN`; the "in-process" project runs at 50% of cores, then the "process" project (files that spawn the CLI/pi/TLS tools, listed in `PROCESS_TESTS`) at 4 workers. A new test that spawns a process goes in that list. Real pi/omp probe cases run only with `CAFE_TEST_REAL_RUNTIMES=1` (test:release). Fix a flaky test by removing its race, never by shortening a production default.
- **A stopped Daemon does not judge disconnects (round 44).** `onPeerClosed` returns early once `stopped`: a shutdown is not "agent disconnected", and the open Orders are recovered on the next start.
- **The observer digest cursor is `(contentActivityAt, threadId)`, oldest first (round 44, #132).** Advance exactly past the last Thread shown, never to "now"; do not go back to a bare timestamp with `>` or a newest-first page.
- **A full channel page reads the answer from the journal (round 44, #123).** `meta.replies` keeps 600 chars; `?full=1` must return the journal's whole final reply and the HTTP route must not let the task projection re-summarize it.
- **An `as` label is never shaped like an Agent address (round 44, #149).** `#`/`@` become `_`; provenance of a non-Agent caller stays a label.
- **A hidden channel is only a marker (round 44, #119).** `hiddenChannels` (name → time) hides a channel from lists; nothing is renamed, merged or deleted; content activity after the mark (not a heartbeat) or a team using it lists it again; `default` cannot be hidden.
- **`cafe ask`/`cafe wait` wait for the delegated task's report (round 45, #120).** After a front door closes its Order, the CLI keeps waiting while linked work runs (bounded only by `--timeout`) and, once it is done, up to `--report-wait` (120 s) for the report. Stopping that wait never cancels anything, and a stop after the stream saw the Order close never cancels it (`--timeout` still exits non-zero). Do not make a delegating front door's early close the end of the person's command again; `--no-wait-report` is the opt-out. MCP waits for running linked work within `wait_seconds`; since round 49 (v4-22 rev.3) an MCP/Agent asker also waits in `awaiting_report`, capped at 120 s after the work finished.
- **A person is never a duty (round 45, #275).** `to:` naming a Customer, `cli`/`web`, or the person who asked up the parent chain fails `recipient_is_person` (with the report path) before roster/duty resolution; it must never resolve silently to a same-named duty. Order: the parent-chain asker first; then roster members and duties; a name that is both a duty and a person label/Customer is refused; a person-looking name alone last.
- **Extension freshness reads only `processStartedAt` (round 45, #268).** A client that does not report it is "unknown", never fresh; `registeredAt` (moved by every reconnect) is shown as "connected", never compared with the extension; Codex/Claude Bridges are not judged.
- **A clipped child conclusion says so (round 45, #274).** `subthread.closed.lastReply` is cut from the journal's whole reply (not the 600-char meta copy) and carries `truncated` + `length`; readers point at `cafe thread <child>`.
- **A pin to a directory that no longer exists does not keep a tombstone (round 45, #270);** a pin to a live directory does, and `cafe team remove` on an already removed team releases it.
- **A real-runtime release check never passes by not running (round 45, #273).** Missing preconditions are `ctx.skip`, and `test:release` fails unless both real cases ran (opt-out `CAFE_RELEASE_SKIP_RUNTIMES=1`, printed). The real-pi case takes node_modules out of PATH instead of skipping launcher scripts.
- **A copy of another Host's open Order is judged from local facts only (round 46, v4-20 #154).** `ThreadMeta.mirror` is derived on every read (`withClarificationState` → lists, snapshot, detail, live push), never stored: owner = `meta.orderHost ?? meta.from.host`; owner state from the Root's `daemonRecords` (Root) or the Root's daemon list (child; `unknown` while the Root is offline → never waits); `hostSeen` (kv, local clock, ≤1 write/min/Host) with the daemon start as grace. Never use the copy's `lastActivityAt` to judge (other Hosts' heartbeats and clocks move it). A set-aside mark is a kv entry (`abandonedMirrors`), never an event, applies only while the owner is not online, never unlocks a follow-up, and the endpoints are loopback only.
- **What reaches a member's context is clipped once, at send time (round 46, v4-21 #271).** `cafe-reply` `content` is the model's view (note 200 / answer 4 000 per reply, 8 000 per message / other 1 200); `details.fullText` keeps the whole text for the renderer. Do not move this into a `context` hook: on omp a per-call rewrite disables thread continuation and moves the cache anchor for the whole session. `cafe_result` is on the read-only allowlist; the extension and the allowlist must change together.
- **A refused re-registration backs off; only a definite refusal costs an Agent its ID (round 46).** `retry` resets only after `agent/register` succeeds (resetting it at `initialize` looped at 500 ms forever). A reconnect whose resume proof matches a proof **this Host stored** while its previous socket is still registered **takes over** that ID (the stale socket is closed; its close path skips cleanup because `agents` no longer points at it) — never a new ID. The client drops its saved ID only on "proof does not match" or "did not restore" persisting ≥ 3 times over ≥ 60 s. Two live processes sharing one resume-store file would keep taking over from each other — that is a misconfiguration, not a case to support.
- **A team is one recipient in the Web composer (round 46, #126).** Members are listed only behind "ask a team member directly"; the API still exposes them (owner decision: no API hiding).
- **Front door is a roster fact (round 44, #176).** `isFrontDoorOrder` checks whether a target is the roster's orchestrator; the routing reason string is only a fallback for an unknown target.
- **Cafe tools refuse unknown parameters (round 47, #200).** Every pi/omp cafe tool goes through `strictTool()` (`packages/pi-extension/src/params.ts`): the schema has `additionalProperties: false` and `execute` re-checks with a "did you mean" hint. A misspelled `parent_order_id` silently dropped the parent link; do not loosen this to a warning. MCP tool schemas were already strict.
- **A Thread page shows the Thread's channel (round 47, #119).** Once the Thread loads, `App.tsx` replaces the URL's channel with the Thread's (`location.replace`, so Back is unchanged) and only when the result reads back as that channel. The Feed's advanced filters are an inline row under the bar (owner, r47), never a popover over the cards.
- **The runtime probe document is written atomically (round 47).** The extension writes `CAFE_PROBE_OUT` with tmp + rename; test fakes must do the same (a plain write raced the reader under load). `sourceNewerThanBuild()` never throws (doctor must always answer) and is cached 5 s.
- **`cafe host invite` prints one runnable command (round 47, #247).** Real address, token (`CAFE_TOKEN` first, as `api()` uses), code and CA pin; other addresses are named, not repeated as commands (the one-invite rule above still holds). `cafe root show` stays a template and points at it.
- **The daemon never blocks on a child process (round 48).** The read-only probe and its `--version` check use async `spawn` with a timeout (`runAsync` in `supervisor.ts`); `spawnSync` there froze HTTP/WebSocket/pings for up to ~16 s per probe and made `cafe` time out on a busy machine. Each probe retry doubles the deadline (4 s → 8 s → 16 s, cap 30 s); a final `probe_timeout` is worded "did not finish in time … retry", never "runtime is unsupported". The same rule for doctor: only ENOENT is "not on PATH".
- **Roster comparisons ignore key order (round 48).** `sameJson`/`canonicalJson` (`packages/protocol`) for the restore check (`rosterFileMatches`) and both `team/sync` re-reads. A byte compare kept every daemon restart from respawning a team whose `.cafe` names the team at the top level.
- **A report goes to whoever asked (round 48, v4-22).** `order/report` authorizes only the reporter (protected delivered recipient of that exact Order, Order closed) — the asker may be a person or an Agent. The asking pi/omp session remembers its `done` Orders (by orderId, 64 / 24 h), wakes once per Order on the first `order.reported` (later ones shown only), and catches up through `order/resume-results` on reconnect. `cafe_reply({finalResult})` finishes an Agent's Order with one final reply (no report) and refuses while a delegated task of *another* Order woke after the active one; reporting that task clears the guard. Do not reintroduce a human-only report.
- **The front door does not redo another asker's failed request (round 48).** Playbook: reply with what failed and how to retry; act only if the asker asks. Observed live twice (orch resent a person's failed review and test run after mon reported them).
- **A reviewer runs the tests itself (round 48, owner chose option b).** Playbook (members): on review, `git checkout --detach <commit>` in your own directory, run the tests, paste the command and raw output, do not commit. teamlab: rev is `dir: worktrees/rev` (a detached worktree) with `access: write`.
- **A misspelled recipient says "did you mean" (round 48).** `suggest.ts` (edit distance ≤ 1 for ≤ 4 chars, else ≤ 2); failure codes unchanged; an unknown name is "unknown target X" or, in a team channel, "no member or duty named X in team T" — never "duty X".
- **An Order that reaches no one never creates a channel (round 49, v4-23 #278).** A fresh Order with an explicit channel that does not exist (exists = `default`, has a Thread, a team's, hidden, or listed by a registered Agent incl. offline) is refused before attachments are committed or anything is written: without `to:` always, with `to:` when the explicit decision has no target (that decision is then reused, never routed twice). An existing channel still records a failed Order. Do not move the guard after `commitAttachments`, and never treat `default` as new.
- **Any asker waits for the report (round 49, v4-22 rev.3).** `awaiting_report` is not human-only any more (a report reaches an Agent since v4-22). `order.closed.linkedOpen` counts open linked children without clarifications and is shown without a number (a child Host sees a lower bound). An Agent-asked `awaiting_report` stays out of the Web "needs attention" list;  Do not restore the human-only projection.
- **A person's `as` label is weak evidence (round 49, v4-23).** It only replaces an "unknown" answer (`unknown_team`/`unknown_duty`), never a real member's or duty's state, and a duty with the same name always wins. It names the sender's own Thread with that person; it never hands out another person's Thread id.
- **With TLS, `cafe root show` points at `cafe host invite` (round 49, #281).** No `--invite <code>` templates in the text; `--json` keeps `join`/`joinCommands`.
- **The rail counts rosters, not only registered Agents (round 48, #126).** A member that disconnects leaves the registry, so `groupAgents`/`teamsIn` take `/api/teams` rosters too; a fully offline team shows `0/total`.
- **A working member with a directory of its own can run commands by default (round 50, v4-24 #282).** `memberAccess(member, roster)` (`packages/protocol`) is the only rule: TUI → host-managed; explicit `access` wins; observer and front door → read-only; a working member whose roster `dir` is lexically the same as or nested with a TUI member's, an explicit writer's or another working member's → read-only (`shared`); otherwise write. Always judge against the **whole** roster (the API passes the file; a restore without it keeps defaults read-only). The launch hash keeps the **declared** access (`access ?? read-only`) so the upgrade is not seen as an edited roster; `team start` refuses a running worker whose launched access differs ("run cafe team sync"); `team sync` restarts it — an upward change only after the preflight, never as a safety stop. Do not add duty-name heuristics, do not silently downgrade an explicit writer, and do not let a default make a roster fail its own scope check. ADR-0005's read-only default still holds for `cafe barista start`.
- **The playbook only asks a member for what it can do (round 50, v4-24).** Roster entries carry the effective access (none for TUI); a read-only member/observer is never told to run a shell command; the front door sees `(read-only)` markers and assigns command work elsewhere. The registration playbook and `cafe team context` pass `self.access`.
- **A directory named `.cafe` is never a roster (round 50, #283).** Roster discovery only reads regular files; `~/.cafe` is the data home.
- **Tests assert by cause, not by wall-clock upper bounds (round 50, #265).** Prove "closed by the reply/grace/cap" with a reason, a state or a gated target; a lower bound (`>=`) is fine. A test file that spawns a process goes in `PROCESS_TESTS`. No load-based worker cap (owner, r50).
- **Tool parameter names come from the shape cafe wrote (round 51, #284).** Build every cafe tool's schema with `objectParams(shape)` and wrap it with `strictTool` (a test asserts every registered tool is wrapped). Never read names back from the runtime's schema: omp maps `typebox` to its own implementation, whose `Type.Object()` is a function object with no `properties`. Names unknown → refuse nothing (the runtime validates); never print "Known parameters: none" and refuse. `additionalProperties: false` only on a plain `type: "object"` schema. A load-time self-check sends `toolProblem` at registration ("names unknown" only — the tools still work); `cafe doctor` (`tools`) and `cafe team status` show it. The real-runtime release check asserts `cafeToolParams` on the installed pi and omp.
- **A cancelled task withdraws its clarification (round 52, #294).** `clarificationState()` returns `expired` with `expiredReason: "parent_cancelled"` using the same predicate `answerClarification()` refuses with (`parentCancelled()`); CLI says "withdrawn", Web files it under Cancelled. A blocking `cafe ask`/`cafe wait` polls `?parent=` while the Order runs (no new event type: the Web already has children live, and polling is identical across Hosts) and prints each question with its `cafe answer` command (inline prompt on a TTY). Ctrl-C/`--timeout` with a waiting question stops waiting and never cancels. A reply/report after a cancel is kept and marked (`afterCancelEventIds`, `finalReport.afterCancel`), never refused.
- **A nested git worktree is its own write scope (round 52, #288; default changed round 53, v4-27).** `writeScopesOverlap` treats a nested directory with a `.git` entry at or below it (strictly under the outer scope) as separate — `existsSync` only, the daemon never runs git. Default access: `validateTeam` (every disk reader of `.cafe`) sets `gitTree: true` on a member whose normalised own dir (not the root) has `.git`, replacing any hand-written value; `memberAccess` treats two overlapping members as separate when their normalised dirs differ and the deeper one has `gitTree`. That is narrower than the supervisor's rule, so a default never grants what the start check refuses. A `.git` only one level up keeps the lexical default and the "set access: write" notice; `team start/sync` still warns when the outer repo does not ignore the worktree. An older Host without the field errs toward read-only.
- **Dialogs are recorded, never inferred (round 52, v4-25).** Only pi's own `ui_prompt_start/end` in a TUI session (`ctx.mode === "tui"`) sets `waitingFor`; it rides every `agent/status` (`setWaitingFor`), is validated (title ≤120, control chars stripped) and cleared on offline. `AgentStatus` is unchanged. Digests carry a registry-built `waiting` list sent on change only (the Thread cursor is untouched; the client dedupe key includes the set). An Order that cannot start behind a dialog is declined `unavailable` after `injectTimeoutMs`. omp has no such event: accepted gap. Headless dialogs are answered as cancelled by the supervisor (`RpcDialogCanceller`).
- **The result report is its own field (round 52, #292).** `ThreadMeta.finalReport` (row keeps 4000 chars; lists clip to 600 with `length`; detail and `--full` keep the stored text). Never fold it into `replies`.
- **An observer's preview keeps both ends (round 52, v4-26).** Digest previews read the journal (`fullLatestReply`; the meta copy is 600 chars): first 120 + last 280 + `lastReplyLength`. Playbooks: an observer says what a watch is; the front door asks each observer at the end and never claims a silent watch. pi/omp writers are "not confined to its directory" (status, playbook, README); codex/claude are.

- **A withdrawn Order never reaches the model (round 53).** An Order declined or cancelled after it was injected but before pi processed it (`!w.seen`: watchdog, dialog timeout, cancel) is recorded in `withdrawn`; the pi/omp `context` event rewrites that `cafe-order` message into a "withdrawn, do not act" note (`withdrawnContext`). A cancel while the Order's own dialog is open tells the person at the terminal to answer it or press Esc (cafe cannot close another extension's dialog).
- **A headless dialog loop is capped (round 53).** `RpcDialogCanceller`: every third cancelled dialog sends an RPC `steer` (escalate instead), the tenth within 10 minutes sends `abort`; an `agent_end` frame resets the count so an abort never lands on the next Order.
- **An observer reads its own channels itself (round 53, v4-26 rev.3).** `observer/read` answers only a loopback peer (`bindAgentMethods(peer, local)`; the Root uplink binds non-local) whose `team`/`member` resolve to this Host's authoritative, not removed roster entry with `observer: true`; channels come from that roster entry (never the record; `default` only if listed); a channel-less child follows its parent; mirrors refused; one `not_found` for every refusal. `order/result` stays asker-only. Loopback HTTP already reads every Thread without a token, so this adds no exposure on the Host. Digest lines carry `[thread <id>]`.
- **The Feed's conclusion is the current Order's result report (round 53, #292 Web).** `currentReport`: `finalReport` of `meta.orderId`, not `afterCancel`, Order not failed; a report-only Thread is answered. A member waiting at a dialog shows on Agents/Teams/Conversation/Feed (`WaitLine`).
- **One Customer entry: the CLI through the cafe skill (Round 160, spec 2026-12-19 one Customer entry).** `cafe mcp` is retired (owner decision) and removed in Round 161, with the moved `thread --rm/--abandon-copy` and `threads --abandon-copies` flags (now unknown options): do not bring back a second Customer implementation; `cafe doctor` names a stale MCP registration and `cafe skill install` removes it. Codex reaches the daemon through `<codexHome>/rules/cafe.rules` (prefix allow for `agents ask wait thread threads inbox search stats status` only); keep those subcommands free of destructive/admin flags (`cafe delete`, `cafe abandon-copy` exist for that) and keep `answer`/`cancel` out of the rule (the person approves). Claude Desktop chat/Cowork are not targets.

- **A pi/omp member's implicit reply is the whole run, not its last message (round 54, v4-28 #297).** `composeRunReply(w.texts, w.interims)`: the last text whole; earlier texts of the run before it, minus a one-line (<160, no newline, no backtick) lead-in beside a `toolCall`, texts written after a **foreign wake**, and repeats of the final or of an interim `cafe_reply`. Earlier part ≤ `min(3000, 3600 − final)` so the asker's 4 000-char clipped view keeps the whole final text, with a "[… N characters … not included]" marker. Only messages sent with `triggerTurn: true` carry `details.wake: true` and can mark text foreign; a digest/note without a wake never does (it lands at a turn boundary inside the run). Own Threads come only from `cafe_ask` for the active Order. Explicit `cafe_reply({ finalResult })` and `frozen` are unchanged. Member playbook line "End your run with the complete answer" is pi/omp only.
- **A member sees its own roster description (round 54, #296).** `TeamContext.self.description` + `rosterDir` (absolute, only for a roster published on this Host); the playbook prints the description unquoted after "relative paths start at the roster directory …". Without one, a write observer is told to ask the orchestrator where to record. `cafe team context` prints the same; `cafe team status` shows an observer's description. A description edited later reaches a running member on its next registration.
- **Result reports are backfilled at start (round 54, #292).** `backfillFinalReports` pages its own rows (`reportedWithoutFinalReportPage`, terminal + `reportedOrderId` + no `finalReport`) — **not** the `finalReplyAt` page, which skipped almost every reported Thread (caught on the live Root). Each row is replayed from the reported Order's own events (`readOrderEvents`; `afterCancel` by that Order's close). No events appended; `/api/health.finalReportBackfilled` counts it.
- **Real runtime probes in tests get the probe's 30 s ceiling (round 54, #295).** The test home is always a cold profile (omp 19.4 ~12 s); never lower it below what a cold start takes. Local CLI health check budget is 2 s (`LOCAL_HEALTH_TIMEOUT_MS`).

- **A cancelled Order stays cancelled (round 55, v4-29).** An Order pi already started (`w.seen`) and cancelled before its explicit final was accepted goes into `cancelledSeen` (by **orderId**, bounded 256). The model is told at the **top of the next Order's prompt** ("Before this Order: … was cancelled … needs no answer, report or decline"; a run the person took over gets "continue only if the person asks"), never by a separate runtime message (pi queues a `triggerTurn: false` message to the turn end, omp steers it). The pending notes clear only when that Order is seen. `cafe_reply({ finalResult })` naming another Thread/Order is refused (it used to finalize the active Order with the other Order's answer — live r55); a report or a delegation report to a cancelled Order is refused too (the daemon would accept it). In-memory: an extension restart forgets the list, the mismatch refusal still holds.
- **The narration rule of v4-28 stays (round 55).** A one-line lead-in with a backtick is kept on purpose: re-scoring 44 real teamlab runs showed the backtick one-liners are decisions ("the Order says `tests/`, the repo uses `test/`"), not noise. Do not widen "narration" without new evidence.
- **A decline carries `unavailable` into `meta.declines` (round 55).** The Web says "暂时接不了 / can't take it now" for it and "没能处理 · X 暂时接不了" when every decline is unavailable; "不归我管" is only for a topic decline. A target waiting at a dialog reads "X 在终端等人回答", and a task queued behind another dialog says it has not started and is handed back after ~2 min. A cancelled task reads "已取消 / Cancelled" everywhere.
- **List views drop a result report of an earlier turn (round 55, #292).** `summaryMeta` and `--full` include `finalReport` only when `finalReport.orderId === meta.orderId`; the detail view keeps the stored field (with its orderId).
- **A headless abort reads neutral (round 55, wording corrected round 56).** `finish(aborted)` declines with "the run was stopped before an answer was produced (headless session: cafe stops a run that keeps opening dialogs nobody can answer; see the member's log)" on a non-TUI session and "stopped at the terminal before an answer was produced" on a TUI. It never says who stopped it and never says "the operator".
- **A blocking ask has a limit (round 56, #289, v4-26 rev.4).** `cafe_ask({ wait: true })` blocks at most 10 minutes (`askWaitMs`, `CAFE_ASK_WAIT_MS` for tests), then returns what arrived and hands the Order back to the ordinary reply path. It never cancels. No new parameter (a schema change would hit running members, #200). A plain hand-back is `handedBack`: its close wakes even with no text when no conclusion arrived, and a cancel by someone else wakes with "no answer will come". `collect: "all"` survives. A delegated hand-back keeps an ordinary entry and wakes through the delegation branch; it is told not to report the parent yet.
- **An operational decline says whether anything was done (round 56, v4-30; Round 161 asymmetric contract).** `order.declined.started` is recorded by the decliner only: `false` = certainly nothing was done (the one strong claim; a wrong `false` invites a double run), `true` = it may have changed something, omitted = unknown. Do not make `true` precise everywhere: acked-only retirement, headless spawns, Codex and stored records set it whenever work could have begun. The Claude Code plugin sets a precise `false` (no main-loop `tool.call` in the Order's turn); Round 162: Codex members too — only passive items (`userMessage`, `hookPrompt`, `agentMessage`, `reasoning`, `plan`, `contextCompaction`) mean nothing was done, any other or unknown item type may have acted (`codexActed`); the TUI path must read the finished turn with `itemsView: "full"` because Codex's default summary view drops commands and file changes. Failure wording lives only in `bridge/failure.ts` `stoppedReason`. Text comes from `declineStartedNote` ("nothing was done" / "it may have made changes"); the Web uses `unavailableText`/`declineKind`/`declineStep` ("没动手" / "可能已动手" / "没能处理" when unknown). Never infer it in the daemon.
- **The daemon keeps the Claude Code plugin copy current (Round 161).** Claude Code loads the plugin in place from `<CAFE_HOME>/claude-marketplace/cafe`; `cafe daemon run` calls `refreshClaudePlugin` after start (lease held): per-file atomic replace, content-hash version, a working `cafe.json` argv is kept. Never go back to "only `cafe claude install` writes it": fixes then never reach sessions.
- **Native autostart is accepted in CI, not by hand (Round 164).** `scripts/check-native-service.ts --real-service` (CI job `native-service`, macOS + Ubuntu) drives the real CLI with the production job name; it refuses where a cafe service exists, so never run it on the user's Mac. A change to `service.ts`, `service-job.ts` or `groups/daemon.ts` is checked there. Install/start/restart report a managed daemon's own start failure through one helper (`awaitManagedStart`); every refusal over a job is worded by `serviceJobError`. `cafe daemon install` lifts a launchd `disable` (the person asked for login start; never rolled back); `cafe daemon start` does not.
- **A doctor warning means something this machine uses is missing or broken (Round 164).** An unused runtime (codex, claude, pi, the skill) is `ok … (optional)`; "used" = an Agent registered on this Host or a supervised Barista (`/api/baristas`).
- **The machine that invites becomes the hub (Round 165).** `cafe host invite` on a standalone saves `mode: root` and (re)starts its daemon as the Root (`becomeRoot`, `packages/cli/src/hub.ts`); `cafe daemon start --root` uses the same function and now restarts a running plain daemon instead of only saving the mode. "Set to use a hub" is one predicate, `usesHub(config)` (daemon `config.ts`: `config.root` or a pinned `security.tls.rootHostId`), shared by invite, `cafe init` and `cafe doctor`; such a machine's invite is refused with the hub as next step. Restart code lives once in `restartDaemon()` (`cafe daemon restart` calls it). The role still lives in `config.yml` only (#386).
- **A person's `cafe daemon stop` holds (Round 165).** It leaves `<CAFE_HOME>/daemon.stopped` (`stoppedMarker`); the daemon deletes it whenever it starts (start, restart, login autostart). `ensureDaemon()` without `explicit: true` refuses with `daemon_stopped` + `next: cafe daemon start`, and an implicit start prints one stderr line. Only person commands pass `explicit` (daemon start/restart, becoming the hub, `barista start`, `cafe web`); stop writes the marker before the shutdown request. The pi extension runs `cafe daemon start --auto` (hidden), which honours the stop.
- **A standalone's child view is complete (Round 165).** `childView` treats `!expectsRoot()` like the Root: a machine without a hub holds every child. Calling it partial made the Web show every opened conversation "in progress, task status incomplete".
- **An agent run with the Home person's credential is a relay, not an unverified claim (Round 165).** `Order.personSent` is set only when the owner key is this Home's person (`isHomePerson`: its CLI key or a device linked to it) — never from `humanClarifications`, which any owner key gets. `relayUnverified()` (protocol) is the one rule for the Web, the exact result's `unverifiedRelay` and the wait header. Threads from before Round 165 keep the old label.
- **On an encrypted Home mDNS only says how to join (Round 165).** A TLS hub admits only enrolled machines, so discovery logs "found the hub …; run cafe host invite there and the cafe connect it prints here" instead of writing `config.root`. Plaintext keeps auto-connect.
- **A release is checked on the Home the last release made (Round 166).** `npm run test:release -- --upgrade-from published` installs the newest older npm release, makes a Home with it (one answered question, one Codex agent on the fake codex), stops it, and runs the whole smoke test on that upgraded Home, plus: the old conversation is kept and the old agent answers on the new release. `gate:release` runs it after the fresh-Home smoke test; CI keeps only the fresh one (no npm download per push). `cafe update apply` cannot cross a protocol change, so 0.1.5 → 0.2.0 is `npm install -g`.
- **Docs on `main` describe `main` (Round 166).** README, the network guide and `docs/index.html` install `@blrbiran/cafe` without a version; the packed README links to its own `v<version>` tag (`build-release.mjs`). A round that changes what people see ends with a release, so docs never describe two versions. Release notes live in `docs/releases/v<version>.md` (for `gh release create --notes-file`).
- **`cafe root test` reads the daemon's link first (Round 166).** While this Home's daemon runs and its hub link is online, that is the answer (as for doctor, #428). Otherwise it probes, resolving the address with the daemon's own `tlsAddressOf`: a child may save the hub's main (plaintext-port) address as `root`, which is right for the link and was wrong for a TLS probe.
- **A name nobody online carries is not always a typo (Round 166).** `explicitDecision`'s `unknownTarget`: on a child whose Root is unreachable it is `hubOffline` ("agents on other machines are known through the Root"); with no barista online at all it is `no_online_barista`; only otherwise `unknown_team` (+ did-you-mean). No history scan on the failure path.
- **Under `--json` the next step is its own field (Round 166).** `main.ts fail()` splits `\nnext: …` out of `message` into `next`; text mode is unchanged.
- **The cafe skill is the asking core (Round 166).** `skills/cafe/SKILL.md` (~6 KB, read on every use) holds asking, waiting, answering, IDs and the daemon-stopped rule; teams/observers live in `references/teams.md` (the observer-rule consistency test reads it) and operations/config/`.cafe` format in `references/operate.md`.
- **omp counts as used only with `~/.omp/agent` (Round 166).** Running `omp` (doctor's own `omp plugin list`) creates `~/.omp/natives`, so `~/.omp` proved nothing. An unused omp is not probed at all.
- **The daemon role lives in `config.yml` only (Round 163, #386).** `daemon install --root` sets `mode: root` exactly like `daemon start --root` (`setConfigValue`), through `InstallHooks.prepare` after every ownership/state check and before the old daemon stops; it is never rolled back. The install transaction in `service.ts` covers the service definition and job only and never reads or writes `config.yml`. Do not put the role into the launchd/systemd definition (two truths) or bring back config snapshots/restores.
- **A Thread keeps the names of its targets (round 56).** `targetStates[].address` is recorded when the target is first set; `recordedAddresses(meta)` (target states, replies, declines, follow-up answer) is the fallback for any Agent no longer in the registry, in the CLI and the Web. Do not fall back to a raw id when an address was recorded.
- **The running team changes only on `cafe team sync` (round 57, v4-31, #298/#301/#302).** `team-sync.json` (`spec` + `members[].wanted`) is the running team. A daemon restart restores every synced roster's wanted headless members from it (never from `baristas.json`, which keeps plain Baristas and pre-sync team entries), checks the owner against the **synced** name/channel, and only logs a `.cafe` that differs, is missing or unreadable (`barista restore: … the .cafe file differs …`). This replaces round 48's "roster changed → skip the team" (owner-accepted trade-off: an unsynced narrowing no longer stops a team on restart). The interrupted-sync `intent` paths keep the strict file match. `team sync` also starts wanted members with no worker (one by one; failures in `notStarted`, never thrown past the commit); new and person-stopped members stay stopped. `team remove` sets every member of that team's sync states `wanted: false`; restore also refuses a tombstoned team. A non-sync `team start` refuses (409) while the file differs. Drift comes from `rosterDrift()` (`team-drift.ts`): `GET /api/team-rosters` (loopback only, with paths) for the CLI/doctor, `/api/teams[].rosterFile` (local teams, no paths, no error text) for the Web. `team status`/`context` describe the synced spec, never the file, and list the differences; "authoritative .cafe roster" is gone from CLI and Web.
- **A worktree's copy of `.cafe` is not the roster (round 57, #302).** Without `--dir`, every team command finds the nearest `.cafe` upward; it is a copy when its directory is not a synced root, lies strictly inside one (realpath), names the same team and channel (or is unreadable), and a `.git` entry sits between it and that root. `status`/`context` then use the root with a stderr note; `sync`/`start`/`stop` refuse and print both `--dir` choices. An explicit `--dir` is used as given (`team context`/`stop` no longer default it to cwd).
- **Earlier turns keep their parties' names (round 57).** On a new turn the daemon folds `recordedAddresses(meta)` into `meta.earlierAddresses` (≤ `MAX_EARLIER_ADDRESSES` = 32, newest kept) before resetting the per-turn lists; `recordedAddresses` reads it last.
- **A delegated child wakes the front door once, at its close (round 57).** In the pi/omp extension the coalesced reply batch of a Thread in `delegations` is shown with `triggerTurn: false`; the close wake carries the parent IDs ("its reply is above"). Do not make the reply batch wake again.
- **An open front-door Order says "no sub-tasks so far" (round 57).** `delegationTarget: "self"` is only "finished it alone" once the Thread is done/failed/cancelled (CLI `delegationLine`, Web `delegatedNoneYet`).
- **omp still has no dialog signal (round 57, re-checked).** omp 19.4 tracks dialogs internally (`AgentSession.waitForUser`) but exposes no extension event; wrapping its UI context from an extension only sees our own calls. Keep the gap until omp exposes an event; do not infer dialogs from tool names.

- **Round 58, v4-32.** The daemon restores headless members from the applied roster in `team-sync.json`.
  A good `team sync` starts additions and removes safety holds. Only a person's explicit `team stop`
  persists a voluntary stop, even through a temporary omission. A stop after a safety check remains
  held until a good sync. Migration preserves old false, never-started and interrupted-sync intent.
  `/api/team-rosters` reports `desired`, `stopped`, `held` and `run` for local consumers. `team sync
  --dry-run` uses the daemon's change planner and skips mutation, publication, safety-stop and any
  legacy retry. Daemon-managed launch identities use the applied spec, including after a disk change.
- **A terminal takes precedence over its managed background member (round 58).** The validated local
  terminal claims the member, and Cafe ends outstanding delivered Orders and waits for the old process
  group to exit. For takeover and removal, `started: true` on an acknowledged Order is a conservative
  signal to check for changes before retrying. Both live and reconnecting terminals suppress background
  starts. After the terminal's 15-second reconnect window, enabled members return in the background.
  A member declared `mode: tui` never gets a background replacement. An online terminal blocks team
  removal; Cafe stops its own background workers and retires local saved state. Prune checks every open
  Thread in the channel, and retirement archives prior sync state before it can be forgotten.
- **One person per Home (Round 158).** The owner of an Order is a person, not a client credential: the
  CLI key and every browser linked with `cafe web` act as one person (`owner_links`; `ownerMatches()`
  in daemon.ts is the only owner comparison). Never trust loopback as the person (a browser is a
  loopback client); never copy the CLI key into a browser; never rewrite stored owner digests or event
  actors (the replicated clarification check compares actors). Registered Baristas stay separate
  Customers. Pair codes are minted only with the operator credential plus the CLI key, and the Web
  redeems only after a click. The Web shows Answer/Cancel/Stop only from the daemon's per-viewer facts.
- **The person controls this Home's work (Round 159, #431, spec rev.3 §4.6).** The person is the
  Home's CLI key (`<home>/order-owner.key`, read by `HomePerson`) plus devices linked to it. They may
  cancel, stop and answer for any work that began on this Home, whoever's client started it (an
  unlinked browser, an agent, a pre-Round-160 MCP key): `controls()` for cancel/stop/viewer, `isHomePerson()` in
  `clarificationOwner`/`answerClarification`. Replace and the inbox's own conversations stay on
  `ownerMatches`. Only the Home key mints pair codes; `linked` means linked to the Home person. The
  owner accepted that a linked remote device (phone over HTTPS) gets this power. Since Round 160 agents
  run the CLI, so they ask with the CLI key (the person); `answer`/`cancel` stay behind Codex's approval.
- **Runtime dialogs (round 58).** A headless supervisor steer never counts as human takeover. The
  headless RPC handler responds to blocking UI requests, including omp `form`. The owner approved
  omp's built-in `ask` as the sole tool-based waiting signal in a terminal. Pi custom dialog events
  may use the currently executing tool for an absent title. Other tool names are not dialog signals.
- **Round 58 late reports and extensions.** Members should deliver an actual result or state that the
  run has no result yet. Explicit late reports use both original IDs. Cafe does not infer pending work
  from reply text. The Pi/OMP entry is `packages/pi-extension/src/cafe.ts`. Pi install status and
  uninstall account for both settings arrays; `cafe extension install --agent pi --dry-run` previews
  migration of the legacy `src/index.ts` entry.

## 5. Waiting on the user (start the next session here)

**Dogfooding issue handoff.** At the end of each session, include recommendations for the external dogfooding ledger in this handoff and in the user-facing summary. For each issue, give its ID, the suggested status or revised acceptance criteria, and the evidence from the current code, tests, or reproduction. Name any acceptance checks still pending. Format retest recommendations as a plain-text list that is easy to copy. Avoid Markdown tables for these recommendations in both the handoff and the user-facing summary. The user forwards these recommendations to the tester, who can verify them and update the ledger. Treat the external ledger as read-only unless the user separately requests an edit.

### Round 168 — 一个 `.cafe` 一个 agent（#469 及同类问题）；最终答复就是结果（#348 解冻）

**起因。** 台账新增 #469：子目录里启动的写权限 agent，从 `.cafe` 根目录恢复时，写作用域会被悄悄放大。按「从一开始就有这个需求会怎么设计」复核后发现，这只是同一类问题的一个表现：agent 的身份是 `.cafe`，但 supervisor 的启动、停止、等待上线都按**精确目录**找 worker。临时探针证实了三件事：
- 同一个 `.cafe` 可以同时跑两个 worker（`proj` 和 `proj/src`，用的是同一个身份）；
- 在 `proj` 执行 `cafe barista stop` 停不到 `src` 里的 agent；
- 一个都没停到也打印 `stopped`。

用户还要求不受之前裁定的限制，重新看 #348。多出来的那条 report 是 pi 扩展在人提问时补发的：用 `finalResult` 发完最终答复后无条件再发一条。它 11-26 加入时是标记任务完成的唯一手段；12-09 加入的 `finalReplyChildren` 已经能按事件顺序精确判断，所以现在它是多余的。它还有一个副作用：最终答复时子任务还开着的话，子任务结束后任务会误显示 done。

用户批准：#469 按「一个 `.cafe` 一个 agent、`--dir` 只用来找 agent」改；#348 解冻，删掉自动 report；授权改判据、付费真跑、合并并推送 main。

**做了什么（分支 round-168，已合并到 main）。** spec 在 `docs/superpowers/specs/2026-12-20-cafe-one-agent-per-cafe-design.md`（rev.2，独立评审和分支评审分别记在 §5、§6），plan 在 `docs/superpowers/plans/2026-12-20-cafe-one-agent-per-cafe.md`。
- supervisor：
  - 普通 worker 启动时记下 `.cafe` 的真实路径（`Worker.cafe`）。
  - `start()`：同一个 `.cafe` 已有活着的 worker 就拒绝，提示「proj is already running in …/src」。如果占着的是 Codex 会话加入的 worker，会说明怎么释放。
  - `stop(dir)`：按 key 或精确目录找。worker 运行中它的目录长出了自己的 `.cafe`，也照样停得掉。
  - `stoppedAgents()` 和 `codexSession()` 比对启动时记下的 key，不再每次往上查目录。
  - `save()` 按 agent key 保存。
- 恢复：
  - `resumeOptions()` 在不带任何运行参数时连目录一起恢复（`dir: last.dir`）；给了任何参数，就完全按给的参数在请求的目录启动。
  - 因此记忆里的写权限只会和它自己的目录一起回来，写作用域按构造就不会移动或放大。
  - 记忆的目录已经不存在、或那里有了自己的 `.cafe` 时，server 拒绝启动，提示带上参数；原来有写权限的，提示里会带 `--write`。
  - 列表里还挂着的 worker（失败的那种）比 stop 时的记忆更新，`remembered()` 优先用它（分支评审 I1）。
- CLI：
  - `resumeCommand()` 是恢复命令唯一的来源，`cafe agents`、`cafe ask`、`cafe barista list` 共用。
  - `barista stop` 一个都没停到时，显示 `no agent of <dir> is running` 和 `next: cafe barista list`；JSON 输出不变。
  - `barista start` 等待并报告 daemon 实际启动的那个目录；和请求的目录不同时，多打一行说明怎么换目录。
  - `--dir` 的帮助文字改为「定位 agent」。
- Web：
  - 设置抽屉启动 agent 时总是带上 `agent` 字段。这也顺带修好了 omp 的启动：以前发的是 `bin` 字段，会被服务器拒绝。
  - `stopBarista` 的返回类型改为 number。
- #348：
  - pi 扩展不再在人提问的 `finalResult` 之后补发 report。所有最终答复都只发一次，工具返回 `Final reply sent.`。
  - 「无法确认最终答复」的提示不再让 agent 把答复重发成 report。
  - 历史数据不改写，也不加显示折叠。
- 指南 `agents.md` / `agents_zh.md` 写明四点：一个 agent 就是它的 `.cafe`；恢复时回到上次的目录；有自己 `.cafe` 的子目录是另一个 agent；上次的目录不在或已被另一个 agent 占用时，启动会被拒绝。

**行为变化（要让测试者知道）。**
- 单独写 `--dir X` 不再表示「改到 X 运行」，而是「找到 X 所在项目的 agent」。要换目录，就同时给运行参数，例如 `--agent pi`。
- 人提问时，agent 如果在委派的子任务还开着时就发了最终答复，`cafe ask` 现在会等子任务结束和它的报告（最多等 `--report-wait`）；以前会立刻返回。

**评审。**
- spec 独立评审：无 CRITICAL，5 条 IMPORTANT 全部采纳：
  - 记忆的目录必须仍属于同一个 agent；
  - 目录长出 `.cafe` 后仍能按精确目录停掉；
  - Web 启动时带上 agent；
  - 去掉让 agent 重发 report 的提示；
  - `cafe ask` 的等待变化写进文档。
- 分支评审：无 CRITICAL，1 条 IMPORTANT（失败的 worker 比旧记忆新）和 5 条 MINOR 全部采纳。
- 没有采纳三条：
  - 给 legacy 重复 spec 加额外提示：重复只可能由本轮修掉的 bug 产生，restore 日志里已经记了跳过。
  - 非托管 TUI 会话和托管 worker 用同一个身份：那是人自己的会话，不归 supervisor 管。
  - 跨 Host 专项测试：各 Host 的任务状态投影是同一份代码，完整回归里的跨 Home 测试已经覆盖。

**门禁与走查。**

`gate:release` 7 步全过，typecheck（根目录和 web）也通过：
- 完整回归：431 个文件、2987 个测试通过，3 个跳过，0 失败。之前单独跑完整回归时有 1 个失败，是 CLI 帮助快照，因为帮助文字改了，已经更新。
- multi-Host 压测、页闸门、routing eval、authority drill；
- 发布冒烟、从 npm 0.1.5 升级的冒烟。

发布包走查：用 `release:pack` 打的包装进草稿区的独立 prefix，独立 `CAFE_HOME`，端口 47920，TLS 47921。
1. 在 `proj/src` 里用 `--agent codex --write` 启动。
2. 在 `proj` 再执行一次 start，被拒绝：「proj is already running in …/src」。
3. 提问，回答 PONG（Codex 付费 1 次）。
4. 在 `proj` 执行 stop，停掉了 `src` 里的 agent。
5. `barista list` 和 `cafe agents` 在项目里都给 `cafe barista start`，在别处都给 `--dir …/src`。
6. 再 stop 一次，显示 `no agent of … is running`。
7. 在 `proj` 不带参数 start：回到 `src`、仍然可写，并打印 note。
8. pi agent 用 `cafe_reply finalResult` 回答（pi 付费 1 次）：工具返回 `Final reply sent.`，`cafe thread` 里只有一条答复，没有 result report。

走查结束停掉了临时 daemon，没有残留进程。

**下一步 / 等人。**
- **发布 0.2.0（等 owner，未执行）**：本轮没有执行 `npm publish`。发布不能撤回，按惯例要等 owner 明确授权。步骤不变：
  1. 在 main 上做一笔「发布提交」，删掉全部 `<!-- until-published -->` 段（用 `git grep -n until-published` 找）；
  2. 打 `v0.2.0` 标签并推送；
  3. `npm run gate:release`；
  4. `npm publish ./release`；
  5. `gh release create v0.2.0 --notes-file docs/releases/v0.2.0.md`。

  建议在发布说明里补一句本轮的两个行为变化。
- #409：等 owner 指定受看护的仓库和费用上限。建议：用一个可以丢弃的小仓库副本（例如 issuemd 的克隆），设一个小目标，上限约 20 次付费调用。
- #376：等测试者在 ssh1 上复测。
- 台账归档缺失：由测试者执行 `issuemd sync issue-20261119.md --archive-lost`。

**给台账维护者的建议。**

```text
#469｜建议「已修」P2，并按根因扩大说明。问题不只在提示：agent 的身份是 .cafe，但 supervisor 的启动、停止、等待都按精确目录找 worker，所以同一个 .cafe 能同时跑两个 worker，在项目根执行 stop 停不到子目录里的 agent，一个都没停到也打印 stopped。现在一个 .cafe 只跑一个 agent，项目里任何目录都能找到它。不带任何参数的 cafe barista start 按上次原样恢复，包括上次的目录（在 src 里启动的回到 src，写作用域不会放大）；给了任何参数，就完全按给的参数在请求的目录启动；上次的目录已不存在或已有自己的 .cafe 时拒绝，并提示带上参数。cafe barista list、cafe agents、cafe ask 给同一条恢复命令：在项目里是 cafe barista start，在别处带 --dir <上次的目录>。cafe barista stop 一个都没停到时显示 no agent of <dir> is running。判据 1–4 满足。判据 5：没有改协议，也没有改 schema；--dir 改为「定位 agent」，单独写 --dir 不再表示换目录，要换目录请同时给运行参数。复测：在 proj/src 里 cafe barista start --agent codex --write → 在 proj 里再执行 cafe barista start（应被拒绝，并说明它在 src 里运行）→ 在 proj 里 cafe barista stop（应停掉 1 个）→ 在 proj 里 cafe barista list 和 cafe agents（next 都应是 cafe barista start）→ 在 proj 里不带参数 cafe barista start（应在 proj/src 启动、仍可写，并打印 note）→ 再跑 probes-20261220-r192 的两个探针。
#348｜建议从「延后」改为「已修」P2（owner 本轮解冻）。根因在生产端：人提问时，pi 扩展用 finalResult 发完最终答复后，会无条件补发一条全文相同的 report。这条 report 在 11-26 是标记任务完成的唯一手段；12-09 起 daemon 已经按事件顺序（finalReplyChildren）精确判断，所以它已经多余。而且如果子任务还开着时就发了最终答复，它会让任务在子任务结束后误显示 done。现在删掉这条自动 report，所有最终答复只发一次；之后才结束的委派工作仍通过唤醒单独报告，期间任务显示 awaiting_report。这不是按正文去重；历史数据不改写，旧会话仍显示两遍。行为变化：最终答复时子任务还开着的话，cafe ask 会等子任务和它的报告（最多 --report-wait）。复测：向 pi agent 提问，让它用 cafe_reply finalResult 回答，cafe thread 里应只有一条答复、没有 (result report)，cafe ask --json 的 reports 应为空。
#457｜维持「部分解决」P3。0.2.0 仍未发布，等 owner 授权。发布后按 README 从 npm 全新安装复测，main 上 git grep until-published 应无结果。
#376｜维持「部分解决」P0。本轮没有改复制、存储写路径和 legacy 重放；改的是 supervisor 的 worker 归属和 pi 扩展的最终答复。仍等测试者在 ssh1 升级到当前 main 后现场对账。
#409｜维持「部分解决」P2。team-goals 指南与规格没有改动；仍等 owner 指定受看护的仓库和费用上限。
#461｜维持「已修」，补一句：Round 168 把「按上次原样」扩展到了目录（见 #469），复测步骤不变。
复核（不改）｜#18、#27、#33、#39、#73、#299、#328、#329、#330、#332、#343、#346、#349、#378：本轮改动不碰它们的触发条件，维持。
台账文件｜issue-20261119.archive.md 仍缺失。请测试者提交当前改动后执行 issuemd sync issue-20261119.md --archive-lost（先加 --dry-run 预览），之后 check --strict 应不再报 W278。
```

### Round 167 — 测试者 6 条新问题：停掉的 agent 会被记住（#461/#458）；同一条规则只留一处（#450/#451/#459/#460）；网络指南补发布前说明（#457）

**起因。** 台账在 Round 166 之后新增 6 条（#450、#451、#458、#459、#460、#461），#457 部分解决。逐条对照代码全部属实。共同根因：同一条规则在不同地方各写一份，或者一个本该持久的事实没有存（停掉就忘了运行时）。用户要求先想「从一开始就有这个需求会怎么设计」，再按整体最优做，并授权本轮改写判据、必要的付费真跑、合并并推送 origin main。

**做了什么（分支 round-167，已合并到 main）。**
- #461 停掉的 agent 会被记住（spec `docs/superpowers/specs/2026-12-20-cafe-remembered-agents-design.md`，独立评审 rev.2，plan 在 `docs/superpowers/plans/2026-12-20-cafe-remembered-agents.md`）：
  - 模型和团队成员一致：`cafe barista stop` 是暂停。人停掉一个普通 agent 时，它怎么跑的（运行时、写权限、模型、TUI）写入新状态表 `barista_last`，key 是该 agent `.cafe` 的真实路径（和 Codex 会话加入用的 `cafeFileOf` 同一条规则），只有 `stop()` 一处写。升级前就在跑的 agent 第一次 stop 也会被记住。
  - 不带参数的 `cafe barista start` 按上次原样启动；不写 `--agent` 时运行时默认为上次的；只要给了任何参数，就完全按给的参数（`--model m` 单独给会以只读启动）。解析结果和显式请求走同一套校验；远程调用恢复一个上次可写的 agent 会被拒绝并说明原因。
  - `GET /api/baristas/stopped` 列出已停的 agent（旧 daemon 返回 404，CLI 当作没有），只在 `.cafe` 确实不存在（ENOENT）时清理记录。`cafe barista list` 显示 stopped 行和恢复命令；`--json` 形状不变（仍只有 worker）。
  - 为什么单开一张表而不是在 `barista_specs` 里加 stopped 标记：老版本 daemon 启动时会拉起 `barista_specs` 里的每一条，回退版本就会把人停掉的 agent 偷偷启动。新表老版本看不到，回退后只是忘掉记忆（就是以前的行为）。
  - 「新表到不了老 Home」这个坑从根上消掉了：daemon 的 Store 每次打开都跑一遍 `stateSchema()`（全部 `CREATE TABLE IF NOT EXISTS`）。带写入保护的表（task_stops 等）照旧由第一次写入抬高 writer floor；新增测试：老 Home 删掉表后重开会补回，空的 task_stops 不抬 floor，第一次 stop 才抬。
- #458 一个「怎么让 agent 来回答」的函数 `startAgentNext()`（`packages/cli/src/start-next.ts`），`cafe agents`（没人在线）和 `cafe ask`（`no_online_barista`、`unknown_team`，文本和 `--json next`）共用。顺序：按名字或当前目录找到已停的 agent → 直接 `cafe barista start`（不需要 `--agent`）；当前目录 `.cafe` 是团队名册 → `cafe team start`；是提问方身份 → 说明 agent 在各自项目目录里；问的是别人的名字 → 让人去那个目录启动；什么都没有但停过一个 agent → 指向它（几个则指向 `cafe barista list`）。有 `.cafe` 的目录不再建议 `cafe init --yes`。Root 断开时保留「先查 Root」。
- #450 `cafe wait/follow` 改用共用的 `relayUnverified()`。
- #451 协议新增 `addressOn(meta, live)`：在线地址优先，否则用 Thread 记录的地址。CLI 列表行、`cafe thread` 详情、事件描述、daemon 的两个私有函数（合并为一个）和精确结果（`/result`、`cafe wait --order`，分支评审发现的漏处）都用它。
- #459 `cafe root test` 先用 `hubLink()` 分类，措辞用 doctor 的 `rootCheck()`：本机是中心、单机、停掉的中心都退出码 0；只按 Host ID 固定中心且 daemon 停掉时提示先启动 daemon；旧 daemon 不报 `rootExpected` 时用配置补。
- #460 未知命令和 Commander 解析错误的下一步也写进 message，`--json` 出口一处拆成 `next`（解析错误指向 `cafe <子命令> --help`），文本里 `next:` 总在最后一行。
- #457 网络指南（中英）补 until-published 说明；CONTRIBUTING 改为「在发布提交里、打标签之前删掉所有说明」，因为打包后的 README 链接到标签下的指南，发布后再删会让标签上的指南永远说没发布。

**评审。** spec 独立评审：无 CRITICAL，8 条 IMPORTANT 全部采纳（key 用 `.cafe` 真实路径、stop 唯一写入点、不在 `put()` 里自动建表而在打开时补表、单独路由、只在 ENOENT 时清理、`--agent` 默认沿用）。分支独立评审：无 CRITICAL，3 条 IMPORTANT 全部采纳（精确结果漏处、在别的目录也能看到已停 agent、新 CLI 配旧 daemon 时 root test 用配置），MINOR 采纳 5 条；不采纳：`barista list --json` 加 stopped（会改 JSON 形状）、`--to name@别的主机` 也比对主机（收益小）。

**#348 复核（未改，等用户决定是否解冻）。** 本机真实数据复现：委派过子任务的会话（`01M8Y9M0PA3DYE07BVYB2STXGZ`）里，最终答复和随后的「(result report)」全文相同，`cafe thread` 显示两遍。它在 Round 113 冻结的「去重」范围里。建议：只做显示层、一条协议规则（report 文本与同一 Order 同一 agent 的最后一条最终答复相同时，显示为「结果报告：同上」），CLI 的 4 处渲染和 Web 共用；存储去重涉及复制事件和 taskReported 判断，继续冻结。

**门禁与走查。** 完整门禁 `gate:release` 7 步全过：完整回归 430 个文件、2973 个测试通过（3 个跳过，0 失败）、multi-Host 压测、页闸门、routing eval、authority drill、全新 Home 冒烟、从 npm 0.1.5 升级的冒烟；`test:claude-plugin` 10/10；`build:web` 通过；typecheck 通过。第一次完整回归记 1 条不稳定（新测试假设可写 worker 立即停完，实际要等它退出才释放目录），已改为等它停完。发布包走查（`npm run release:pack` 装进草稿区 prefix，独立 `CAFE_HOME`，端口 47910/47911，3 次 Codex 付费）：`--agent codex` 启动并回答 → `barista stop` → `barista list` 显示 stopped 和恢复命令 → 项目目录和别的目录里 `cafe agents`、`cafe ask`（文本与 `--json`）都给「start proj again as it last ran (codex): cafe barista start…」，没有 `cafe init` → `daemon restart` 后记忆仍在 → 不带参数 `cafe barista start` 起的是 codex 并回答 → 从 Claude Code 环境提问（`personSent: true`）后 `cafe wait` 不再打印 claimed relay → 停掉后 `cafe threads` 仍显示 `proj#1@…` → 单机 `cafe root test` 返回 0「this machine only」→ `cafe --json nosuchcmd` 带 `next: cafe --help`、`--json barista lsit` 带 `next: cafe barista --help`。走查结束停掉了临时 daemon。

**下一步 / 等人。**
- **发布 0.2.0（owner，未执行）**：用户没有授权本轮 `npm publish`。顺序已改：在 main 上做一笔「发布提交」删掉 README.md、README_zh.md、docs/index.html、docs/guides/network.md、docs/guides/network_zh.md 里全部 `<!-- until-published -->` 段（`git grep -n until-published`）→ 对这笔提交打 `v0.2.0` 并推送 → `npm run gate:release`（或复用 `release/`）→ `npm publish ./release` → `gh release create v0.2.0 --notes-file docs/releases/v0.2.0.md`。发布后让测试者按新 README 从 npm 全新安装走一遍。
- **#348 是否解冻**（用户决定）：见上面的复核和建议。
- #409 受看护仓库和费用上限；#376 等测试者在 ssh1 复测；台账归档丢失由测试者执行 `issuemd sync issue-20261119.md --archive-lost`。
- 可选（未做）：`barista list --json` 加 stopped（要改 JSON 形状）；`--to name@别的主机` 匹配已停 agent 时比对主机；人想永久移除一个已停 agent 时只能删目录或用别的参数覆盖（没有 forget 命令，按「默认优先、不加开关」）。

**给台账维护者的建议。**

```text
#461｜建议「已修」P2。cafe barista stop 现在是暂停：人停掉一个 agent 时，它的运行时、写权限、模型和 TUI 记在 daemon 的新状态表里（key 是该 agent 的 .cafe 真实路径），daemon 重启后仍在；不带参数的 cafe barista start 按上次原样启动，不写 --agent 时默认沿用上次的运行时，显式参数优先；cafe barista list 显示 stopped 行和恢复命令；老 Home 打开时自动补表。复测：cafe barista start --agent codex → cafe barista stop → cafe daemon restart → cafe barista list（应有 stopped codex）→ 不带参数 cafe barista start（应起 codex 并能回答）。判据 1–4 均满足（判据 2 的老 Home：daemon 每次打开补建缺失的状态表，不抬高 schema 写者下限）。
#458｜建议「已修」P2，并改写判据 3。cafe agents 和 cafe ask 共用一个下一步函数（文本和 --json next 一致）：已停的 agent（按 --to 名字或当前目录，不在那个目录也能找到）→ cafe barista start（不需要 --agent）；团队名册目录 → cafe team start；问别人的名字 → 去那个 agent 自己的目录启动；有 .cafe 的目录不再建议在当前目录执行 cafe init --yes；Root 断开时仍先让人查 Root。判据 3 建议改为：「.cafe 为团队名册时 next 指向 cafe team start；customer 身份说明 agent 在各自项目目录里运行，不建议在当前目录执行 cafe init」（customer 提示里会提到「在项目目录里 cafe init --yes 再 cafe barista start」，这是对另一个目录的指引）。复测：已有 .cafe 的目录里 cafe barista stop 后运行 cafe agents、cafe ask --to <名字> hi、cafe ask --json --to <名字> hi；再到别的目录各跑一次。
#450｜建议「已修」P2。cafe wait / cafe follow 改用共用的 relayUnverified()：personSent 或已认证 Agent 不再打印 claimed relay (unverified)，陌生 key 仍打印；新增 CLI follow 测试覆盖三种情况。复测：重跑 probes-20261220-r190/cli-relay-probe.mjs，本人 key 的 cafe wait 不应再有该行。
#451｜建议「已修」P2。协议新增 addressOn()（在线地址优先，否则 Thread 记录的地址：targetStates、replies、declines、followupOutcome、earlierAddresses），cafe threads / channel threads 的列表行、cafe thread 详情和 daemon 共用；分支评审还发现精确结果（/result、cafe wait --order）对离线回答者也丢地址，一并修复并加测试。复测：重跑 probes-20261220-r190/thread-row-probe.mjs，targetStates-only 应显示 dev#1@U-V6DYPJ6V-0002；无记录地址仍显示 an agent no longer online，不出现内部 ID。
#459｜建议「已修」P2。cafe root test 先用 hubLink() 分类、用 doctor 的措辞：本机是中心节点（daemon 在跑或停掉但 mode: root）、单机都退出码 0；只按 Host ID 固定中心节点且 daemon 停掉时提示 cafe daemon start 后再测，不再报 no root configured；新 CLI 配还没重启的旧 daemon 时用配置判断。online / refused / 不可达的原有行为不变。复测：重跑 probes-20261220-r191/r191-probe.mjs 和 r191-probe2.mjs，以及真实 Root 上的 cafe root test。
#460｜建议「已修」P3。未知命令的下一步和其他报错一样写在 message 里，--json 统一拆成 next；Commander 解析错误（拼错子命令、缺参数）也带 next: cafe <子命令> --help；文本输出里 next 总在最后一行。复测：cafe --json nosuchcmd 应为 {"error":"unknown_command","message":"unknown command 'nosuchcmd'","next":"cafe --help","suggestions":[]}；cafe --json barista lsit 的 next 为 cafe barista --help。
#457｜维持「部分解决」P3，发布后关闭。network.md / network_zh.md 已补 until-published 说明；CONTRIBUTING 改为在发布提交里、打标签之前删掉所有说明（否则打包后 README 链接到的标签版指南会永远写着「还没发布」）。等 owner 发布 0.2.0 后复测：按 README 从 npm 全新安装，cafe --version 为 0.2.0，main 上 git grep until-published 无结果。
#348｜维持「延后」，补复核证据。Round 167 在本机真实数据上复现：委派过子任务的会话 01M8Y9M0PA3DYE07BVYB2STXGZ 里，最终答复和随后的 (result report) 全文相同，cafe thread 显示两遍。属于 Round 113 冻结的去重范围，等 owner 决定是否解冻；建议只做显示层（报告与同一 Order 同一 agent 的最后一条最终答复相同时显示为「同上」）。
#376｜维持「部分解决」P0。Round 167 复制、存储写路径和 legacy 重放零改动（新增的只有 barista_last 状态表和打开时补建状态表）；仍等测试者在 ssh1 升级到当前 main 后现场对账。
#409｜维持「部分解决」P2。team-goals 指南与规格零改动；仍等 owner 指定受看护仓库和费用上限。
复核（不改）｜#18、#27、#33、#39、#73、#299、#328、#329、#330、#332、#343、#346、#349、#378：本轮改动不碰它们的触发条件，维持。
台账文件｜issue-20261119.archive.md 仍缺失，请测试者提交当前改动后执行 issuemd sync issue-20261119.md --archive-lost（先 --dry-run），之后 check --strict 应不再有 W278。
```

### Round 166 — 发布候选：门禁验证从 0.1.5 升级；文档只描述 main；发布包走查修掉 root test 误报、离线名字报「unknown target」、skill 太长

**起因。** 台账开放项只剩 #376（等 ssh1）和 #409（等 owner）。本质问题不是找不到缺陷，而是修复到不了用户：npm 上的 0.1.5 是 2026-11-25 发的，到本轮 main 已领先 1408 个提交，README 装的就是 0.1.5，Round 159–165 修的新手问题真实用户一个都没拿到；README 一边钉 0.1.5、一边说指南对应源码，是「两份事实」。上一轮的走查用的是链接到源码的全局 cafe，测的是没人在跑的东西。

**用户决定（本轮）。** 按 agent 建议做：先做发布候选和升级检查，再用打好的包走查（A 多机、B 从 agent 里用 cafe，各最多 3–4 次付费），`npm publish` 留给 owner；台账归档文件丢失按「先 dry-run 给人看、由测试者执行」处理；做完 local merge 并 push origin main。

**阶段 1：发布门禁和文档（`9a4731ee`）。**
- 先实测：真实 npm 0.1.5 建的 Home（一问一答 + 一个 Codex agent），用当前代码直接打开，迁移到 schema v12，旧会话在、agent 自动回来、能继续回答。
- `test:release --upgrade-from published`：装 npm 上比当前版本旧的最新版，建 Home，停掉，然后整套冒烟都在升级后的 Home 上跑，另加「旧会话还在」「旧 agent 在新版回答」。`gate:release` 多一步跑它；CI 仍只跑全新 Home（不每次推送都下载 npm）。
- README、network 指南、`docs/index.html` 不再钉 0.1.5；main 的文档只描述 main，打包时 README 链接改写到自己的 tag（原有机制）。发布说明草稿 `docs/releases/v0.2.0.md`（升级步骤：所有机器一起升，`cafe update apply` 跨不了协议，用 `npm install -g`；破坏性变化：协议 7、`cafe mcp` 删除、`thread --rm` 等搬到 `cafe delete`/`abandon-copy`）。
- `cafe --help` 的快速上手改成和 README 一致，去掉 Round 165 已不需要的 `--root` / `config set mode root`。
- doctor：omp 扩展缺失只在用 omp 时告警（Round 164 规则漏了 omp）。

**阶段 2：发布包走查（`62219592`）。** 两个子 agent 用 `npm pack` 出的 0.2.0 装进隔离 prefix：A 同一台 Mac 两个 Home 照 network 指南走（3 次 Codex 付费），B 隔离 HOME 下 `cafe skill install` 后让 `codex exec` 通过 cafe 提问（4 次付费）。都没有 blocker，主流程都通。修了：
- `cafe root test` 在 daemon 和 doctor 都说在线时报 `ERR_SSL_WRONG_VERSION_NUMBER`：子机会把 hub 的主端口地址存成 `root`（连接时 daemon 用 `tlsAddressOf` 问出 TLS 端口），root test 却直接对它做 TLS。现在 daemon 在跑且已连上就以 daemon 的连接为准（同 #428），否则用 daemon 同一个 `tlsAddressOf` 解析。回归测试在旧代码上复现了走查的原文。
- 按名字问一个离线的 agent 报 `unknown target`、指向 `cafe team status --all`：子机 Root 断开时说是 Root 的问题（`hubOffline`），一个在线 agent 都没有时报 `no_online_barista`；`cafe agents` 在有 `.cafe` 的目录里提示启动这个 agent 而不是 `cafe init`。
- skill 17 KB 每次全读：拆成 ~7 KB 的提问核心 `SKILL.md`，团队/observer 在 `references/teams.md`，运维/配置/`.cafe` 格式在 `references/operate.md`；修正「命令会自动启动 daemon」（人停掉的不会）、`?before=`（实为 `--before <eventId>`）、`usually cafe#1`。
- `--json` 报错的下一步单独放 `next` 字段。
- doctor：人停掉的 daemon 是 warn 并说明，没运行说「not running」而不是 fetch failed，没 hub 不再报「hub status unknown」；omp 只在有 `~/.omp/agent` 时算在用（doctor 自己跑 `omp plugin list` 会建 `~/.omp/natives`，用 `~/.omp` 判断是自我应验），不在用时不再启动 omp 进程。
- 小处：等待中的 ask 第一行带 Order ID；`root show` 标注「CA fingerprint:」；邀请说「expires in 30 minutes, at hh:mm」；没送出的会话显示 `→ nobody`；agents 指南去掉 MCP `cafe_ask` 和「Round 160/161」字样。
- 走查里不改的：同一台 Mac 上第二个 Home 要分别设 `port` 和 `security.tls.port`（只影响测试，报错已给出命令）；有 `~/.pi` 的账号对 pi 扩展告警（真实在用）；doctor 的 ok 行带可选 `next:`；agent 里跑的 ask 记为 `claude-code`（文档化行为）；doctor 的 claude 只查版本不查登录；取消后的目标显示 `acked`（下一行已写 cancelled）；`cafe init` 不提 `daemon start`（`barista start` 会顺手启动）。

**阶段 3：分支独立评审（无 CRITICAL，`485264a1`）。** 采纳全部 IMPORTANT：
- 0.2.0 上 npm 之前 main 的 README 会让人装到 0.1.5 却照 0.2.0 操作：README/README_zh/站点在 `<!-- until-published -->` 标记之间说明并给源码安装和 0.1.5 README；`build-release` 打包时删掉这段，`test-release` 断言包里没有。**`npm publish` 之后要立刻从 main 删掉这三处标记段**（CONTRIBUTING 已写）。
- `next` 拆分只移 `next:` 那一行（`splitNext`），后面的 `warning:` 留在 message。
- Root 断开时，本机名字拼错先给「did you mean」，不怪 Root；「Root 应在但断开」在 `explicitDecision` 里只算一次（`hubDown`）。
- 「启动这个 agent」的提示写明 `--agent`（单独 `cafe barista start` 跑的是 pi，停掉的 agent 不记得原来的运行时），目录按需加引号。
- MINOR 采纳：root test 先看 daemon 连接再要求 `config.root`；`--upgrade-from` 显式版本必须更旧、旧 daemon 10 秒没退就失败；`cafe reply` 移进 operate.md；开着但还没选目标的会话显示 `→ (choosing)`。不采纳：给 CliError 加 `next` 字段（几十处报错拼 `\nnext:`，出口一处拆分足够）；stopped 两处措辞共用一个常量（语境不同）。

**门禁。** 完整门禁 `gate:release`：multi-Host 压测、页闸门、`routing:eval` 74/74、authority drill、全新 Home 冒烟（含本机 pi/omp 的只读探针）和「从 0.1.5 升级」冒烟全部通过；完整回归第一次红 1 条（`teams-api` 期望空网络里问不存在的名字报 `unknown_team`，按本轮规则应为 `no_online_barista`，测试改为两种情况各断言），重跑：427 个文件、2947 个测试通过，3 个跳过，0 失败；typecheck 通过。没改 `service.ts`/`service-job.ts`/`groups/daemon.ts`，不需要看 native-service。复制和存储写路径零改动。

**下一步 / 等人。**
- **发布 0.2.0（owner）**：在 main 上打 `v0.2.0` tag 并推送 → `npm run release:build`（或用门禁刚建好的 `release/`）→ `npm publish ./release` → `gh release create v0.2.0 --notes-file docs/releases/v0.2.0.md` → 立刻删掉 README.md、README_zh.md、docs/index.html 里 `<!-- until-published -->` 段并推送。发布后让测试者按新 README 从 npm 装一次。
- 台账归档文件 `issue-20261119.archive.md` 磁盘和测试者仓库 git 历史里都没有（从未提交过）。`issuemd sync issue-20261119.md --archive-lost --dry-run` 已预览：360 处指针改成「外移内容已丢失」说明行。台账是测试者的文件且有未提交改动，由测试者执行。
- 候选（需设计）：`cafe barista stop` 忘掉了这个目录用的运行时，之后不带 `--agent` 的 `cafe barista start` 会起 pi。根本修法是记住最后一次的 spec（新持久状态，注意「新表到不了老 Home」的坑）。
- #409 选定受看护仓库和费用上限；#376 等测试者在 ssh1 复测。

**给台账维护者的建议。**

```text
#376｜维持「部分解决」P0。Round 166 复制、存储写路径和 legacy 重放零改动；仍等测试者在 ssh1 升级到当前 main 后现场对账（先备份 cafe.db 和 -wal，看 /api/health 的 replication.recentRejections 为空、skipped 无 bad_identity、4 个旧 Thread 的 order.routed 到齐）。
#409｜维持「部分解决」P2。team-goals 指南与规格零改动；仍等 owner 指定受看护仓库和费用上限。
#330｜维持「延后」。Round 166 只改了 README 和指南的安装版本说明，docs 与台账归档仍按 owner 决定延后。
复核（不改）｜#299、#348、#332 以及 #18、#27、#33、#39、#73、#328、#329、#343、#346、#349、#378：本轮改动不碰它们的触发条件，维持。
新条目（Round 166 已修，建议以「已修」录入）｜cafe root test 在 daemon 和 doctor 都说中心节点在线时报 cannot establish TLS（ERR_SSL_WRONG_VERSION_NUMBER）：中心节点重启后，子机会把它的主端口地址存成 root（daemon 连接时会再问出加密端口），root test 却直接对这个地址做 TLS。现在本机 daemon 在跑且已连上时以它的连接为准，否则用 daemon 同一条规则解析地址。复测：两台机器（或同机两个 Home）组网后，在中心节点上 cafe daemon stop 再 cafe daemon start，等子机自己连回后在子机上运行 cafe root test，应显示 online；再停掉子机的 daemon 运行一次，也应显示 online。
新条目（Round 166 已修）｜按名字问一个当前不在线的 agent 时只报 unknown_team: unknown target，并指向 cafe team status --all，让人以为名字写错了：一种是子机连不上中心节点（别的机器上的 agent 只能通过中心节点看到），一种是 agent 被停掉、网络上一个在线 agent 都没有。现在前者说中心节点连不上并指向 cafe root test，后者报 no_online_barista「no agent is online」；名字和在线 agent 很像时仍先给 did you mean；在有 .cafe 的目录里 cafe agents 提示用 cafe barista start --agent 启动这个 agent，而不是 cafe init。复测：单机 cafe barista stop 后运行 cafe ask --to <名字> hi 和 cafe agents；子机在中心节点停掉时运行 cafe ask --to <另一台机器上的 agent 名字> hi。
新条目（Round 166 已修）｜cafe skill 的 SKILL.md 有 17 KB，agent 每次用 cafe 都整份读入，大半是团队、observer、connector、证书内容；还写着「命令会自动启动 daemon」（人 stop 之后不会）、翻页用 ?before=（CLI 实际是 --before <eventId>）、usually cafe#1。现在 SKILL.md 约 7 KB，只含提问需要的内容，团队和运维内容在 skills/cafe/references/ 下按需读取，上述三处已更正。复测：cafe skill install 后在 Codex 里用 codex exec 让它通过 cafe 提一个问题，看它是否只跑一次 cafe ask 并带回答案；wc -c 看 SKILL.md 大小。
新条目（Round 166 已修）｜--json 报错时下一步混在 message 里（换行后跟 next:），agent 要自己解析字符串。现在单独放在 next 字段，后面的 warning 行仍留在 message。复测：cafe daemon stop 后运行 cafe agents --json，应输出 {"error":"daemon_stopped","message":"…","next":"cafe daemon start"}。
新条目（Round 166 已修）｜cafe doctor 在 daemon 被人停掉时说 not reachable … fetch failed（像崩溃），没设中心节点也报 warn root hub status unknown；在只用 Codex 的机器上对 omp 一直报 warn（doctor 自己运行 omp plugin list 会创建 ~/.omp，又被当成「在用 omp」）。现在停掉的 daemon 显示 warn 并说明是有人 stop 的，没运行显示 not running，没中心节点显示 ok「this machine only」；omp 只在有 ~/.omp/agent 或本机跑着 omp agent 时检查。复测：cafe daemon stop 后运行 cafe doctor；在没有用过 omp 的账号下运行两次 cafe doctor，都不应出现 omp 行。
新条目（Round 166 已修）｜小处：等待中的 cafe ask 第一行只有 thread 没有 order（文档却要求保存两个 ID）；cafe root show 的指纹行没有标签；邀请只写 expires 4:06:30 AM 没有日期；没送出的会话在 cafe threads 里显示 → -；cafe --help 的快速上手还教 --root 和 config set mode root；agents 指南还提到 MCP 的 cafe_ask 和「Round 160/161」。现在分别为 thread … (order …)、CA fingerprint: sha256:…、expires in 30 minutes, at hh:mm、→ nobody（还在选目标时为 → (choosing)）、和 README 一致的快速上手、去掉 MCP 残留。
新条目（Round 166 已修，发布流程）｜发布门禁 gate:release 只在全新 Home 上冒烟，没人验证过从已发布版本升级。现在多一步：先用 npm 上更早的最新版（目前 0.1.5）建 Home（一问一答 + 一个 Codex agent），再用新包打开，整套冒烟都在升级后的 Home 上跑，并确认旧会话保留、旧 agent 在新版继续回答。本轮实跑通过。
待 owner 决定（不是缺陷，进行中）｜npm 上仍是 0.1.5。README、指南和站点已改为安装最新版，并在 0.2.0 上 npm 之前用一段可自动剥离的说明提示「暂时请从源码安装或看 0.1.5 的 README」；发布包里不带这段，门禁会检查。owner 执行 npm publish 后删除这段即可。发布后请按 README 从 npm 全新安装走一遍。
不改（走查发现，说明原因）｜同一台机器跑第二个 Home 要分别设 port 和 security.tls.port（只影响测试，报错已给出命令）；有 ~/.pi 的账号对 pi 扩展告警（确实在用）；doctor 的 ok 行带可选的 next 提示（是给想扩展的人看的，结尾一行已说明是否全部通过）；从 Claude Code 的 shell 里运行的 ask 记为 claude-code（文档化行为）；doctor 的 claude 行只查版本不查登录（登录检查要调用模型服务）；取消后的会话里目标显示 acked（下一行已写明 cancelled）。
建议（需设计，未做）｜cafe barista stop 会忘掉这个目录上次用的运行时，之后不带 --agent 的 cafe barista start 起的是 pi，README 用户（Codex）容易起错。现在提示里写明了 --agent；根本做法是记住最后一次的启动参数，需要新增持久状态，留到下一轮设计。
台账文件｜issue-20261119.archive.md 在本机磁盘和台账仓库的 git 历史里都找不到（从未提交过）。已用 issuemd sync issue-20261119.md --archive-lost --dry-run 预览：360 处外移指针会改成「外移内容已丢失」说明行，表格行和判据不受影响。请测试者提交当前未提交的改动后执行（去掉 --dry-run，按它打印的 next 命令），之后 check --strict 应不再有 W278。另请补录 Round 165 和 Round 166 的新条目。
```

### Round 165 — 谁发邀请谁是中心节点；新用户走查修掉单机「进行中」误报、stop 不停、自己的 agent 被标「未验证」等

**起因。** 台账开放项只剩 #376、#409（外部条件）和 #386、#431（Round 159/163 已修，测试者的台账停在 Round 158 的代码）。用户要求从头想「有没有本质上更好的方案」：#386 争的是角色存在哪，更根本的问题是新用户为什么要先懂「Root」、先敲 `--root`。实测：不加 `--root` 起 daemon 再 `cafe host invite`，只有一行 `not_root`，没有下一步。另派一个只读 README 的子 agent 当新用户在隔离 Home 走单机流程（3 次付费 Codex 提问），找出 13 条。

**用户决定（本轮）。** 按 agent 建议和顺序做；批准改写必要判据、必要的付费真跑；spec 需独立评审；每阶段可提交；做完 local merge 并 push origin main。瞬时错误自动重投**不做**（Claude Code 在 StopFailure 前已自己退避重试，且 Claude 侧没有「动没动手」的信号，重投可能做两遍；Round 161/162 的失败措辞才是正解）。

**阶段 1：谁发邀请谁是中心节点（`c7db36e2`）。** spec `docs/superpowers/specs/2026-12-20-cafe-hub-by-invite-design.md`，独立评审 approve with changes（1 CRITICAL + 5 IMPORTANT 全采纳，见 spec 末节）。
- `cafe host invite` 在单机上：存 `mode: root`，daemon 在跑就重启（报出进行中的会话数），没跑就以 Root 启动，第一行说明本机成为中心节点并给出撤销方法；已设了别的中心节点（`usesHub`）的机器拒绝并指向那台；`--replace` 不提权；`CAFE_DAEMON` 指向别处时拒绝。
- `cafe daemon start --root` 对正在跑的普通 daemon 原来只改配置不重启（#384 的老坑），现在同一个 `becomeRoot` 会重启。
- 评审发现的两处原有缺陷一并修：TLS Root 降级为普通 daemon 后仍把自己当成中心节点（`setLocalHostIdentity` 清掉等于自身的 `rootHostId`）；加密 Home 上 mDNS 会把 `config.root` 指向一个只接受登记机器的中心节点（现在只记日志说明怎么加入）。
- `usesHub(config)` 一处定义，invite、`cafe init`、`cafe doctor` 共用；`HUB_OPTION_ADVICE` 改为「在要当中心的机器上 `cafe host invite --name <machine>`」。Web 单机网络页说明怎么加机器。指南、SKILL.md 去掉先 `--root` 的步骤。
- 实跑：Mac 上两个隔离 Home，A 直接 invite（提权 0.7 秒），B 用打印的命令 connect 后在线；B 再 invite 被拒并指向 A。

**阶段 2：新用户走查的修复（`3dfd3c4c`、`9238d43b`、`39d86d4d`、`61d7337a` 及后续两笔）。**
- 单机 Web 打开已答完的会话变成「进行中 · 任务状态不完整」（默认单机用法都中）：`childView` 把没有中心节点的机器当成「中心节点掉线、数据不全」。现在 `!expectsRoot()` 和 Root 一样视为完整。重复的「Task status: Task status is…」措辞也改了。
- `cafe daemon stop` 后 `cafe agents`/`cafe ask` 静默重新拉起 daemon，还说 no agents yet 让人去 init：现在 stop 留 `daemon.stopped`，只需要 daemon 的命令和 pi 扩展会说已停止并给 `cafe daemon start`；隐式启动会在 stderr 说一句；托管 agent 还在启动时 `cafe agents` 说正在启动而不是没有。
- 本人的 Claude Code/Codex 代问被标「claimed relay (unverified)」：`personSent` 记下「用本人凭据发出」，只有没人负责的代问才标未验证。
- 其余：`--to` 拼错名字给下一步；`daemon status` 不再说 mDNS discovery、不显示 registry 版本；没 daemon 时 `config set` 说启动时生效（实跑发现并修了自己引入的空 Home 回归）；加入建议去掉 169.254/198.18（代理 TUN 地址）；Web「停止等待」改「取消这个问题」、英文冒号、团队/设置/Live 空态措辞；`cafe init` 只给 README 的两步；`cafe threads` 下线 agent 显示记录的地址；network 指南说明 Cafe Home、指纹在加入方核对。
- 走查里不改的：Mine 计数是「等你回答的问题数」，不是会话数（设计如此）；Web 取消后 CLI 显示「cancelled by <提问者地址>」（同一个人的凭据，daemon 分不清是 CLI 还是浏览器，语义正确）；`daemon status` 在没运行时退出码 0；doctor 的 Web 构建过期提示只出现在源码目录。

**阶段 3：分支独立评审（approve with changes，`086e0d77`）。**
- IMPORTANT 采纳：任何格式合法的 owner key 都会得到 `humanClarifications`，所以由它推出的「本人发出」可以被随便一把新 key 冒充。改为 `Order.personSent` 只在 key 属于本 Home 的人（`isHomePerson`：CLI key 或关联到它的设备）时设置；「代问是否未验证」只有 protocol 的 `relayUnverified()` 一处，Web、精确结果、等待响应头共用。Round 165 之前的会话保持原标签。
- 其余采纳：stop 先写 `daemon.stopped` 再请求关闭（失败则撤回），避免和顺手启动的 daemon 竞争；`cafe barista start`、`cafe web` 算人主动启动；进行中会话超过 100 显示 100+；多个离线目标去重；`cafe agents` 说「在运行但还没注册」；提权后重启失败说明 mode 已保存。

**门禁。** 完整回归 （评审修正之后的最后一次）：425 个文件、2940 个测试通过，3 个跳过，0 失败；typecheck、Web build、`routing:eval` 74/74 通过。第一次完整回归红了 2 条：`config set` 的探测会联系旧端口上的 daemon（#382 的规则，改为看本 Home 的 daemon 锁），以及 TLS Web 地址列表跟着加入地址一起去掉了 198.18（测试期望改为与 `joinAddresses` 一致）。CI `native-service`（macOS、Ubuntu）在 round-165 分支跑过且通过（本轮改了 `groups/daemon.ts`）。没跑 `test:release`、多 Host 压测、写页闸门：不碰打包、复制和存储写路径（`thread-state.ts` 只多投影一个可选字段）。

**下一步 / 等人。**
- README 快速上手装的是已发布的 0.1.5，指南写的是源码 0.2.0（走查第 9 条）：要 owner 决定何时把 0.2.0 发布到 npm，发布后 README 改成 0.2.0 并去掉 network 指南里的源码安装步骤。
- #409 选定受看护仓库和费用上限；#376 等测试者在 ssh1 复测；用户是否在自己的 `~/.codex` 运行 `cafe codex install`。
- 本机真实 daemon 是 Root，本轮 `childView` 改动只影响非 Root；合并后已重启。

**给台账维护者的建议。**

```text
#431｜建议按「已修」关闭。Round 159 起 viewerReason 只剩 https、elsewhere、link 三种，「由 agent 或 MCP 发起」这条死路已删除；本 Home 的人（CLI 凭据和关联的浏览器）可以回答、取消、停止本机所有工作。台账里的现象是按 Round 158 的代码记的。
#386｜建议按「已修」关闭，并把判据改成结构不变量：角色只存在 config.yml 一处，不写进 launchd/systemd 定义（写进去会有两份真相，还要做不一致检查和旧定义迁移）；daemon install --root 和 daemon start --root 一样，在归属检查之后存 mode: root，安装失败也不回退（这是用户明确要的角色变更）；安装事务本身只管服务定义和作业。原生证据：CI 的 native-service 任务每次推送都在真实 macOS launchd 和 Ubuntu systemd 上跑 install --dry-run --root、install --root、崩溃重启、stop/start/restart、重装、uninstall。补充：Round 165 起人不必再知道 --root，在要当中心的机器上运行 cafe host invite 即可（见下方新条目）。
#353｜状态写的是「延后」，但 Round 162 已做 cafe codex install（Codex 会话自动加入）。建议改为「已修」。
#376｜维持「部分解决」，等测试者在 ssh1 升级后复测。本轮复制和存储写路径零改动。
#409｜维持「部分解决」，等 owner 指定受看护仓库和费用上限。本轮 team-goals 零改动。
#299｜本轮复核：截断时已提示总字数并给出 cafe thread 指路，维持。
#348｜本轮复核：本机 12 条结果汇报没有一条和最后一条回复同文，没有复现，维持。
#332｜本轮复核：原前提「需要真实 launchd 环境」现在 CI 已有，但默认的旧路径工作正常，也没有用户反馈；要搬进 CI 还得打两份发布包，维持延后。
复核（不改）｜#18、#27、#33、#39、#73、#328、#329、#330、#343、#346、#349、#378 从用户角度重看过，没有新的触发条件，维持。
新条目（Round 165 已修，建议以「已修」录入）｜多机设置要先懂 Root：不加 --root 起 daemon 后 cafe host invite 只报 not_root、没有下一步；daemon 已在跑时 cafe daemon start --root 只改配置不重启。现在在哪台机器上发第一份邀请，哪台就成为中心节点（存 mode: root，必要时重启 daemon，第一行说明并给出撤销方法）；已设了别的中心节点的机器拒绝并指向那台；daemon start --root 会重启成中心节点。顺带修了两处：TLS Root 降级为普通 daemon 后仍把自己当中心节点；加密网络上 mDNS 会把 root 指向一个只接受登记机器的中心节点（现在只记日志说明怎么加入）。复测：两台机器上按 docs/guides/network.md 走一遍，B 只运行 cafe daemon start 和 cafe host invite --name laptop，不运行 --root；A 运行打印的 cafe connect 后在线；再在 A 上运行 cafe host invite，应被拒绝并指向 B。
新条目（Round 165 已修）｜单机 Web 打开已答完的会话后显示「进行中」和「任务状态不完整」，会话一直留在进行中分组：没有中心节点的机器被当成「中心节点掉线、子任务数据不全」。复测：单机（mode: daemon、没有 root）问一个问题，答完后在 Web 打开它，应显示已回答，不出现「不完整」提示，也不在进行中分组里。
新条目（Round 165 已修）｜cafe daemon stop 之后，cafe agents、cafe ask 会静默重新拉起 daemon，并说 no agents yet、让人去 cafe init。现在 stop 会一直保持，这些命令说 daemon 已停止并给出 cafe daemon start；cafe daemon start、restart 或下次登录自启后恢复。没 stop 过时顺手启动会在 stderr 说一句；托管的 agent 还在启动时 cafe agents 说正在启动。复测：cafe daemon stop 后运行 cafe agents、cafe ask --to x hi、cafe barista list，都应提示已停止且端口没有监听；cafe daemon start 后恢复正常。
新条目（Round 165 已修）｜本人在 Claude Code 或 Codex 里通过 cafe 提的问题，在 Web 上每条都标「声称代问（未验证）」。现在用本人凭据发出的问题显示「代问」，只有没人负责的代问才标未验证。复测：在 Claude Code 里让它运行 cafe ask 提一个问题，Web 列表和会话里不再出现「未验证」。
新条目（Round 165 已修）｜新用户首跑的提示：--to 写错名字只报 unknown_team、没有下一步（现在给出 cafe agents）；daemon status 在没开 discovery 时显示 root: mDNS discovery、显示 registry 版本；没 daemon 时 cafe config set 说 restart required；邀请把代理工具的 198.18.x 虚拟地址列为备用地址；Web「停止等待」按钮实际是取消工作（改为「取消这个问题」）；英文界面里有全角冒号；cafe init 推荐 pi 命令并附中心节点建议；cafe threads 里下线的 agent 显示成内部 ID；network 指南没解释 Cafe Home、让人在 B 上自己和自己核对指纹。复测：在空的 CAFE_HOME 里按 README 快速上手走一遍，再按上面各项逐一看输出。
待 owner 决定（不是缺陷）｜README 快速上手安装已发布的 0.1.5，而指南写的是源码 0.2.0；新用户照 README 装完，指南对不上。需要 owner 决定何时把 0.2.0 发布到 npm。
台账文件｜cafe_dogfooding/issue-20261119.archive.md 仍然缺失，git 历史里也没有，已关条目的正文和判据读不出来（issuemd 报 W278）。请找回；确实找不回就用 issuemd sync issue-20261119.md --archive-lost --dry-run 预览后标记。另请补录 Round 160 到 165 小节里还没录入的新条目。
```

### Round 164 — 原生自启动验收进 CI；两机首跑走查修掉 8 处让人走错路的提示

**起因。** 台账开放项只剩 #376、#409（外部条件）和 #386、#431（已建议关闭）。用户问「有没有本质上更好的方案」：真实环境的问题（launchd/systemd、真实 OS、两台机器）一直靠人发现，原生服务实测 Round 121、126、128、132、134、135、163 至少手工做了 7 轮，每轮写一次性脚本，测试者再按 macOS、Linux 各复测一次。本轮把这部分变成 CI，再按指南当一回新用户走两机流程。

**用户决定（本轮）。** 同意推临时分支跑探针（已删）；按 agent 建议和顺序做；允许改写判据、必要的付费真跑；有 spec 要独立评审；每阶段可提交；做完 local merge 并 push origin main。

**阶段 1：原生自启动验收（`ad9d5952`、`67e5bb6b`）。**
- 探针：`macos-latest` 能 `launchctl bootstrap gui/501`，`ubuntu-latest` 的 `systemctl --user` 可用（bus 在 `/run/user/1001/bus`）。仓库公开，macOS 分钟不计费。
- `scripts/check-native-service.ts --real-service`：用生产 label（`dev.cafe.daemon` / `cafe.service`）驱动真实 `cafe daemon install/stop/start/restart/uninstall`，以 `launchctl print` / `systemctl --user show` + `/api/health` 为判据（不用 cafe 自己的读回）。已有 cafe 服务或没带 `--real-service` 时拒绝运行；finally 里卸载作业、删定义、macOS 再 `launchctl enable`。CI 新 job `native-service`（macOS + Ubuntu，Node 24），push main / PR / `workflow_dispatch` 都跑。**绝不在用户的 Mac 上跑**；本地 Linux 用 OrbStack VM，macOS 推分支后 `gh workflow run ci --ref <branch>`。
- 覆盖（两平台各 10–12 项）：dry-run --root 不改东西；install --root 后作业 PID = Health PID、isRoot；kill -9 后被服务管理器拉起；stop 后超过重启节流也不回来；start/restart 走作业；运行中重装保持 Root；uninstall 干净、二次 uninstall 说没装；macOS 禁用 label 的 install 和 start；Linux 无用户 bus；端口被另一个 HTTP 服务占用。
- 首跑发现并修复：
  - 端口被占时 install 5 秒后 rc 0、说 `not answering yet, see ~/.cafe/daemon.log`（路径写死）；托管 start/restart 等满 60 秒给泛泛的提示。现在一个 `awaitManagedStart`（`context.ts`）三处共用：记下 `daemon.stdout.log` 的偏移，等 Health，一旦出现新的 `cafe: …` 行就停，说原因、作业每 10 秒自动重试（`cafe daemon uninstall` 可停）、真实日志路径；install 以 `daemon_not_started` 非零退出但保留作业。实测 1 秒报出（原来约 110 秒）。另一个 daemon 占着本 Home 的租约（抢启动输了）时继续等赢家，抛错前再探一次。`startupReason` 只读偏移后最多 64 KiB。
  - macOS label 被 `launchctl disable` 时 bootstrap 报 `5: Input/output error` 外加 launchctl 的「Try re-running the command as root」（对用户级作业是错的建议）。install 是人明确要开机自启：检查通过后、bootstrap 前读 `print-disabled`，被禁用才 `launchctl enable` 并说明，不回滚（同 #386 角色）；解析不了的 override 列表不拦安装。`start` 只是「现在跑」：作业没加载（手工 bootout）时 bootstrap 定义；被禁用则 `service_job_disabled` + next，不替人启用。runner 统一去掉 run-as-root 那行。
  - Linux 没有用户 bus：原来说 `check CAFE_HOME`。现在 `serviceJobError`（`service-job.ts`）一处措辞，install/start/restart/update retarget/锁内操作都用：没有用户 manager → 真实登录或 `sudo loginctl enable-linger <user>`；有 manager 但 shell 没设 `XDG_RUNTIME_DIR`（`su`/`sudo -u` 的形状，CI 跑出来的）→ `export XDG_RUNTIME_DIR=/run/user/<uid>`。原生检查会照着建议做一遍并确认安装成功。
  - `SERVICE_RESTART_SECONDS` 一处定义 launchd ThrottleInterval、systemd RestartSec 和提示里的 10 秒。
- spec：`docs/superpowers/specs/2026-12-20-cafe-native-service-check-design.md`。独立评审：approve with changes，7 条全采纳（su 形状、租约竞争、阻塞的端口模拟器改成子进程、finally 恢复 enable、宽容解析、失败时也说明已解禁、spec 措辞）。注意：本阶段 spec 是和探索性实现一起写的，评审在第一版实现之后。

**阶段 2：两机首跑走查（`96347cb6`、`ef09343d`、`57a779fd`、评审修正 `21715864`）。** 按 `docs/guides/network.md` 走：Mac 上隔离 Root（另设端口、TLS、无 discovery），OrbStack Ubuntu 当子机，真实 TLS 邀请、真实 Codex 回答 + 追问（2 次模型调用）。主流程正常；修了让人走错路的提示：
- `cafe doctor` 在指南里只提问的机器上报 5 条 warning（codex、claude、pi 扩展、身份、skill）。现在 warning 只表示「这台机器在用的东西缺了或坏了」：codex/claude 只有本机有 Agent 在用（`/api/agents` 的 `agent` 字段，doctor 本来就拉）才 warn，否则 `ok … (optional)` 且带 `missing: true`；pi 扩展只有 `~/.pi` 存在或本机 Agent 用 pi/omp 时才 warn；skill 只有装了 codex 或 claude 才 warn；没有 `.cafe` 是 ok。`codex-join` 只在 codex 装了时显示。
- `cafe connect` 打印 Host/Root 的 ULID 和「restart required」，而新机器的 daemon 根本没跑。现在说 `joined the network as <host> through the Root at <addr>` 和 `next: cafe daemon start`（daemon 在跑才说 restart）；ID 只在 `--json`。邀请文字同步。
- 全新 Home 的 `daemon status` 显示 `migrated from v0`：建库不算迁移（v0 且已有表的老 Home 仍算）。
- Root 停了以后，子机 `cafe agents` 说 `no agents yet` 并建议在本机启动 agent；`cafe ask --to x@另一台` 说 `no online barista` 加同样的建议。现在 `cafe agents` 说别的机器的 agent 没列出是因为 Root 连不上（`next: cafe root test`）；显式地址指向另一台机器且 Root 不在线时，决策带 `hubOffline: true`，CLI 和 Web（`whyHubOffline`，中英）都说是 Root 的问题。
- `cafe root test` 原来只说 `fetch failed`。现在复用 daemon 的 `describeFetchError`：连接被拒 → Root 机器在但 cafe daemon 没监听，去那边 `cafe daemon start`；超时/不可达 → 检查 Root 机器是否开机、在同一网络。
- 独立评审（approve with changes，0 CRITICAL）采纳：`hubOffline` 只在 `expectsRoot()` 时设置（没配 Root 的 Home 不会被说成 Root 的问题，和 Web 的 hub link 同一规则）；doctor 的「本机在用的运行时」= 本机注册的 Agent ∪ `/api/baristas` 的托管 Barista（codex 没了导致 Barista 注册失败时仍然 warn）；doctor 多一个 `/api/baristas` 请求；同一函数上的文档注释合并。评审确认 `hubOffline` 跨版本安全：`RoutingDecision` 是默认剥离未知键的 `z.object`，决策不参与事件哈希。

**门禁。**
- 完整回归（最后一次，评审修正之后）：424 个文件、2926 个测试通过，3 个跳过，0 失败；typecheck、Web check + build、`routing:eval` 通过。第一次完整回归红了 1 条 `doc-comment-hygiene`（doctor.ts 两段文档注释叠在一起），修后重跑全绿。CI 上 `native-service` 两个平台在开发分支跑过 3 次，最后一次全绿（Linux 10 项、macOS 12 项）。
- 走查实跑：Mac 隔离 Root（端口 47911/47912、TLS、无 discovery）+ OrbStack Ubuntu 子机；真实 Codex 回答、追问各一次（付费，用户本轮允许）；修复后在 VM 上重走 connect、doctor、Root 停/起、agents、ask、root test，输出都符合预期。临时 Home、VM 里的代码和作业都已清理，OrbStack 已停。
- 没跑 `test:release`、多 Host 压测和写页闸门：本轮不碰打包、复制和存储写路径（store.ts 只改了建库时的 `migrated` 标记）。CI 会跑 `test:release`。

**已知边界（不做）。**
- macOS 上只占 `127.0.0.1:<port>` 的程序挡不住 daemon 的 `0.0.0.0` 绑定，本机客户端会连到那个程序：需要有人恰好在 cafe 端口上开 loopback-only 服务，罕见，不改。
- 原生检查不覆盖：登录/重启后自启、`cafe update` 改指向（需要发布布局）、真实模型、两台物理机。
- macOS 系统设置「登录项 → 允许在后台」关掉 cafe（BTM）是否等同 `launchctl disable`，没有环境验证。
- 端口被占时作业每 10 秒重试一次，直到原因消除或 uninstall；不做「预检拒装」，因为那会把 daemon 自己的端口检查复制一份到 CLI。

**下一步 / 等人。**
- 测试者复测 Round 160–164 的条目（见下方建议）。
- 用户决定：是否在自己的 `~/.codex` 运行 `cafe codex install`；#409 选定受看护仓库和费用上限。
- #376（ssh1）、#335、Discord：外部条件不变。

**给台账维护者的建议。**

```text
新条目（Round 164 发现并已修，建议直接以「已修」录入）｜原生自启动：1）端口被占时 cafe daemon install 返回 0 并说 not answering yet、指向写死的 ~/.cafe/daemon.log，托管的 start/restart 等满 60 秒才给泛泛的提示；现在三处都在 daemon 打印原因后立刻报出（实测 1 秒），说明作业每 10 秒自动重试、cafe daemon uninstall 可停，install 以 daemon_not_started 非零退出但保留作业。2）macOS 上 launchd 禁用了 dev.cafe.daemon 时 install 报 5: Input/output error 外加 launchctl 的「以 root 重跑」错误建议；现在 install 会重新启用并说明，start 遇到被禁用的作业给 service_job_disabled 和下一步，手工 bootout 后的作业 start 会重新加载。3）Linux 在 su / sudo -u 或无用户会话的 shell 里 install 说 check CAFE_HOME；现在分别给 export XDG_RUNTIME_DIR=/run/user/<uid> 或真实登录 / loginctl enable-linger。复测：CI 的 native-service 任务（macOS、Ubuntu）每次推送都在真实 launchd/systemd 上跑这些场景；手工复测可在一次性虚拟机里运行 node scripts/check-native-service.ts --real-service（会用正式的作业名，不要在装了 cafe 服务的机器上跑）。
新条目（Round 164 两机走查发现并已修，建议以「已修」录入）｜多机首跑的错误引导：1）只提问的机器 cafe doctor 报 5 条 warning（codex、claude、pi 扩展、身份、skill），现在只对本机在用的运行时告警，其余显示 ok 和 optional；2）cafe connect 打印 Host/Root ULID 并要求 restart，而新机器的 daemon 没在跑，现在说 joined the network as <host> 和 next: cafe daemon start；3）全新 Home 的 daemon status 显示 migrated from v0，已去掉；4）Root 停了以后子机的 cafe agents 说 no agents yet、cafe ask --to 别的机器的 agent 说 no online barista 并建议在本机启动 agent，现在都说是 Root 连不上（next: cafe root test），Web 同样；5）cafe root test 只说 fetch failed，现在说是 Root 的 daemon 没监听还是机器不可达，并给下一步。复测：按 docs/guides/network.md 用两台机器走一遍，然后停掉 Root 的 daemon，在另一台上跑 cafe agents、cafe ask --to <那台的 agent>、cafe root test。
#386｜Round 163 的建议不变（建议「已修」）。补充：Round 164 起 CI 每次推送都在真实 macOS launchd 和 Ubuntu systemd 上跑 install --dry-run --root、install --root、崩溃重启、stop/start/restart、重装、uninstall，测试者不必再按平台手工复测，可以凭 CI 的 native-service 任务记录关闭。
#431｜沿用 Round 160、163 的建议，按「已修」关闭。
#353｜Round 162、163 的建议不变；用户还没在自己的 ~/.codex 运行 cafe codex install。
#376、#409｜维持「部分解决」，外部条件不变：#376 等测试者在 ssh1 升级复测，#409 等 owner 指定受看护仓库和费用上限。本轮复制、存储写路径、team-goals 零改动。
复核（不改）｜延后和不改的条目（#18、#27、#33、#39、#73、#299、#328、#329、#330、#332、#343、#346、#348、#349、#378）重新从用户角度看过，没有新的触发条件，维持。
台账文件｜请录入 Round 160 到 164 小节里还没录入的新条目；cafe_dogfooding/issue-20261119.archive.md 仍然缺失，请找回并提交。
```

### Round 163 — #386 结构解：角色只在 config.yml 一处，安装事务不再碰它；macOS/Linux 原生实测

**起因。** 台账仍只有 4 条开放项：#376、#409 等外部条件；#431 Round 159 已修（台账里仍为「未决」，测试者是按 Round 158 的代码开的）；#386 在 Round 160 被说成「代码侧判据已满足，只差原生实证」。本轮核实后发现这个说法不准：`daemon install --root` 仍把 `mode: root` 写在安装事务里，`service.ts` 有约 50 行配置快照、回滚和备份代码，候选 daemon 可能已运行时又有意不回滚配置。台账提的修法（launchd/systemd 定义带 `--root`，以定义为准）会让角色有两份真相，还要加不一致检查和旧定义迁移。

**用户决定（本轮）。** 采纳 agent 的方案：`--root` 安装失败后这个 Home 仍是 root，不回退，输出说明自启动没装上；允许改写判据；允许必要的付费实测（本轮没用到）。

**改动（#386）。**
- 角色只在 `config.yml`。`daemon install --root` 和 `daemon start --root` 用同一个 `setConfigValue("mode", "root")`。
- `InstallHooks.root` 换成 `InstallHooks.prepare`：`installChecked()` 在所有归属和状态检查（Health 归属、作业读回、systemd 排队/过渡态）通过后、停旧 daemon 和改定义之前调用一次，从不回滚。
- 安装事务只管服务定义和作业：`restoreInstallFiles` → `restoreInstallDefinition`，`retainInstallPreimages` → `retainInstallPreimage`（只留定义），删掉 `setInstallRoot`、`ConfigChange`、`checkCandidateConfig`、`checkConfig` 和 `bootstrapUnloadedLaunchd` 的 `beforeBootstrap`。失败措辞从「definition and config」改为「definition」。
- CLI：角色已保存而安装失败时，错误末尾加 `Autostart was not installed, but this machine is now the Root (mode: root saved in config.yml); cafe daemon start runs it as the Root.`；成功时也说明；`--dry-run --root` 先打印 `# first: set mode: root in config.yml (kept even if the install fails)`，JSON 带 `setsRoot`。`docs/guides/operations*.md` 写明这条语义。
- `service.ts` 533 → 490 行；含测试合计净删约 30 行。
- 完整回归：423 个文件、2911 个测试通过，3 个跳过，0 失败，0 偶发，日志里没有 Unhandled；typecheck 通过。没跑 Web 构建、`routing:eval`、`test:release`、多 Host 压测和写页闸门：本轮不碰 Web、路由、打包、复制和存储（CI 仍会跑前三项）。
- 旧规格 `2026-12-15-cafe-managed-service-role-design.md`（角色写进定义）标为作废，没有实现；`2026-12-14-cafe-interrupted-install-design.md` 的角色部分标为作废。

**验证。**
- 先写测试再改；反向验证：把 `prepare` 挪到停旧 daemon 之后，顺序测试变红。
- 新不变量：所有安装失败路径下 `config.yml` 逐字不变（服务层从不读写它）；`prepare` 在检查之后、shutdown 之前；归属检查失败时 `prepare` 不运行。
- macOS 原生（隔离 `CAFE_HOME`、label `dev.cafe.test386`、端口 4799、明文、无 discovery）：launchd 拒绝 bootstrap（坏 plist）→ `service_install_failed`、`The failed installation was removed.`、定义已删、作业未加载、`mode: root` 保留、无备份目录；正常安装 → 作业加载、daemon `isRoot: true`；卸载后作业和定义都没了。
- Linux 原生（OrbStack 里已有的 `round128-native-check`，Ubuntu 24.04，systemd 255，用户 `cafecheck`）：正常安装 → `LoadState=loaded ActiveState=active UnitFileState=enabled`、`isRoot: true`；卸载干净。人为去掉 `ExecStart`（`bad-setting`）时走原有的保守路径：候选 unit 读不清就当作可能已运行，留下定义并报 `service_install_recovery_required`，`mode: root` 保留。生成的 unit 不会出现这种情况，本轮不改。
- 顺带补上 Round 162 的 Linux 缺口（#353）：同一台机器上，用测试用的假 Codex app-server 和一个假 Codex 父进程，经 `/bin/sh -c`（dash，不 exec）运行已安装的钩子命令 → 以 `.cafe` 所在目录身份加入（会话开在子目录）；父进程活着时成员撑过一个 30 秒检查周期；杀掉父进程后 15–24 秒成员被移除。
- 测试用的 unit、隔离目录和代码副本都已删除；OrbStack 本来没运行，测完已停。

**从真实使用找问题（本轮第二件事）。** 本机 `cafe.db` 12-12 以后只有 12-18 一天的使用，两条 `could not answer: error` 就是 Round 161 已修的那两次。`daemon.stdout.log` 里有 3658 次 `another cafe daemon is already running`：这是 launchd 作业在别的进程占着租约时按 10 秒节流反复重启留下的。核对当前代码，`daemon start`、`install`、`restart`、`update` 都先走作业，这种情况只在 #319 B2（Round 111）之前出现过，不再改。`no such table: state_task_stops` 来自主线没有的旧分支 schema。没有新的问题。

**评审。** 独立代码评审：批准，0 CRITICAL / 0 IMPORTANT / 6 MINOR，全部采纳：顺序断言改用 indexOf；Linux 测试加上 `prepare`（失败后保留角色、排队态拒绝时 `prepare` 不运行）；失败提示改为「mode: root 已存，从下次启动起以 Root 运行」，因为恢复出来的旧 daemon 仍按旧角色运行；作废的规格加标注。评审确认运行中的 daemon 不会覆盖磁盘上的角色（`saveRuntimeConfig` 和 `/api/config` 都先读磁盘再写）。评审指出的唯一非配置行为变化：`--root` 安装时 `replaceFileImage` 失败，现在和普通安装走同一个分支（保留旧作业），两个分支都以 `assertFileImage(f.file, prior)` 收尾，安全。

**已知边界（不做）。**
- `--root` 安装失败后不回退角色，这是有意的语义，和 `daemon start --root` 一致。
- Linux 上候选 unit 状态读不清（如 `bad-setting`）时保守地当作可能已运行。
- CLI 层的提示文字（`daemon.ts` 里的错误附注、`setsRoot`、dry-run 的 `# first:` 行）没有单元测试：`daemon install` 用真实的 launchd label，无法在测试里安全运行。

**下一步 / 等人。**
- 测试者复测 #386（macOS、Linux 各一次）、#431，以及 Round 160–162 的条目。
- 用户决定：是否在自己的 `~/.codex` 运行 `cafe codex install`；#409 选定受看护仓库和费用上限。
- #376（ssh1）、#335、Discord：外部条件不变。
- Linux 实测机：OrbStack 里的 `round128-native-check`（用户 `cafecheck`，systemd --user 已开 linger，node 在 `~/round128-node/bin`，旧依赖在 `~/round128-src/node_modules`；`package-lock.json` 没变时可以直接复制）。用 `git archive HEAD | orb -m round128-native-check -u cafecheck bash -c 'tar -x -C …'` 拷代码。OrbStack 平时不运行，`orb list` 会把它和 `orca-linux-smoke-20261012` 一起启动，测完 `orb stop`。

**给台账维护者的建议。**

```text
#386｜建议改为「已修」（Round 163）。原判据 2「任何失败路径 config.yml 逐字不变」改写为结构不变量：角色只存在 config.yml 一处；daemon install --root 和 daemon start --root 一样，在所有归属检查通过后、停旧 daemon 和写服务定义之前把 mode: root 存进 config.yml，这一步是用户明确要求的角色变更，安装失败也不回退；安装事务本身只管服务定义和作业，从不读写 config.yml。原先建议的「把 --root 写进 launchd/systemd 定义」不采用：那会让角色有两份真相，还要加不一致检查和旧定义迁移。新判据：1）daemon install --dry-run 在作业属于别的 Home 或读不回时报 service_job_<kind> 并给 next，不打印可执行命令（Round 160 起已满足）；dry-run 加 --root 且当前不是 root 时，第一行是 # first: set mode: root in config.yml；2）安装被 launchd 或 systemd 拒绝时报 service_install_failed，说明 The failed installation was removed（或 previous definition was restored），服务定义和作业恢复原状，config.yml 除了 --root 写入的 mode 以外不变；3）带 --root 失败时，错误末尾说明 Autostart was not installed, but mode: root is saved in config.yml，之后 cafe daemon start 以 Root 运行；4）作业属于别的 Home、端口上是别的 Home 的 daemon、systemd 有排队任务时，命令在改任何东西（包括角色）之前就拒绝。证据：tests/service.test.ts、tests/service-install-linux.test.ts；macOS 原生实测（隔离 CAFE_HOME、独立 label、坏 plist 触发 bootstrap 失败、正常安装后 isRoot true、卸载干净）和 Linux 原生实测（Ubuntu 24.04、systemd 255、用户级 unit，正常安装 LoadState loaded、enabled、isRoot true，卸载干净）都已做。复测：用一个新的 CAFE_HOME（另设端口、security.mode plaintext、discovery false），先 cafe daemon install --dry-run --root，再 cafe daemon install --root，确认 cafe daemon status 显示 root，cafe daemon uninstall 后作业消失；macOS 和 Linux 各一次。注意这会占用本账号的 dev.cafe.daemon 或 cafe.service，测试机上不要同时跑真正的 cafe 服务。
#353｜Round 162 的建议不变，补充 Linux 实测（Round 163）：Ubuntu 24.04，/bin/sh 是 dash；用测试用的假 Codex app-server 和一个假 Codex 父进程，经 /bin/sh -c 运行 cafe codex install 写入的钩子命令。会话开在子目录，按 .cafe 所在目录的身份加入；父进程活着时成员撑过了一个 30 秒检查周期；父进程退出后 15 到 24 秒成员被移除。真实 Codex TUI 在 Linux 上的试用仍待有 Linux 的测试者。
#431｜沿用 Round 160 的建议，按「已修」关闭。当前 packages/web/src/outcome.ts 的 viewerReason 只有 https、elsewhere、link 三种，不再有「由 agent 或 MCP 发起」的说法；台账里的现象是按 Round 158 的代码记的。
#376、#409｜维持「部分解决」，外部条件不变：#376 等测试者在 ssh1 升级复测，#409 等 owner 指定受看护仓库和费用上限。本轮复制、存储、team-goals 零改动。
复核（不改）｜本机 daemon.stdout.log 里有 3658 次 another cafe daemon is already running，是 launchd 作业在别的进程占着租约时按 10 秒节流反复重启留下的；只在 #319 B2（Round 111）之前出现过，当前 daemon start、install、restart、update 都先走作业，不另开条目。延后和不改的 16 条重看过，没有新的触发条件，维持。
台账文件｜请录入 Round 160 到 162 小节里还没录入的新条目建议；#353 状态和 #330 标题按 Round 161、162 的建议更新；cafe_dogfooding/issue-20261119.archive.md 仍然缺失，请找回并提交。
```

### Round 162 — Codex 成员失败时说清是否动过手；Codex 终端会话自动加入（#353 重开并完成）

**起因。** 台账没有可推进的开放问题：#431 已在 Round 159 修好，#376、#386、#409 在等外部条件。本轮按用户的要求，站在用户角度重新审视了被延后的条目，并对 Codex 做了实测，确定了两件事：
- Round 161 留下的「Codex 精确的 `false`」可以做，但有一个陷阱：Codex 默认的 `thread/turns/list`（summary 视图）不返回命令和文件修改条目，只有 `itemsView: "full"` 才返回。如果直接按 summary 判断，执行过命令的 turn 也会被说成「没动手」。
- #353 当初延后的理由是「接口稳定后再评估」。现在 Codex 0.176 的 hooks 已经是正式功能，有 `SessionStart` 和 `SessionEnd`，Codex 终端会话可以像 Claude Code 一样自动加入。

**用户决定（本轮）。** 按 agent 的建议和顺序做；允许改写必要的判据；允许必要的付费实测；规格要经过独立评审再写计划和实现。

**第一部分：Codex 成员失败时说清原因、是否动过手。**
- `bridge/failure.ts` 是唯一的规则来源：
  - `codexActed`：只有 `userMessage`、`hookPrompt`、`agentMessage`、`reasoning`、`plan`、`contextCompaction` 算「没动手」；其他类型，包括 Codex 以后新增的类型，一律算「可能动过」；
  - `transientError`：两个运行时各自那张「会自行恢复」的错误分类表；
  - `stoppedReason`：唯一的措辞。Claude 原来在 `session-host.ts` 里的措辞和分类表也搬了过来。
- 后台成员（headless）：从 `item/started` 和 `item/completed` 事件累积条目类型。
- 终端成员（TUI）：轮询照旧用 summary；turn 失败或被中断时，读一次 `itemsView: "full"`（先读 3 个 turn，找不到再读 20 个）；读不到就算「可能动过」。
- `codexErrorInfo` 会带进拒绝原因，例如：`its session stopped with an error (modelNotFound) that needs someone at its terminal | that needs a person to fix its setup | that may clear on its own; it last showed: …`。分类是 `other` 时不显示分类，保留原来的 `codex failed: …`。

**第二部分：Codex 终端会话自动加入（#353）。** [规格 rev.2](../superpowers/specs/2026-12-19-cafe-codex-session-join-design.md)（独立评审「改后批准」，2 CRITICAL、7 IMPORTANT 全部采纳）· [计划](../superpowers/plans/2026-12-19-cafe-codex-session-join.md)
- 实测事实（codex-cli 0.176.1，隔离的 `CODEX_HOME`）：
  - 新钩子要人在 TUI 启动时选一次「Trust all and continue」，信任按命令字符串记录；
  - `SessionStart` 在第一条消息建好线程时才触发；
  - 钩子的父进程是 Codex 共享的 app-server 守护进程，不是 TUI；
  - `SessionEnd` 在 TUI 退出后约 3–60 秒到达，开着的会话不会误发；
  - `codex exec` 也会触发 `SessionStart`，`source` 同样是 `startup`。`thread/read` 的 `originator` 能区分：TUI 是 `codex-tui`，exec 是 `codex_exec`，cafe 自己的线程是 `cafe`。
- `cafe codex install|uninstall`：往 `$CODEX_HOME/hooks.json` 合并一条固定命令 `/bin/sh '<CAFE_HOME>/codex/hook.sh'`，同时挂在 `SessionStart` 和 `SessionEnd` 上。其他钩子原样保留；符号链接写到目标文件；JSON 无效时拒绝写入，原文件不动。
- `hook.sh` 用 `codex/hook.json` 里记录的 node 和入口，运行纯 Node 写的 `bin/codex-hook.mjs`（约 30 ms）。每次 `cafe daemon run` 都会调用 `refreshCodexHook`，规则和 Claude 插件的 `cafe.json` 一样：记录的路径还能用就保留，坏了就换成当前的。因为命令字符串不变，升级 node 后不用重新信任。
- `codex-hook.mjs` 先过滤，以下情况直接退出、不启动任何进程：
  - 设置了 `CAFE_HEADLESS`；
  - 不是这两个事件，或缺少字段；
  - 当前目录及其上层都没有 `.cafe`；
  - 父进程是 `codex exec`。
- 通过过滤后：往上跳过最多 3 层 shell 包装（Linux 上 dash 不会 exec `-c` 的命令），找到 Codex 进程，记下它的 pid 和 lstart，然后启动一个分离的隐藏命令 `cafe codex session`。该命令先用 `tuiSession()`（`thread/read`）确认是 TUI 会话，再 POST `/api/codex-session`。结果和原因写在 `<CAFE_HOME>/codex-hook.log`，超过 256 KiB 时清空。
- `Supervisor.codexSession` 是唯一的决策点：
  - 每个线程只认最新的 `at`，乱序到达的旧事件不生效；
  - 身份用 `loadAgentIdentity`（和 Claude Code 会话同一个函数），成员按 `.cafe` 的真实路径匹配；
  - 只有会话加入的成员会被换绑或结束；人起的 Barista（包括已经放弃重试的）永远不会被接管；
  - 人用 `cafe barista stop` 撤下的会话，在 daemon 运行期间不会再加入，开新会话可以；
  - 加入的成员会持久化，重启后照样恢复；但父进程已经不在时，恢复时会跳过，运行中每 30 秒检查一次，发现不在就移除；
  - 没有父进程信息的会话不加入。
- 其他入口：`cafe doctor` 增加 `codex-join` 一行；`cafe barista list` 显示 `(joined from Codex session <id>)`；发布包带上 `bin/codex-hook.mjs`。

**评审。**
- 规格评审：改后批准，全部采纳（rev.2 末尾有评审记录）。
- 整支代码评审：0 CRITICAL / 2 IMPORTANT / 9 MINOR，修了 8 条：
  - IMPORTANT：放弃重试的人起的 Barista 被接管后，其 spec 会丢；`codex exec` 每次都要多起一个 CLI 和一个 app-server；
  - MINOR：换绑后新的父进程没保存；30 秒检查和换绑之间的竞态；没有父进程的会话；恢复时整表重写；只看 `item/started`；full 视图一次读 20 个 turn；`tuiSession` 失败时日志不说原因。
- 没改的一条：`refreshCodexHook` 保留仍然可用的旧 argv。这和 Claude 插件的规则一致，下文「已知边界」里有说明。

**验证。**
- 每项都先写测试、确认变红再实现。做了两次反向验证：去掉条目累积，对应的 bridge 测试变红；去掉事件顺序检查，对应的 join 测试变红。
- 第一次完整回归在我改代码期间跑，两条「偶发」是被中途改动的代码造成的，已从 `tests/.flaky.jsonl` 撤掉。代码不再变动后重跑：423 个文件、2912 个测试通过，3 个跳过，0 失败，0 偶发，日志里没有 Unhandled。
- typecheck、Web check 和 build、`routing:eval` 74/74、`test:claude-plugin` 10/10、`test:release` 均通过。
- 真机实测：真实 Codex 0.176.1，隔离的 `CODEX_HOME`（用本人的登录）加隔离的 cafe daemon（端口 4799、明文、无 discovery），用无效模型，不花 token。
  - 后台 Codex 成员：拒绝原因为 `its session stopped with an error (modelNotFound) that needs a person to fix its setup; it last showed: The 'no-such-model-162' model is not supported … (nothing was done …)`；
  - 终端会话：`cafe codex install` → TUI 启动时信任一次 → 发第一条消息后，以 `.cafe` 所在目录的身份加入（会话本身开在子目录里）；
  - `cafe ask` 得到 `… (modelNotFound) that needs someone at its terminal … (nothing was done …)`；
  - 在同一目录运行 `codex exec`：没有加入，也没有顶替成员；
  - 30 秒检查没有误删；cafe daemon 重启后，开着的会话的成员被恢复；
  - `/quit` 后约 60 秒成员离开。
- 实测中付费的部分：只有本轮开头一次执行 `echo hi` 的 Codex turn。本机 Codex 周额度只剩约 2%，所以其余实测都用无效模型。
- 没跑多 Host 压测和写页闸门：本轮不碰复制、存储和 schema。

**已知边界（不做）。**
- Codex 守护进程和 TUI 用的是同一个 `CODEX_HOME`；钩子看到的是共享 app-server 的环境，不是 TUI 的环境。`/cafe-team` 的 Codex 成员如果开在无关的 Barista `.cafe` 下，会以那个身份加入。
- 同一个身份同时开两个会话时，最新的会话是成员。
- 自动信任没做：那会绕过 Codex 要人确认的步骤。
- `refreshCodexHook` 和 Claude 插件一样，会保留仍然可用的旧路径。换安装位置后，如果旧的 release 还留在磁盘上，钩子会继续用旧的 cafe，直到下次运行 `cafe codex install`。
- Linux 上「跳过 shell 包装」的逻辑只有单元覆盖，没有在 Linux 上实测。

**下一步 / 等人。**
- 测试者复测本轮各条（见下方建议），以及 Round 160 和 161 的条目。
- 真实的 Codex 终端用户试用 `cafe codex install`，最好在 Linux 上也走一遍。
- #376（ssh1）、#386、#409、#335、Discord：外部条件不变。

**给台账维护者的建议。**

```text
#353｜建议从「延后」改为「已修」（Round 162），标题改为：Codex 终端会话在 Barista 目录里自动加入 cafe（cafe codex install）。原判据「接口稳定后再评估自动挂接」已满足：Codex 0.176 的 hooks 是正式功能。新判据：1）cafe codex install 往 $CODEX_HOME/hooks.json 加一条固定命令（SessionStart、SessionEnd），其他钩子原样保留，hooks.json 无效时报错且文件不变；2）Codex 下次启动时选一次 Trust all and continue，之后在有 role: barista 的 .cafe 目录（或其子目录）里开的 Codex 会话，发第一条消息后出现在 cafe agents（codex·tui），cafe barista list 显示 joined from Codex session <id>；3）cafe ask --to <它> 能在该会话里回答；4）同一目录运行 codex exec 不会加入，也不会顶替成员；5）/quit 或关掉终端后，一分钟内成员消失；6）有人用 cafe barista start 为该目录起的 Barista 不会被替换；7）cafe barista stop --dir <目录> 撤下后，resume 同一会话不会再加入，开新会话会加入；8）cafe doctor 显示 codex-join。复测建议用无效模型（codex -m no-such-model），不花额度。证据：tests/codex-hook.test.ts、tests/codex-session-join.test.ts、tests/codex-tui.test.ts。
新条目建议（已修，P2）｜标题：Codex 成员失败时，提问方看不到原因，也不知道它有没有动过手。现象：Codex 成员（后台或终端）的模型不可用或连接断开时，提问方只看到 codex failed: <原文> 和「可能已动手」，即使它什么都没做；终端成员连 Codex 的错误分类都丢了。修复（Round 162）：只有消息、推理、计划类条目算「没动手」，其他条目和未知条目算「可能动过」；终端成员在失败时用 itemsView full 读一次完整条目（Codex 默认视图不含命令）；拒绝原因带上 Codex 的分类和原文，并说明是会自行恢复，还是需要终端前的人或配置的人处理，和 Claude 成员同一套措辞。复测：cafe barista start --dir <有 barista .cafe 的目录> --agent codex --model no-such-model，再 cafe ask --to <它> "reply OK"，应看到 its session stopped with an error (modelNotFound) that needs a person to fix its setup … (nothing was done: send it again or to someone else)。证据：tests/bridge.test.ts、tests/codex-tui.test.ts、tests/member-failure.test.ts。
#431｜建议按「已修」关闭（Round 159 已修：viewerReason 只剩 https、elsewhere、link 三种，同一 Home 只有一个人，「由 agent 或 MCP 发起」的说法已删除）。复测：未关联的浏览器打开 CLI 发起的会话，显示「运行 cafe web 关联」；关联后能直接回答。证据：packages/web/src/outcome.ts 的 viewerReason，以及 tests/web-viewer-reason.test.tsx。
#330｜沿用 Round 161 的建议：标题里的「MCP 保留在核心仓，决定不改」已被推翻（Round 160 停用 MCP，Round 161 删除 cafe mcp），状态由维护者决定。
Round 160 和 Round 161 的新条目建议仍待录入（见 handoff 对应小节）。
复核（不改）｜#27 全网升级：Network 页已显示各机版本不一致及各机版本，一键编排升级在单机或少量机器上收益不足，维持延后。#39 路由精度：routing:eval 74/74，12-03 以来没有新的误投案例，维持延后。#18、#33、#329、#378、#73、#328、#343、#346：都是大机制，或要等具体用例，没有新的触发条件，维持。#348、#299、#349：Round 160 的复核结论不变。
#376、#386、#409｜维持原状态，外部条件不变；本轮复制、service 和 team-goals 零改动。
台账文件｜cafe_dogfooding/issue-20261119.archive.md 仍然缺失（不在 git 历史里），请测试者找回并提交。
```

### Round 161 — 成员会话出错时说清原因、是否动过手；插件副本自动更新；删除 MCP 占位

**起因。** 台账没有新的开放问题（#431 已在 Round 159 修好，#376/#386/#409 等外部条件）。本轮改为翻本机的真实使用记录和长期日志，找到三处问题：
- 12-18 有一个 agent 向 `pstack`（终端里的 Claude Code 会话）连问三次，前两次都失败，只得到 `the session could not answer: error (it had started before it stopped: review the thread …)`。查会话记录，真实原因是选中的模型不可用（`model_not_found`），Claude Code 在终端里已经给出「Run /model」。cafe 把这段原文丢了，还误导提问方「先看记录再重发」。
- Claude Code 是从 `<CAFE_HOME>/claude-marketplace/cafe` 原地加载插件的，而这份副本只在手动运行 `cafe claude install` 时才写。本机还是 12-02 的副本，12-03 修好的 `started` 一直没有到用户手里。
- 成员日志 7.7 MB 里有 65% 是每次启动都完整打印的命令列表，另有约 15% 是重复的消息正文。

**用户决定（本轮）。** 按 agent 的建议执行；允许付费实测；`cafe mcp` 占位和旧参数本轮就删。

**设计。** [规格 rev.2](../superpowers/specs/2026-12-19-cafe-member-failure-truth-design.md)（独立评审「改后批准」，2 CRITICAL、5 IMPORTANT 全部采纳；末尾附实测结论）· [计划](../superpowers/plans/2026-12-19-cafe-member-failure-truth.md)
- **`started` 改成不对称的约定。**
  - `false` 是唯一的强判断：确定什么都没做，可以重发。
  - `true` 只表示「可能改过东西」。
  - 缺省表示不知道。
  - 措辞统一放在 `declineStartedNote` 和 Web i18n：「nothing was done / 没动手」，「it may have made changes / 可能已动手」。
  - 评审 C1 指出：被撤下的已确认 Order、headless spawn、Codex 和历史记录都会在「可能开始了」时写 `true`。所以 `true` 不追求精确，只把措辞改成可能性。
- **Claude 插件给出精确的 `false`。**
  - 一个只观察的 `tool.call` 钩子：Order 这一轮里主循环调用过工具，就记为 acted；
  - `classic.StopFailure` 带回 Claude Code 对 API 错误的分类和原文。实测发现，API 出错时 `turn.complete` 的 `answer` 是空的。
  - session-host 生成的原因：`its session stopped with an API error (<kind>) that needs someone at its terminal | that may clear on its own; it last showed: …`；
  - 可能自行恢复的分类是 `rate_limit`、`overloaded`、`server_error`，依据是 Claude Code 类型文档里的说明。
- **插件副本自动更新。**
  - `cafe daemon run` 在 daemon 起来、拿到租约之后调用 `refreshClaudePlugin`：
    - 逐个文件原子替换，删除源里已经没有的文件；
    - 版本号带内容哈希；
    - 副本里的 `cafe.json` argv 只要还能用就保留，免得另一个 checkout 或 release 抢走插件。
  - `cafe claude install` 走的是同一个函数。
- **Codex 本轮不改。** 它的 `true` 在新措辞下是如实的。精确的 `false` 依赖各版本 Codex 会重建哪些 item 类型（评审 I3），需要先单独实测。
- **日志。** `WorkerLogFilter` 把 `available_commands_update` 和 `agent_end` 的数组缩成计数，`message_start` 只留角色（完整消息在 `message_end` 里）。用真实日志算：缩到原来的 19–46%，16 MiB 上限能多存 2–5 倍历史。
- **删除。** `cafe mcp` 占位、`mcp-retired.ts`，以及 `thread --rm/--abandon-copy`、`threads --abandon-copies`。这些旧参数现在都按未知参数报错，测试仍然守着「不连 daemon」这条性质。`test:release` 里的 mcp 检查也删了。

**验证。**
- 每项都先写测试，确认变红再实现。`StopFailure` 做了反向验证：去掉赋值后，正好是对应的那一条测试失败。
- 完整回归：2888 通过，3 跳过，1 个真失败（命令树快照里还有已删的 `cafe mcp`；更新后单独重跑通过），偶发 0，日志里没有 Unhandled。
- typecheck、Web check 和 build、`routing:eval` 74/74、`test:claude-plugin` 10/10、`test:release` 均通过。
- 本机实测：
  - 重启 Root 后，日志出现 `updated the cafe Claude Code plugin`，副本与仓库一致，argv 保留了原路径；
  - 在 tmux 里开 `claude --model no-such-model-161`，探针目录下运行 `cafe ask`，提问方看到：`its session stopped with an API error (model_not_found) that needs someone at its terminal; it last showed: There's an issue with the selected model … Run /model … (nothing was done: send it again or to someone else)`；
  - 换 haiku 让它执行一次 `echo hi`，正常回答 OK；
  - 探针用的会话和 3 个探针 Thread 已删除。
- 没跑多 Host 压测和写页闸门：本轮不碰复制、存储和 schema。

**下一步 / 等人。**
- 测试者复测本轮各条（见下方建议），以及 Round 160 的条目。
- Codex 精确 `false`：要先在真实 Codex（TUI 和 headless 各一次）上，分别用无效模型和执行一条命令确认 item 和通知的行为，再决定做不做。
- #376（ssh1）、#386、#409、#335、Discord：外部条件不变。

**给台账维护者的建议。**

```text
#431｜建议按「已修」关闭（Round 159 已修，判据按 Round 159/160 改写，见 Round 160 的建议原文）。
#330｜建议更新标题和结论：原写「MCP 保留在核心仓，决定不改」，现已被推翻。Round 160 停用 MCP，Round 161 删除 cafe mcp 占位；agent 只通过 cafe CLI 和 cafe skill 提问。状态维持「延后」或改为「已修」，由维护者决定。
Round 160 的 7 条新条目建议仍待录入（见 Round 160 小节）。其中「会删数据或写文件的操作从 thread 和 threads 移走」一条，复测步骤改为：cafe thread <id> --rm、cafe thread <id> --abandon-copy、cafe threads --owned-by <host> --abandon-copies 都应报 error: unknown option，退出码 1，且不删除任何东西；cafe delete <id> 和 cafe abandon-copy 行为不变。
新条目建议（已修，P2）｜标题：终端里的 Claude Code 成员出错时，提问方只看到「could not answer: error」，还被误导先看记录再重发。现象：成员会话选中的模型不可用（model_not_found）时，提问方得到「the session could not answer: error (it had started before it stopped: review the thread before sending it again)」，不知道原因，也不敢重发；真实使用中一个 agent 因此连问了三次。修复（Round 161）：插件从 Claude Code 的 StopFailure 事件取错误分类和原文；Order 这一轮没调用过任何工具时，记为什么都没做。提问方现在看到「its session stopped with an API error (model_not_found) that needs someone at its terminal; it last showed: There's an issue with the selected model … Run /model … (nothing was done: send it again or to someone else)」；rate_limit、overloaded、server_error 会说 may clear on its own。复测：在一个有 .cafe 的目录里运行 claude --model no-such-model，等 cafe agents 里出现它，再 cafe ask --to <它> "reply OK"，应看到上述原因和 nothing was done；换成正常模型再问一次，应正常回答。证据：claude-plugin/tests/register.test.ts（npm run test:claude-plugin）、tests/session-host.test.ts。
新条目建议（已修，P2）｜标题：成员中途停下时，提示永远是「it had started before it stopped」，不管它有没有动过手。修复（Round 161）：started=false 是唯一的强判断（确定什么都没做，可以重发）；true 改称「it may have made changes before it stopped: review the thread before sending it again」，Web 显示「没动手 / 可能已动手」（英文 Nothing done / May have acted）。复测：上一条的无效模型场景显示 nothing was done；让 Claude Code 成员先执行一条命令、再在终端按 Esc 打断，应显示 may have made changes / 可能已动手。证据：tests/v4-30-started.test.ts。
新条目建议（已修，P1）｜标题：升级 cafe 后，Claude Code 会话仍在运行旧插件，插件修复到不了用户。现象：Claude Code 从 CAFE_HOME/claude-marketplace/cafe 原地加载插件，这份副本只在手动运行 cafe claude install 时才写；本机一直是 12-02 的副本，12-03 的修复从没生效。修复（Round 161）：cafe daemon 每次启动都把副本更新到当前 cafe 的版本（逐个文件原子替换，版本号带内容哈希）；副本里能用的启动路径会保留。复测：把 CAFE_HOME/claude-marketplace/cafe/hooks/register.ts 改坏一行，cafe daemon restart，daemon 日志应出现 updated the cafe Claude Code plugin，文件恢复为与 cafe 安装一致；新开的 Claude Code 会话使用新插件。证据：tests/claude-plugin-refresh.test.ts。
新条目建议（已修，P3）｜标题：headless 成员日志大部分是重复内容。现象：一份 18 天的日志 7.7 MB，其中 65% 是每次启动都完整打印的命令列表（约 57 KB/次），另有约 15% 是 message_start 和 agent_end 重复的消息正文。修复（Round 161）：这三类帧缩成计数或只留角色，其他内容不变；真实日志缩到原来的 19–46%，16 MiB 上限能存 2–5 倍历史。复测：重启 team 成员跑一轮，日志里 available_commands_update 只剩 commands 的数量，agent_end 只剩 messages 的数量。证据：tests/worker-log-filter.test.ts。
新条目建议（已修，P3）｜标题：cafe mcp 占位删除。cafe mcp 现在是未知命令；旧注册在 Claude Code 或 Codex 里会显示启动失败，cafe doctor 会给出 mcp 警告，下一步是 cafe skill install。复测：cafe mcp 报 unknown command；有旧注册时 cafe doctor 出现 mcp 警告。
#348｜维持「延后」：cafe thread 现在只显示一份答复，存储上仍是 reply 和 report 两条同文。按正文去重会吞掉独立的报告事实（已有实验结论），不值得再改。
#376、#386、#409｜维持原状态，外部条件不变；本轮复制、service 和 team-goals 零改动。
台账文件｜cafe_dogfooding/issue-20261119.archive.md 仍然缺失，请测试者找回并提交。
```

### Round 160 — 停用 MCP：agent 只通过 CLI + cafe skill 提问；新用户走查修复

**起因。** 台账只剩 4 条开放项（#376、#386、#409 等外部条件，#431 上一轮已修），本轮改做两件事：
- 复核 MCP：发现 MCP 是第二套等待实现，和 CLI 不断分叉。实测 MCP 发起的会话里，成员的澄清问题对发起方完全不可见，`cafe_wait` 会一直空等到超时。
- 以新用户身份走一遍（B）。

**用户决定（本轮）。**
- 整个去掉 MCP。理由：
  - 不支持 Claude Desktop 的聊天和 Cowork 模式（shell 在虚拟机里，连不到本机）；
  - MCP 工具定义常驻在 agent 上下文里。
- 允许付费实测；按建议执行，最后统一报审。

**设计。** [规格 rev.2](../superpowers/specs/2026-12-19-cafe-one-customer-entry-design.md)（末尾是评审记录：独立评审「改后批准」，4 IMPORTANT / 7 MINOR 全部采纳）· [计划](../superpowers/plans/2026-12-19-cafe-one-customer-entry.md)

一个实现（CLI），一份说明（skill），每种宿主只需「允许运行 cafe」：
- **Codex 的沙箱拦着 CLI。** `codex sandbox -- cafe agents` 报 EPERM，换成 Unix socket 也一样。`cafe skill install` 因此会写 `<codexHome>/rules/cafe.rules`：
  - 文件由 cafe 管理，开头有标记行；
  - 只用前缀规则放行 `agents ask wait thread threads inbox search stats status`；
  - `answer`、`cancel`、`stop`、`delete`、`reply`、`report` 和管理命令仍需本人批准；
  - 规则已用 `codex execpolicy check` 校验，并在真实 Codex 0.176.1 的 `workspace-write` 沙箱里验证可用。
- **`cafe skill install` 还会移除旧的 MCP 注册。** Claude Code 读 `~/.claude.json`，Codex 用 `codex mcp get cafe --json`。只删 cafe 自己写的那一项。新增 `cafe skill uninstall`。`cafe doctor` 发现旧注册还在、或规则缺失时报警告，下一步是 `cafe skill install`。宿主相关的逻辑集中在 `packages/cli/src/agent-hosts.ts`；`hostRunner` 固定在给定的 HOME 下运行宿主 CLI，不会读到其他 home。
- **`callerDefaults`（`packages/cli/src/caller.ts`）。** 有 `CODEX_THREAD_ID` 或 `CLAUDECODE=1` 时：
  - Order 记为 origin agent，提问人是 `codex` 或 `claude-code`；
  - `ask` 和 `wait` 最多等 100 秒，到时只停止等待、不取消，并打印继续用的 `cafe wait`；
  - 一出现等本人回答的问题，就立即交回（`handBackOnQuestion`）；
  - 显式参数优先；
  - daemon 由 agent 的 shell 拉起时，只去掉这两个标记变量，`CODEX_HOME` 这类用户配置保留。
- **提问和查看命令只做读操作。**
  - `thread --rm` 改为 `cafe delete <id>`；`thread --abandon-copy` 和 `threads --abandon-copies` 改为 `cafe abandon-copy <id> | --owned-by <host> [--yes]`。旧参数保留一个版本，使用时报 `moved: use …`。
  - `thread --download` 用 wx 打开文件，不覆盖已有文件。
- **`cafe mcp` 变成占位 server，保留一个版本。** 只有一个 `cafe_removed` 工具，并带说明，引导用户运行 `cafe skill install`。`cafe mcp install` 改为执行 skill install。`mcp.ts`、它的三个测试文件和 `mcpOwnerKey` 已删除。
- **身份。** 本机所有提问都用 CLI key，也就是本人。Round 159 的规则「MCP 不能和 CLI 共用 key」因此作废，§4 已更新。旧 MCP key 发起的会话不再出现在「我发起的对话」里，但本人仍能通过 `controls()` 取消、停止、回答它们，不需要迁移数据。

**新用户走查（B）发现并修复：**
1. 空网络第一次使用：
   - `cafe agents` 只打印 `(no agents)`；
   - `cafe ask` 报 `cafe: no_online_barista: Not delivered (no_online_barista): no eligible baristas`，错误码重复，也没有下一步。

   现在由共用的 `orderDeliveryFailure` 给出 `next`（`START_AGENT_NEXT`：先 `cafe init --yes`，再 `cafe barista start`）；CLI 和 Pi/OMP 扩展都会显示。
2. Web 在问题没投递出去时写着「按你的要求广播给了所有 agent」：没有目标时，`whyText` 改为显示如何启动 agent，并去掉「为什么交给它」前缀。
3. Codex 没登录时，`cafe barista start` 仍报成功，第一个问题过约 20 秒才收到原始的 401。现在 bridge 注册前会调用 app-server 的 `account/read`；没有账号就立即以「Codex is not signed in … next: run codex login」失败，并关掉已启动的 app-server。不支持 `account/read` 的旧 Codex 不做判断。已在真实的已登录和未登录 Codex 上验证。
4. 把 `cafe web` 链接粘贴到已打开的标签页时，因为只改了 hash，关联码被悄悄忽略。现在 hash 变化里带 pair 或 token 时会重新加载一次。已在真实浏览器验证。
5. 成员提问后永久离线，本人既删不掉会话（「is waiting for an answer」），取消又返回 stale，没有任何下一步。现在 `observeDeleteDependencies` 的 `answerable` 参数跳过不再处于 awaiting 的问题；删除父会话后，问题转为 `parent_deleted` 终态。还能回答的问题仍会阻止删除，拒绝信息里给出 `cafe answer` 命令。已做反向验证。
6. `ask` 不再向提问者自己显示「claimed relay (unverified)」。

**不做（不值得细抠）：**
- 没有 daemon 时，`cafe config set` 仍提示「restart required」。端口变更不能连旧 daemon，为改一句措辞要增加的分支不划算，已撤回。
- `cafe init` 对单个 Barista 也给出 roster 的 gitignore 提示和 `pi -e` 提示。
- Web 在没人回答的会话里仍显示「路由：关键词匹配」和追问框。

**验证。**
- 每个任务先写测试再实现；交回问题和删除这两项做了反向验证。
- 完整回归共跑了三次。最后一次：2882 通过、3 跳过、1 个真失败（文档注释叠在一起，修好后单独重跑通过），偶发 0，日志里没有 Unhandled。typecheck、Web 检查和构建、`routing:eval` 74/74、`test:release` 均通过。`test:release` 新增两项检查：旧 `cafe mcp` 注册被引导到 skill install，以及 skill install 本身。
- 本机实测：
  - 重启 Root；
  - `cafe skill install`：写入规则，删除 Claude Code 和 Codex 的旧 MCP 注册；改动前已把配置备份到 scratchpad；
  - `cafe doctor` 无警告；
  - 真实 Codex（`codex exec -s workspace-write`）中，`cafe ask` 839 毫秒得到回答，Thread 记为 `agent codex@…`；
  - 一个会提澄清的探针 Barista：Codex 里 159 毫秒拿到「needs your answer」和 `cafe answer` 命令；本人回答后，答案送达成员；
  - Claude Code（本会话）中提问，记为 `claude-code@…`。
- 新用户走查用了一个独立的 CAFE_HOME（端口 4877）：快速上手的 Codex 回答耗时 14 秒，Web 关联和「我的」页正常。
- 没跑多 Host 压测和写页闸门：本轮不碰复制、存储和 schema。

**下一步 / 等人。**
- 测试者复测 Round 160 的新条目（见下方建议），尤其是 Codex 规则（需要重启 Codex）和「问题立即交回」。
- 用户自己的 ccmem 全局规则里还有旧建议，例如「优先用 cafe MCP 工具」（m19304）、「cafe_agents/cafe_ask/cafe_wait」（m19278），与本轮决定冲突，需要用户自己更新；agent 不改用户的 ccmem。
- `cafe mcp` 占位和 `thread/threads` 的旧参数，下一个版本删除。
- #376、#386、#409、#335、Discord：外部条件不变。

**给台账维护者的建议。**

```text
#431｜建议按「已修」关闭。owner 已批准按 Round 159/160 的规则改写判据：一个 Home 只有一个人，就是本机 CLI 的 order-owner.key，加上用 cafe web 关联到它的设备。同一 Home 上不存在「另一个人」；另一个人使用自己的 CAFE_HOME 时，那是另一个 Home，Web 显示「属于另一台机器」(elsewhere)。新判据 1：本人能取消、停止、回答本机发起的任何会话，不论由哪个客户端发起（agent、未关联的浏览器、Round 160 之前的 MCP key）；Web 只显示 https、elsewhere、link 三种原因，不再出现「由 agent 或 MCP 发起，只有它能操作」；已关联的浏览器打开本机会话时没有原因行，直接显示取消和停止按钮。新判据 2：未关联的浏览器不能取消、停止或回答本人的会话；替换（ask --thread --replace）仍只限原提问人。新判据 3：只有本机 CLI key 能生成关联码；关联到其它 key 的旧关联在设置页显示为未关联，重新运行 cafe web 关联会替换它。复测：在 Claude Code 或 Codex 里让 agent 用 cafe ask 发起一个耗时的问题，再在终端运行 cafe cancel <thread>（不加 --operator），应成功；在未关联的浏览器里打开该会话，应提示「运行 cafe web 关联」且没有取消按钮，关联后出现取消和停止按钮。证据：tests/home-person.test.ts、owner-pair.test.ts、thread-viewer.test.ts、web-viewer-reason.test.tsx。
新条目建议（已修，P1）｜标题：MCP 发起的会话里，成员的澄清问题对发起方完全不可见，cafe_wait 一直空等到超时。现象：Claude Code 或 Codex 通过 cafe MCP 的 cafe_ask 提问，成员 escalate 了一个澄清问题；cafe_wait 只返回 Not answered yet 或 still working，直到预算耗尽，问题只出现在 Web 的「我的」页。根因：MCP 是第二套等待实现，只读父会话里这一单的事件，而澄清问题是子会话；CLI 在 #294 已经能处理同样的情况，MCP 一直没有跟上。修复（Round 160，owner 决定）：整个停用 MCP，agent 改为通过 cafe skill 运行 CLI。在 Codex 或 Claude Code 里，一旦有等本人回答的问题，cafe ask 和 cafe wait 会立即停止等待，打印问题、对应的 cafe answer 命令和继续等待用的 cafe wait 命令，不取消任何东西。复测：运行 cafe skill install 并重启 Codex；在 Codex 里让 agent 用 cafe ask 提一个会让成员提问的问题；agent 应在几秒内拿到「<成员> needs your answer: …」并转问你；你回答后 agent 运行 cafe answer（Codex 会请求批准）。证据：tests/cli-follow.test.ts 中的 hands a member's question back at once。
新条目建议（已修，P2）｜标题：cafe skill install 一步接入 Claude Code、Codex、pi，Codex 沙箱不再挡住 cafe。现象：Codex 默认沙箱里运行 cafe 会报 EPERM（cannot reach the cafe daemon），用 Unix socket 也一样被挡。修复：cafe skill install 除了链接 skill，还会写入 ~/.codex/rules/cafe.rules，只放行提问和查看命令（agents、ask、wait、thread、threads、inbox、search、stats、status）。answer、cancel、stop、delete、reply、report 和所有管理命令仍需 Codex 批准。它也会移除 Claude Code 和 Codex 里旧的 cafe MCP 注册；cafe skill uninstall 撤销以上改动；cafe doctor 在旧注册还在或规则缺失时给出警告。复测：运行 cafe skill install，再执行 codex sandbox -- cafe agents --json，应返回 EPERM（这是沙箱本身的行为，规则只在 Codex 会话里生效）；重启 Codex 后在会话里让它运行 cafe agents --json，应直接成功、不弹批准；让它运行 cafe cancel <id>，应弹出批准；cafe doctor 不再出现 mcp 或 rule 警告。证据：tests/agent-hosts.test.ts，其中一项用 codex execpolicy check 校验规则。
新条目建议（已修，P2）｜标题：agent 提的问题被记成人提的。现象：agent 用 shell 运行 cafe ask 时，Order 记为 origin human、提问人 cli，Web 显示成人提问，汇报等待也按人的规则处理。修复：CLI 根据环境识别调用方。有 CODEX_THREAD_ID 时记为 origin agent、提问人 codex；CLAUDECODE=1 时记为 origin agent、提问人 claude-code。识别出 agent 时，最多等待 100 秒，之后只停止等待、不取消，并给出继续用的 cafe wait 命令。显式传入的参数优先。复测：在 Claude Code 里运行 cafe ask --to <某成员> "…"，Web 上应显示提问人 claude-code@<host>、标为 agent 转达；一个耗时超过 100 秒的问题应在约 100 秒时返回「still running … continue with cafe wait …」，并且该 Order 没有被取消。证据：tests/caller-defaults.test.ts。
新条目建议（已修，P3）｜标题：会删数据或写文件的操作从 thread 和 threads 移到独立命令；下载不再覆盖已有文件。原因：提问和查看命令要能整体放行给 agent 沙箱，所以不能再带删除或管理参数。变化：cafe thread --rm 改为 cafe delete <id>；cafe thread --abandon-copy 和 cafe threads --owned-by <host> --abandon-copies 改为 cafe abandon-copy <id> 或 cafe abandon-copy --owned-by <host> [--yes]。旧参数在一个版本内保留，使用时报错 moved: use …，指出新命令。cafe thread --download 遇到已有文件会报 file exists 并保留原文件。复测：运行上面这些旧参数，应报 moved 并给出新命令；新命令行为不变；往已有同名文件的目录下载，应失败且原文件不变。证据：tests/daemon-ownership.test.ts、attachments.test.ts。
#376｜维持「部分解决 P0」，等测试者在 ssh1 复测；本轮复制和 legacy 部分零改动。复测步骤不变：先备份 ~/.cafe/cafe.db 和 -wal，升级并重启后，/api/health 的 replication.recentRejections 应为空，skipped 里没有 bad_identity，4 个旧 Thread 的 order.routed 全部到齐。
#386｜维持「部分解决 P2」。代码侧判据 1、2、3 已在代码里：dry-run 先做归属检查（assertServiceInstallable），失败时还原 config；只差在隔离的原生 launchd/systemd 环境里做一次失败安装的实证。本轮 service 和 config 零改动；不建议再细抠。
#409｜维持「部分解决 P2」。按 agent 建议（owner 同意）本轮不跑真实一轮；team-goals 指南只把 cafe --json ask 改成 cafe ask --json（这样 agent 沙箱规则也能匹配），流程没有变化。
台账文件｜cafe_dogfooding/issue-20261119.archive.md 仍然缺失，已关闭条目的正文读不到；请测试者找回并提交。
新条目建议（已修，P2）｜标题：Codex 没登录时，cafe barista start --agent codex 仍报成功，第一个问题过约 20 秒才收到原始的 401。修复：worker 注册前会调用 Codex app-server 的 account/read；没有账号就立即失败，并提示「Codex is not signed in for this user (HOME=…)；next: run codex login」，不再注册一个答不了问题的 agent。复测：在未登录 Codex 的账号下（或设置 HOME 为一个空目录），运行 cafe init --yes 和 cafe barista start --agent codex，应在几秒内以上述提示失败；运行 codex login 后再启动，应正常注册并能回答。证据：tests/bridge.test.ts 中的 codex barista preflight。
新条目建议（已修，P2）｜标题：新用户第一次使用时，空网络上的提示没有下一步。现象：cafe agents 只打印 (no agents)；cafe ask 报 cafe: no_online_barista: Not delivered (no_online_barista): no eligible baristas，错误码重复，也没说该做什么；Web 的会话详情写着「为什么交给它：按你的要求广播给了所有 agent」，而问题根本没投递出去。修复：cafe agents 显示 no agents yet 和 next（cafe init --yes，然后 cafe barista start）；cafe ask 报 Not delivered: …，下一行给出 next；Web 显示「还没有在线的 agent。要启动一个：…」。复测：用一个全新的 CAFE_HOME（另设端口）依次运行 cafe agents、cafe ask "…"，再在 Web 打开这个失败的会话。证据：tests/first-run-hints.test.ts。
新条目建议（已修，P3）｜标题：把 cafe web 的关联链接粘贴到已打开的标签页时，什么都不发生。原因：只有页面首次加载时才读 #pair=；在已打开的页面里粘贴只改了 hash。修复：hash 里出现关联码或 token 时，页面重新加载一次，然后像新打开一样提示关联。复测：先打开 http://127.0.0.1:4777/，再在同一个标签页的地址栏粘贴 cafe web --print 打出的链接，应出现「把这个浏览器关联到…」的提示。
新条目建议（已修，P2）｜标题：成员提了澄清问题后永久离线，本人既删不掉这条会话，也取消不了。现象：cafe delete <父会话> 报 thread_has_dependents … is waiting for an answer；cafe cancel 报 stale_order；cafe answer 也被拒（提问方已离线），没有任何下一步。修复：提问方离线、问题已不能回答时，不再阻止删除；删除父会话后，该问题转为 expired / parent_deleted 终态。提问方在线、问题还能回答时仍阻止删除，拒绝信息里给出 cafe answer <父会话> <问题会话> '<answer>'。复测：让一个成员发起澄清后退出它的进程，cafe thread <父会话> --children 显示 expired: the asker is offline，此时 cafe delete <父会话> 应成功；成员在线时删除应被拒，且信息里带 cafe answer 命令。证据：tests/clarification-restart.test.ts 中的 asker is gone。
```

### Round 159 — #431：本机的人能取消、停止、回答本机所有工作（one person 规格 rev.3 §4.6）

**起因。** 台账新条目 #431 报告：Web 根据 `from.id` 是否以 `cli:` 开头来猜原因，把同 Home 另一把凭据（另一个浏览器、MCP 等）发起的会话说成「由 agent 或 MCP 发起，只有它能操作」；未关联的浏览器会被提示「运行 cafe web 关联」，可关联后仍然不能操作。查证发现问题范围更大：
- 所有不带 peer 的 HTTP 调用（CLI、Web、MCP）都拿到 `cli:` 开头的 ID，Web 无法区分是谁发起的。
- MCP 发起的会话里，成员的澄清问题只有 MCP key 能答，而 MCP 没有回答工具，问题会一直挂着。

**用户决定（本轮）。** 不只改文案，而是改权限模型：本机的人（本机 CLI key 和关联到它的设备）可以取消、停止本机发起的所有工作。用户接受这个取舍：关联过的远程设备（通过 HTTPS 的手机）也拥有这项权限。

**设计。** [规格 rev.3 §4.6](../superpowers/specs/2026-12-19-cafe-one-person-design.md)（末尾有评审记录：0 CRITICAL / 3 IMPORTANT / 3 MINOR，全部采纳）· [计划](../superpowers/plans/2026-12-19-cafe-home-person.md)
- `packages/daemon/src/home-person.ts` 读取 `<home>/order-owner.key`，检查与 CLI 一致：必须是普通文件、权限 0600、内容为 64 位十六进制。结果按 (ino, size, mtime) 缓存，每次判断只需一次 `lstat`。文件缺失或权限过松时，视为「还没有本人」，此时只有 owner 能操作。
- daemon 新增 `controls(order, key)`：调用方满足 `ownsCancellation`，或者工作在本机发起且 `isHomePerson(ownerPerson(key))` 为真，就算有控制权。它用于：
  - cancel（含 `!peer` 检查和 stale 建议）；
  - `stopTask`；
  - `viewerOf`。
- 回答（评审 I2）：`clarificationOwner(meta, only)` 和 `answerClarification` 也接受本人。因此 MCP 会话里的问题会进入本人的 inbox 和「我的」页。
- 以下两项不变，仍走 `ownerMatches`：
  - 替换（`ask --thread` 替换已有 Order）；
  - inbox 里的「我发起的对话」。
- 事件记录：
  - 本人取消或停止别人的工作时，`order.cancelled.by` 记为「the person at <host>」，`stopTask.requestedBy` 记为 `"person"`，重启后重放结果一致。
  - actor 仍是调用方自己的 human principal；已存的 owner 摘要不改。
  - 复制侧不比较取消和停止的 actor（评审已核实）。
- 「一个 Home 一个人」由构造保证（评审 I1）：
  - `mintPairCode` 只接受本机 CLI key 对应的人。
  - `GET /api/owner` 的 `linked` 只对关联到本人的设备为真。
  - 指向其它 key 的旧关联读作「未关联」，用本机生成的码兑换时会被替换；已经指向本人的关联仍然不会被改绑。
- Web：
  - `viewerReason` 只剩 `https | elsewhere | link` 三种，删掉 `other` 和对 `from.id` 的猜测。
  - 已关联的浏览器打开本机会话时，不再显示原因行。
  - `link` 文案改为「关联后能回答你的问题，并取消或停止这台机器上的任务」。
- 顺带补上 Round 158 留下的两项测试：
  - 远程明文 HTTP：读详情时忽略 key，取消时返回 403 `tls_required`（`tests/thread-viewer.test.ts`，要求本机有非回环网卡）。
  - 任务根在另一台 Host 时，`viewer` 返回 `{cancel:true, stop:false, stopHost}`（`tests/cross-home-stop.test.ts`）。
- 文档：更新了 GLOSSARY 的 owner 条目和网络指南（中英两版）。

**验证。**
- 先写 `tests/home-person.test.ts`，确认变红后再实现，实现后变绿。
- 反向验证：去掉 `clarificationOwner` 里的本人分支，测试变红。
- 完整回归一次：419 个文件、2877 个测试全部通过，真失败 0、偶发失败 0，日志里没有 Unhandled。
- typecheck、Web check 和 build、`routing:eval` 74/74、`test:release` 全部通过。
- 合并推送后重启了本机 Root，旧 Home 正常启动。在真实 Home 上实测：
  - 用 MCP key 发起一个会话；
  - CLI key 拿到的 `viewer` 是 `{cancel:true, stop:true}`；
  - 未关联的浏览器拿到 `{cancel:false, stop:false}`，尝试取消返回 `not_order_owner`；
  - CLI key 取消成功，`order.cancelled.by` 为「the person at birandeMacBook-Pro」。
  - 探针会话已删除。
- `daemon.stdout.log` 自 12-18 起没有新内容。
- 没跑多 Host 压测和写页闸门：本轮不碰复制、存储和 schema。

**给台账维护者的建议。**

```text
#431｜建议按已修关闭，判据按 owner Round 159 的决定改写。新判据：1）本机的人（本机 CLI 的 order-owner.key，或用 cafe web 关联到它的浏览器或手机）可以取消、停止本机发起的任何会话，不论由哪个客户端发起（MCP、未关联的浏览器、agent）；也能回答这些会话里成员提出的澄清问题（MCP 没有回答工具，问题会进入本人的「我的」页和 cafe inbox）。被取消的工作会看到 cancelled by the person at <host>。2）未关联的浏览器和 MCP key 仍然不能取消、停止或回答本人的会话，也不能操作彼此的会话（返回 not_order_owner / not_owner）；替换（ask --thread 替换）仍只限原请求人。3）Web 不再出现「由 agent 或 MCP 发起，只有它能操作」。原因只剩三种：需要 https、属于另一台机器（包括任务根在另一台机器）、运行 cafe web 关联本浏览器。已关联的浏览器打开本机会话时不显示原因行，直接给出取消和停止按钮。4）只有本机 CLI key 能生成关联码；关联到其它 key 的旧关联在 Settings 里显示为未关联，用 cafe web 重新关联会替换它。复测步骤：用 cafe mcp（或用 curl 把 ~/.cafe/mcp-owner.key 作为 x-cafe-order-owner）发起一个会一直占住的会话；不加 --operator 执行 cafe cancel <thread>，应成功；在未关联的浏览器里打开它，应显示「运行 cafe web 关联」且没有取消按钮，点关联后出现取消和停止；手机用 cafe web --link 关联后同样能停止；让成员在 MCP 发起的会话里 escalate 一个问题，「我的」页应出现该问题并且能回答。证据：tests/home-person.test.ts、owner-pair.test.ts、thread-viewer.test.ts、cross-home-stop.test.ts、web-viewer-reason.test.tsx；规格 docs/superpowers/specs/2026-12-19-cafe-one-person-design.md rev.3 §4.6。
#376｜维持「部分解决 P0」，等测试者在 ssh1 复测（本轮复制部分零改动）。复测：升级到当前 main 并重启（先备份 ~/.cafe/cafe.db 和 -wal 文件），/api/health 的 replication.recentRejections 应为空，skipped 里没有 bad_identity，4 个旧 Thread 的 order.routed 全部到齐。
#386｜维持「部分解决 P2」，等隔离的原生作业环境；本轮 service 和 config 零改动。
#409｜维持「部分解决 P2」。本轮没有跑真实一轮：它需要受看护的仓库窗口和 owner 指定的费用上限，不适合在无人看护时自行启动；指南零改动。
不做｜「我的」页按频道筛选。「我的」是跨频道的个人视图，等你回答的问题不应该因为切了频道就看不见；每行已经带频道链接，筛选收益小，不做。
台账文件｜cafe_dogfooding/issue-20261119.archive.md 仍然缺失，已关闭条目的正文读不到；请测试者找回并提交。
```

**下一步 / 等人。**
- 测试者复测 #431，特别是：手机用 `cafe web --link` 关联后停止 MCP 任务；「我的」页出现 MCP 会话里的问题。
- #376：等测试者在 ssh1 复测。
- #386、#409、#335：外部条件不变。#409 需要 owner 指定受看护的仓库和费用上限后再跑一轮。
- Discord 真机端到端测试需要 bot token。
- 可能的后续（本轮未做）：给 MCP 加 `cafe_answer` 工具，让发起问题的 agent 自己也能回答（现在由本人在 Web 或 CLI 回答）。有真实需求再做。

### Round 158 — 一个 Home 一个人：Web 只给能用的操作、「我的」页、`cafe web` 关联设备

**起因（本轮查证）。** 测试者台账只剩 #376/#386/#409，都在等外部条件。重看代码发现一个更影响体验的问题：每个客户端各有一把 owner 凭据（CLI 的 `order-owner.key`、每个浏览器 localStorage 里的随机 key、手机又一把）。结果是：Web 对所有会话都显示「回答 / 取消 / 停止整个任务」，在 CLI、另一个浏览器、手机或另一个 Home 发起的会话上一点就报 `not_owner`；反过来，Web 发起的会话 `cafe inbox` 列不出来，CLI 也答不了；列表里的「需要你的答复」其实是「这台机器上有人能答」。README 推荐的「CLI 开头、Web 继续」和网络指南推荐的「手机打开 Web」都会碰到。

**用户决定（本轮）。** 按建议做「设备关联 + 统一身份」，分两步；v1 含远程设备（`cafe web --link`）；不把本机回环当成本人。

**设计。** [规格 rev.2](../superpowers/specs/2026-12-19-cafe-one-person-design.md)（末尾有独立评审记录：2 CRITICAL / 5 IMPORTANT，均已并入）· [计划](../superpowers/plans/2026-12-19-cafe-one-person.md)
- 第一步（诚实显示）：`GET /api/threads/:id` 带 owner key 时返回 `viewer {cancel, stop, stopHost?}`；子会话列表 `?parent=…&view=1` 返回 `answerable[]`。两者都用动作本身的授权谓词算（`ownsCancellation`、从 `stopTask` 抽出的 `stopRoot()`、`answerableQuestion`），只在本地算，key 不转发给 Root。Web 只在这些事实为真时显示按钮，否则显示一行原因和下一步（属于另一个 Home / 运行 `cafe web` 关联 / 由 agent 或 MCP 发起 / 需要 https）。「需要你的答复」只在本人能答时出现，其余为「等人答复」。
- 「我的」页（`#/mine`，导航计数 = 等你回答的问题数）走 `/api/inbox`；Feed 顶部一行「有 n 个问题等你回答 →」。inbox 的重读：子会话事件或本机人类会话的 created/closed，1 秒去抖；已加载的后续页在刷新时保留；`GET /api/owner` 只在启动、重连、关联/取消关联后读。
- 第二步（同一个人）：`owner_links` 是 STATE_MAPS 的一项，首次关联时在写事务里建表，读时容忍不存在（老 Home 不会再跑 `stateSchema()`）；不设写者下限，回退后关联失效、设备变回自己，安全。`ownerMatches()` 是唯一的 owner 比较（person(存的) == person(调用方)），`ownsCancellation`/`ownsHumanOrder`/`clarificationOwner`/`answerClarification`/`inbox`（`ownedBy` 改为 `IN (…digestsOf(person))`）都走它。存的 owner 摘要和事件 actor 不改：澄清回答的 actor 仍取父单 owner 摘要，复制端 `missingClarificationEvidence` 不受影响（有测试）。
- 关联：`POST /api/owner/pair-codes` 只在回环、需要 operator 凭据 + CLI owner key；码 26 位 base32、5 分钟、一次、最多 16 个，内存里只存摘要。`POST /api/owner/pair` 用浏览器自己的 key 兑换（回环或 HTTPS）；已关联到别人、或自己是有设备的人 → 409，绝不静默改绑；设备不能当别人的 person（一层）。`DELETE /api/owner/pair`、`POST /api/owner/unlink-all`（同时作废该人的未用码）、`GET /api/owner`。
- CLI `cafe web [--print] [--link] [--unlink-all]`；`--link` 打印 `https://…/#token=…&pair=…`，没有加密地址就拒绝。Web 从 `#pair=` / `#token=…&pair=…` / `#/path?pair=…` 取码，立刻从地址栏去掉，只在用户点「关联」后兑换；Settings →「这个浏览器」显示状态、`cafe web` 和「取消关联」。关联按地址（origin）区分。
- 小项：Network 页对 `tls_required`/`not_root` 的拒绝在页面打开期间记住，不再每次名册变化都请求一次。

**评审。** 规格评审 approve with changes（C1 关联码可被他人铸造后静默改绑 → operator 门槛 + 点击确认 + 冲突不改绑；C2 viewer 会过期 → 拆成随详情/子列表重读的两个事实）。整支代码评审 0 CRITICAL / 3 IMPORTANT / 10 MINOR，全部修了，除两项测试缺口：远程明文 HTTP 拒绝/忽略 key、任务根在另一个 Host 时 `stop:false`（单机测试难构造；逻辑在 `viewerOwnerKey`/`ownerOverSafeTransport` 与 `stopRoot()`，`viewerReason` 的 `taskHost` 分支有单测）。

**验证。** 每个任务先测后改并做反向验证（去掉 owner 判断 / 去掉 person() / 去掉拒绝记忆，测试都会变红）。完整回归一次：2 个真失败（路由表少登记 5 条新路由；Notice 提示文案改了），已修复复跑通过；偶发 0。typecheck、Web check/build、`routing:eval` 74/74、`test:release` 通过。合并后重启本机 Root：旧 Home 正常启动，`state_owner_links` 未建；`cafe web --print` → 用新 key 兑换 → `GET /api/owner` linked → 详情 `viewer {cancel:true, stop:true}` → 浏览器 key 的 inbox 看到 CLI 的会话 → 取消关联，恢复原状。`daemon.stdout.log` 末尾的 `no such table: state_task_stops` 是 12-18 11:57 的旧记录，本次重启无新输出。没跑多 Host 压测和写页闸门：本轮不碰复制，新表只在首次关联时出现。

**给台账维护者的建议。**

```text
#376｜维持「部分解决 P0，待测试者在 ssh1 复测」。本轮复制/legacy 重放零改动。复测：ssh1 升级到当前 main 并重启（先备份 ~/.cafe/cafe.db 与 -wal），/api/health 的 replication.recentRejections 为空、skipped 无 bad_identity，4 个旧 Thread 的 order.routed 到齐。
#386｜维持「部分解决 P2」，等隔离的原生作业环境；本轮 service/config 零改动。
#409｜维持「部分解决 P2」，等指定受看护仓库与费用上限后的真实一轮；本轮 team-goals 指南零改动。
新条目建议（已修，请复测后按已修关闭，P1）｜标题：同一个人在 CLI、Web、手机上是不同的 owner：Web 显示回答/取消/停止却点了报 not_owner，CLI inbox 不列 Web 发起的会话。现象（main 572c3c2 可复现）：在终端 cafe ask 发起、成员 escalate 一个澄清，在 http://127.0.0.1:4777 打开该会话输入答复提交 → not_owner；点「停止整个任务」→ not_order_owner；Web 发起的会话 cafe inbox 不列、cafe answer 拒绝。修复：Web 只在 daemon 说本浏览器可以时才显示回答/取消/停止，否则写明原因和下一步；新增「我的」页；cafe web 用一次性关联码（operator 凭据 + CLI key 铸造、5 分钟一次、页面上点「关联」才生效）把浏览器关联为同一个人，之后两边互相能回答、取消、停止，inbox 一致；手机用 cafe web --link（需 TLS 网络），丢失用 cafe web --unlink-all。复测：1）不关联时，在 Web 打开 CLI 发起且有待答澄清的会话：不出现答复框和停止按钮，显示「运行 cafe web 关联本浏览器」；2）运行 cafe web 点「关联」后，同一会话出现答复框，提交成功，cafe thread 能看到答复；「我的」页列出该问题与会话，导航计数正确；3）Web 新问一个问题，cafe inbox 能列出、cafe cancel 能取消；4）Settings →「这个浏览器」取消关联后回到 1）的状态；5）打开别人的关联链接：点「关联」前不发任何请求；已关联的浏览器兑换别人的码返回「已关联到别人」，不改绑；6）cafe web --unlink-all 后，之前打印但未用的 --link 链接失效。证据 tests/thread-viewer.test.ts、owner-links.test.ts、owner-pair.test.ts、web-mine.test.tsx、web-pair.test.tsx、web-viewer-reason.test.tsx、web-linked-tasks/web-task-stop（拒绝情形）；规格 docs/superpowers/specs/2026-12-19-cafe-one-person-design.md rev.2。
新条目建议（已修，P3）｜明文 Root 的 Network 页每次名册变化都请求 /api/hosts/removed 并得到 403。修复：拒绝在页面打开期间记住，只请求一次。复测：明文 Root 打开 Network 页，让一台子机上下线，浏览器网络面板里 /api/hosts/removed 只出现一次。证据 tests/web-removed-hosts.test.tsx。
复核（不改）｜#348：「回复成功后又无条件报告同一正文」的触发路径在当前 Pi 扩展里已不存在（有活跃 Order 时只走正常回复）；按正文去重会吞掉独立报告，维持原取舍。#299：CLI 已无 4000 字截断。#349：失败留痕是原则，维持「不是缺陷」。#346：纯技术债，用户不可见，不单独做。
台账文件｜cafe_dogfooding/issue-20261119.archive.md 仍缺失（不在 git 历史里），issuemd 报 W278×348，已关闭条目的正文读不到；请测试者找回并提交。
```

**下一步 / 等人。**
- #376：等测试者在 ssh1 复测（升级前备份 `~/.cafe/cafe.db`）。
- #386、#409、#335：外部条件不变；Discord 真机端到端需要 bot token。
- 测试者复测上面的新条目，特别是手机 `cafe web --link`（需要 TLS 网络和已信任的证书）。
- 可选：「我的」页按频道筛选；`viewer` 的远程明文与跨 Host 停单两种情形补集成测试（需要非回环客户端或双 Host 夹具）。

### Round 157 — #414、#430、hub 状态共用与 Web 显示拒绝、#410 停单 ID、#397 inbox

**用户决定（本轮）。**
- 按建议顺序做：#414 → #430 → hub 状态共用（含 Web 显示 `rootRefusal`）→ #410 删 `operationId` 入口 → #397 inbox（规格 → 独立评审 → 计划 → 实现）。
- #410：跨 Home 控制权交接改为延后；停单以任务为唯一身份，调用方不再能传 `operationId`。
- #397：删去「目的端回执」「离线保存答案」两项，只做 inbox。
- #344：按已知限制收窄后关闭（OMP 无关闭 MCP 的开关；`mcp.shared=true`）。
- #376：开发侧拿不到 ssh1 与测试者的 Root，现场复测交给测试者。
- `tests/.flaky.jsonl` 那条未提交记录已还原：它是 Round 155 开发时 `host-revocation` 第 149 行 403 断言的红灯残留，不是偶发失败。

**#414。** `cafe thread --children` 不再用 `.catch(() => [])` 吞掉服务端 400。规则：主数据请求一律不吞错，装饰数据（名字、health）可以降级。CLI 里其余 54 处 `.catch` 都是装饰，未动。

**#430。** `removedHosts()` 在子机抛 `not_root`，在明文 Root 抛 `tls_required`（403）；只有 TLS Root 才返回列表（可能为空）。Web 遇到错误时本来就隐藏「已移除的机器」一节。join-command 在明文 Root 上带 `replaceHost` 时，也从误导性的 `operator_required` 变成 `tls_required`。

**hub 状态共用（#428 收尾）。**
- `packages/protocol/src/hub-link.ts` 的 `hubLink()` 是唯一分类：self / online / refused / local / offline / unknown。
- 渲染方：CLI `rootLine`、`cafe root test`、两个 doctor（共用 `health.ts` 的 `rootCheck`）、Web 顶栏（`Shell.tsx`）和 Network 页。
- daemon：snapshot 带 `rootRefusal`；`setRootRefusal()` 在原因变化时写一次日志并推送 `root/refusal`；连上、或 `setRoot` 换 hub 时清除。
- Web：被拒绝时顶栏显示「中心节点拒绝了本机」（红色），Network 页显示原因和下一步命令。中英文都有。

**#410。** HTTP 与 peer RPC 都不再接收 `operationId`。daemon 用 `ulid()` 生成，只为兼容 protocol 7 节点随 `task/stop-forward` 转发；等全网升级后可以整体删除。

**#397 inbox。** [规格 rev.2](../superpowers/specs/2026-12-19-cafe-inbox-design.md)（末尾是独立评审记录）· [计划](../superpowers/plans/2026-12-19-cafe-inbox.md)
- 「我的」= 本客户端 owner 凭据的摘要。Order 的 owner 由 `orderOwnerSql()` 唯一定义（`cancel-owner ?? human-owner`），inbox 和 `cafe cancel`/`stop`（`Store.orderOwnerDigest` → `ownsCancellation`）共用。
- 会话列表：`threads` 上的 VIRTUAL 生成列 `human`（`from.id` 以 `cli:` 开头，带 `json_valid` 保护）加部分索引 `threads_human_created`，首次使用时按需、幂等地添加。**不是 schema 阶梯步骤**：阶梯步骤会抬高写者下限，挡住回退。`ownedBy()` 做 keyset 分页，每次最多遍历 5,000 条人类会话，超出时返回 `partial` 和续页游标。
- 待答问题：复用 Store 内存中的 `pendingQuestionIds()`，用 `answerableQuestion(meta, digest)` 过滤。这个谓词就是 `cafe answer` 的授权条件（`clarificationOwner`：本机人类父单、owner 摘要、提问者已送达；加上任务未停、状态 awaiting）。列表里的 `openQuestions` 计数也改用它，所以列表不会再提示答不了的问题。
- `GET /api/inbox`：只允许本机回环或 HTTPS，需要 `x-cafe-order-owner`；`as` 在 daemon 端过滤，分页和计数因此保持准确。
- CLI：`cafe inbox [--as] [--limit] [--cursor]`。先列「needs your answer (n)」并带 `cafe answer` 命令，再列「your conversations」。`--json` 是视图对象。遇到旧 daemon 只提示重启。
- 实测：2 万条时，全部匹配 0.13 ms，每 50 条匹配 1 条 4.8 ms，触到上限 9 ms；每次写 meta 多约 3.5 µs（`putThread` 约 4.4 ms）。
- 已知边界：Web 和 MCP 有各自的凭据，CLI 的 inbox 不列它们发起的会话。同一 Home 上通过 shell 调用 `cafe ask` 的 agent 与 CLI 共用凭据。

**评审。**
- 规格评审：需要修改后通过（0 CRITICAL / 5 IMPORTANT），已全部并入 rev.2。
- 代码评审：0 CRITICAL / 0 IMPORTANT / 7 MINOR。修了 5 条：换 hub 时清除拒绝原因、`--as` 改到服务端过滤、他人的问题在读日志前就跳过、`rootLine` 死分支、规格文字。没修的 2 条：明文 Root 的 Network 页每次多一个返回 403 的请求（无害）；极老 daemon 下 CLI doctor 从「unknown」变成「offline」（可以接受）。

**验证。**
- TDD 先红后绿。反向验证：去掉 owner 比较后，`tests/inbox.test.ts` 变红。
- 完整回归：发现 2 个真失败（命令树快照，以及一条孤立的文档注释），都已修复，相关文件复跑通过；偶发失败 0 条。
- typecheck、Web check 和 build、`routing:eval` 74/74、`test:release` 全部通过。
- 合并后重启了本机 Root daemon：旧 Home 正常启动，团队成员自动重新注册，`cafe inbox` 在真实库上可用（索引按需建出）。
- 没跑多 Host 压测和写页闸门：本轮不碰复制；新索引只在第一次读 inbox 时建，之后才增加写入成本（实测 +3.5 µs）。

**给台账维护者的建议。**

```text
#414｜建议关闭（已修）。CLI 不再吞掉服务端 400：cafe thread <P> --children --children-cursor <未知/跨父/已删> 以 rc=1 输出「unknown children cursor … start again without a cursor」，--json 输出 {error:"bad_request", message}；合法游标与末尾游标（children:[]）不变。复测：真实 Root 上 cafe thread 01MA42P5D04PW802KTJR3R1H0Y --children --children-cursor bogus 应 rc=1。证据 tests/thread-paging.test.ts「#414: the CLI reports a refused children cursor」。
#430｜建议关闭（已修）。子机上 GET /api/hosts/removed 返回 400 not_root（「only the hub lists removed machines; run this on the hub」），cafe host removed rc=1；明文 Root 返回 403 tls_required（「machines are removed (certificate revoked) only on a TLS network …」），CLI rc=1；TLS Root 无移除时仍 200 [] 与 no removed machines（rc=0），有移除时列表与 --replace 提示不变；Web「已移除的机器」在子机/明文 Root 上不显示。复测同 probes-20261218-r186/removed-list.mts。证据 tests/host-revocation.test.ts「#430」。
#428 追加（Web 小项已做）｜被吊销机器的 Web 顶栏显示「实时更新中 · 中心节点拒绝了本机」（红色），Network 页显示「中心节点拒绝了这台机器」、原因与下一步命令（cafe host invite --replace <host> …），不再显示「连不上中心节点」；daemon 重连成功后立即恢复为在线（root/refusal 推送，无需刷新）。CLI status/daemon status/doctor/root test 与 Web 现在共用同一个分类 hubLink()（self/online/refused/local/offline/unknown）。复测：TLS 隔离 Root，forget pc1 后在 pc1 打开 Web。证据 tests/web-hub-status.test.tsx「#428」、tests/hub-link.test.ts、tests/host-revocation.test.ts（snapshot.rootRefusal）。
#397｜建议关闭（判据收窄后已修，owner Round 157 决定）。cafe inbox 改为按本客户端的 owner 凭据（cancel-owner ?? human-owner，与 cafe cancel/stop 同一规则）由 daemon 选出，不再取全机最近 200 条再按 cli@ 过滤：先列「needs your answer (n)」——本人现在能回答的澄清（与 cafe answer 授权同一谓词：本机人类父单、owner 摘要匹配、提问者已送达、任务未停、仍 awaiting），每条带 cafe answer <parent> <child> '<answer>'；再列「your conversations」，keyset 分页（--cursor，默认 30 条），单次最多走 5,000 条人类会话，超出时标 partial 并给续页命令；--as 只按显示名过滤；--json 为 {questions, threads, hasMore, nextCursor?, partial?}；旧 daemon 提示 cafe daemon restart。GET /api/inbox 只允许本机或 HTTPS。判据调整：删去「目的端正回执」「离线保存答案」两项（owner 决定不做：多一套投递状态机，收益只是提前打字；对方 Home 上线后问题就在 inbox 顶部）。已知边界：Web/MCP 用各自凭据，CLI inbox 不列它们发起的会话（CLI 也答不了那些问题）；同一 Home 上 shell 调用 cafe ask 的 agent 共用 CLI 凭据。复测：teamlab 上 headless dev2 escalate 一个澄清后，再制造 >200 条新 Thread，cafe inbox 首屏仍列出该问题与原会话；回答后问题消失。证据 tests/inbox.test.ts（250 条噪声之下、他人凭据不列、HTTP 401、CLI 文本/JSON、回答后移除，含反向验证）、tests/inbox-store.test.ts；规格 docs/superpowers/specs/2026-12-19-cafe-inbox-design.md rev.2（含独立评审记录）。
#410｜建议收窄后关闭（owner Round 157 决定）。本机与跨 Home 停单均已实测闭合（r186 真机 TUI）。operationId 判据按设计消除：停单以任务为唯一身份（同任务重复停单读回首次结论），调用方不再能传 operationId（HTTP 与 peer RPC 均不接收，daemon 自行生成，仅为兼容 protocol 7 节点随 stop-forward 转发），因此「同一 ID 异范围复用须冲突」不再适用。跨 Home 控制权交接（发起方预留唯一接单方、接单方持久接受、早到 stop）改为延后：Round 151 已定不转移控制权，目前无真实案例；重开条件为出现「发起 Home 长期离线导致团队任务无人能停或无法收尾」的真实报告。证据 tests/task-stop.test.ts（调用方传入的 operationId 被忽略、记录为 daemon 生成的 ULID）。
#344｜建议按已知限制收窄后关闭（owner Round 157 决定）。Pi headless 隔离默认值自 r174 上线并经真实 Pi 验证；OMP 19.4.1 已复核：无 --no-mcp，配置无 MCP 总开关，--no-tools 会连 cafe 扩展一起关掉；OMP 默认 mcp.shared=true，MCP 进程由常驻进程共享、不随每个 worker 复制。记录为已知限制；三臂九单不再是关闭条件。重开条件：OMP 提供关闭开关，或实测共享 MCP 仍占明显内存。
#293｜建议关闭（判据 1–3 已满足）。TUI 弹窗有 waitingFor（/api/agents、team status、digest）；headless 由 RpcDialogCanceller 自动取消并有 escalate/abort 上限；#344 的 headless 隔离是结构性解法；#423 起不属于任何单的弹窗只通知人。判据 4 本身是升级触发条件（出现真实「下一单无法交付」再开），不构成未完成项。
#376｜维持「已修，待现场复测」。开发侧拿不到 ssh1 与 U-V6DYPJ6V-0002，复测需测试者：ssh1 升级到当前 main 并重启后，/api/health 的 replication.recentRejections 为空、skipped 无 bad_identity，4 个旧 Thread 的 order.routed 到齐。建议先备份 ~/.cafe/cafe.db（含 -wal）。
#386、#409｜不变（#386 等隔离原生作业；#409 等指定受看护仓库与费用上限）。
台账文件｜cafe_dogfooding/issue-20261119.archive.md 缺失，issuemd 报 W277/W278，已关闭条目（如 #346、#348）的正文与判据读不到；请找回或提交归档文件。
```

**下一步 / 等人。**
- #376：等测试者在 ssh1 复测（升级前先备份 `~/.cafe/cafe.db`）。
- #425：真实 TUI 已由测试者在 r186 复测通过。
- #386、#409、#335：外部条件不变。Discord 真机端到端仍需要 bot token。
- 可选小项：明文 Root 的 Network 页不请求 `/api/hosts/removed`（需要 snapshot 暴露 TLS 状态）；Web 用自己的凭据接入 `/api/inbox`，做「我的」视图。

### Round 156 — 台账 #411–#429 处理、#376 合法历史重放、#425 停单保险

**用户决定（本轮）。**
- 按 Round 155 之后的建议顺序做：
  - A：吊销收尾；
  - B：停单正确性；
  - C：读取参数在服务端统一；
  - #376 先写规格、独立评审，再写计划并实现。
- 批准改写必要的判据，允许必要的付费真跑。本轮没用到付费真跑：#425 用回环脚本模型在真实 Pi TUI 里复现。
- 三处推翻了旧裁定：
  - #422 去掉 10 分钟窗口；
  - #423 去掉对话框等待的唤醒例外；
  - #376 不再以双闭库对账作为修复的前提。

**A. 机器接入。**
- **#427**：`cafe connect --invite <真码>` 一律向 Root 兑换。Root 对同一机器重放同一个码本来就是幂等的。只有两种情况仍按已登记处理，只改地址和 token 并输出 `alreadyEnrolled: true`：
  - 占位符模板；
  - Root 回答 `invite_not_found`，而本机仍有证书。

  被吊销的机器重用旧码会得到 `host_revoked`，并提示 `--replace`。`enrollHostFromRoot` 的错误现在带上 Root 的错误码。新增真实 CLI 用例：在已登记的 Home 上 forget → `--replace` → 原样运行打印出的命令 → 重新上线。
- **#428**：daemon 记录 Root 最近一次拒绝握手的情况（错误码、原因、下一步），保存在 `daemon.rootRefusal`，连接成功后清除。
  - 读它的地方：`/api/health.rootRefusal`、`cafe status`、`cafe daemon status` 的 root 行（`rootLine`）、两个 doctor（共用 `health.ts` 的 `refusedRootCheck`，级别为 fail）。
  - `cafe root test`：daemon 运行时以 daemon 自己的上行链路为准，被拒绝就以非零退出；只有 daemon 没在运行时才用 token 探测。
  - 同一原因只记一次日志；`revokedMessage` 不再出现 `<hub>`、`<code>` 占位符。
  - 被拒绝时不再显示 host-auth 那条「Root offline」警告。
  - Web 尚未接入 refusal：Network 页仍显示 hub 离线。小项，留待以后。
- **#429**：已吊销的机器再 forget 一次，revision 也会加 1。

**B. 停单。**
- **#421**：`prime()` 遍历子单时，按与开放 Order 相同的 `task` 归属规则过滤；没有 task 的老子单按父子关系判断。
- **#422**：去掉 `watchRestart()` 和 10 分钟计时器。新规则：本 Home 的受管参与者，只要自本次启动以来还没申报过（按 agentId 或地址），就是 `not_reconnected`，一直保持到它申报为止。
  - 测试夹具 `barista()` 改成和真实扩展一样：声明 `order-start` 就会申报。
- **#426**：`cafe thread` 详情改用 `taskStopLines`。
- **#423**：`sendWake` 是唯一能触发模型轮次的入口。
  - 受管会话只有拿到许可才唤醒。
  - 等待成员的 `waitingFor` 里的 Order pair 加入许可请求。
  - 不属于任何单的弹窗只通知人，不占用 60 秒观察间隔。
  - 去掉 `always` 例外，文档（teams 中英）同步修改。
- **#425**：
  - 根因核实：Pi 1.7.0 在 TUI 下的 `ctx.abort()` 路径与 headless 相同，最终经 `restoreQueuedMessagesToEditor({abort})` → `session.abort()` → `agent.abort()` → bash 工具对进程组调用 `killProcessTree`；agent loop 会用 `Promise.all` 等工具结束。
  - 复现：新增 `scripts/task-stop-tui-e2e.ts`（tmux + 真实 Pi TUI + 回环模型；`TUI_GLOBAL_EXTENSIONS=1` 会连同个人的全局扩展一起加载）。两种配置都通过，现场问题没有复现。
  - 加了一道不依赖根因的保险 `packages/pi-extension/src/reap.ts`：因停单中止的 run 结束后，先结束这轮 run 期间出生、仍存活的本进程子进程组（检测方法是一次 `ps`，只在停单时执行），再结算许可。
  - 扩展自己拉起的 daemon 启动器记录在 `ownGroups` 里，永远不会被结束。

**C. 读取边界在服务端统一（每条规则只维护一处）。**
- **#415**：`channelArg()` 统一处理 query、path 和 Order 里的频道：可选的前导 `#` 加 `ChannelName` 校验，不合法返回 400。
  - Order 创建只去掉 `#`，由 schema 报错，保留 #383 的结构化 issues。
  - 频道 Thread 页返回 `channel`。
- **#414**：子单游标未知、属于其他父单或已删除时返回 400。
  - 由 store 的 `childCreatedAt()` 判断。
  - child Home 不认识这个游标时交给 Root 判断。
- **#419**：`threadNotFound()` 统一处理 detail、result、stream 三个路由，消息里带 Thread ID 和是否在本机被删除；路由兜底的 404 也带上说明。
- **#420**：`checkEventFilter()` 在流开始前拒绝三类过滤值：
  - 未知的事件类型（列出全部合法类型）；
  - 本机不存在的 Thread；
  - 未知的机器。

  `cafe tail` 只对 5xx 和断连重试。
- **#416**：CLI 改读 health 里已有的 `metrics.threadsTotal`，daemon 不增加任何开销。
- **#413**：新增 `packages/cli/src/clock.ts`，是 CLI 唯一的时间标签：今天显示 `15:32:11`，其他日期显示 `Dec 16 15:32`，跨年再带上年份。`cafe thread` 的事件行带时间。
- **#411/#412**：
  - drift 增加 `dirGone`，下一步由 `rosterDriftNext()` 唯一决定：目录已删除给 `team remove`，否则给 `team sync`；
  - 没有 team 块的 `.cafe` 是身份文件，不再算作「skipped」，也不再提示 repair。
- **#417**：路径授权的唯一键是 (rosterRoot, member, target)，即 validate 一直使用的那个键。
  - trust 时合并重复授权；
  - revoke 时撤销同一个键下所有尚未撤销的授权。
- **#418**：团队成员的 hint 身份改为 `team/member@host`。
- **#424**：测试改为等待 fake runtime 写出 argv 行。

**#376（P0）：Root 合法历史的重放。** [规格 rev.2](../superpowers/specs/2026-12-18-cafe-legacy-history-replay-design.md)（§7 为独立评审记录）· [计划](../superpowers/plans/2026-12-18-cafe-legacy-history-replay.md)
- **事实**（代码取证，经子代理调查与评审复核）：TLS 模式的 Root 不可能新写出没有 `eventHostId` 的行。
  - 本地构造事件时，只要 `network` 为真就写入 `eventHostId`；
  - 明文链路会被拒绝；
  - Root 的来源检查要求 `eventHostId` 等于链路身份。

  这类行只有四个来源：旧版本、任何版本的明文运行期、一次性 JSONL 导入、以及将来被提升为 Root 的子节点。它们都是 Root 当年在没有身份验证时接受、并早已展示给所有人的内容。
- **§3.1**：子节点在已认证的 Root 上行日志（`fromRoot`）上收到没有 `eventHostId` 的行时，视为 Root 自己的历史。
  - 不再重新推导来源证据（owner、assignment、delivery）；
  - 形状校验照常执行；
  - 没有 creation 的状态转移按名拒绝，不暂存。
- **§3.2**：每个 Order 只写一条 creation（`sameCreation`）。
  - 脚手架留下的 `<orderId>:created` 按形状识别；
  - 其他情况比较 Order 本身；
  - 不同的 creation 按 `StorageConflict("event_conflict")` 拒绝。
- **§3.3**：订单所有者写的 `subthread.closed` 可以跨链路接受（此前在每条链路上都被无条件拒绝）。
- **§3.4**：`replication.recentRejections` 记录最近 20 条拒绝，带 Thread、事件、错误码和原因。
- **§3.5**：升级后首次启动时，子节点删除自己的 `fromRoot` 接收记录，从位置 0 重新补齐一次（kv 标记 `legacyHistoryReplay376`）。已持有的行每条只需一次键读取，以前被拒绝的行这次会写入。
- **测试**：`tests/legacy-history-replay.test.ts`，7 个用例。夹具是一个明文 Root 跑完一个真实 Order，写出的行天然就是老格式。修复前同一段历史有 4 条被拒，与现场一致；反向验证时 6 个用例中有 5 个转红。

**验证。**
- 每项都按 TDD，先红后绿；关键项做了反向验证（#429、#423、#417、#376）。
- 完整回归：409 个文件（1 个默认跳过），2,849 通过，3 跳过，无不稳定用例。第一次完整运行查出两处由本轮引起的问题，都已修复：Order 频道的结构化 issues 被 `channelArg` 抢先拒绝；有一条文档注释挂空。
- 多 Host 压测：3 轮，分支 0 失败、base 0 失败（34 个文件，负载 49.9）。
- `node scripts/task-stop-e2e.ts` 8/8；`node scripts/task-stop-tui-e2e.ts` 两种配置均通过。

**给台账维护者的建议。**

```text
#427｜建议关闭（已修）。cafe connect --invite <真码> 一律向 Root 兑换；被移除的机器原样运行 cafe host invite --replace 打印的命令即可回来。复测：TLS 隔离 Root，forget pc1 → 在 Root 上 cafe host invite --replace pc1 → 在 pc1 原 Home 原样运行打印的命令（不再出现 already enrolled）→ cafe daemon restart 后 rootOnline=true、binding 为 enrolled 且 revision 更高；重跑同一命令只重放、不变；占位/未知码在已登记机器上输出 alreadyEnrolled。证据 tests/tls-cli.test.ts「#427」。
#428｜建议关闭（已修）。被吊销机器的 cafe status、cafe daemon status、cafe doctor（含 --json）显示「hub refused this machine (host_revoked)」及 next: cafe host invite --replace <host>；cafe root test 在 daemon 运行时以其上行为准，被拒非零退出；同一原因只记一次日志，无 <hub>/<code> 占位。复测同 #427 前半段。证据 tests/host-revocation.test.ts。Web 的 Network 页尚未显示拒绝原因（另记小项）。
#429｜建议关闭（已修）。对已吊销机器再 forget 一次 revision 也 +1，之前签发的 --replace 邀请失效，之后新签的可用。证据 tests/host-revocation.test.ts（含反向验证）。
#421｜建议关闭（已修）。停单参与者只沿本任务的 task 归属遍历。复测 r179-410-cross-task-prime：停止 A 的 reasons 不含 devB，B 的子单仍开。证据 tests/task-stop.test.ts「#421」。
#422｜建议关闭（已修，判据 1 按新设计）。去掉 10 分钟窗口：自本次启动以来未申报的受管参与者一直是 not_reconnected，直到申报（或被移出）。复测 r179-410-restart-watch-window：now+10min+1 与 +7 天都不是 stopped；成员重新申报无 grants 后为 stopped。证据 tests/task-stop-restart.test.ts。
#423｜建议关闭（已修）。所有 observer 唤醒走同一许可入口：等待成员带 Order 时随 order/start 申请，拿到许可才唤醒；不属于任何单的弹窗只在 observer 终端提示人、不进模型；失败单与等待项一起只列出获许可的。证据 tests/pi-extension-task-stop.test.ts「#423」两例、tests/pi-extension-session.test.ts。
#425｜建议改为「部分解决，待真实 TUI 复测」。现场未能复现（scripts/task-stop-tui-e2e.ts：真实 Pi 1.7.0 TUI + tmux + 回环模型，含个人全局扩展的变体，均通过：命令被终止、从未在命令运行时显示 stopped）。Pi 源码核实 TUI 的 ctx.abort 与 headless 走同一 killProcessTree 路径。新增保险：因停单中止的 run 结束后，扩展结束这轮 run 期间出生、仍存活的本进程子进程组，再结算许可（packages/pi-extension/src/reap.ts，tests/pi-extension-reap.test.ts）。复测：teamlab 真实 TUI 中 dev 跑 sleep 300，父 Thread cafe stop，确认 sleep 退出后才显示 stopped。
#426｜建议关闭（已修）。cafe thread 详情对已停任务显示 stop 行与原因，不再只显示 task status: awaiting_report。证据 tests/task-stop.test.ts。
#413｜建议关闭（已修）。CLI 唯一时间标签：今天 15:32:11，其他天 Dec 16 15:32，跨年 2025-01-02 09:05；threads/inbox/channel threads/search/tail 一致，cafe thread 事件行带时间；--json 不变。证据 tests/cli-clock.test.ts、tests/cli.test.ts。
#414｜建议关闭（已修）。子单游标未知/跨父/已删返回 400「unknown children cursor … start again without a cursor」，CLI 非零；最后一个子单作游标仍返回 children:[] hasMore:false。证据 tests/thread-paging.test.ts「#414」。
#415｜建议关闭（已修）。所有频道参数（channel threads、threads --channel、ask --channel、hide/unhide、snapshot/search/team remove）统一接受 #name；非法频道名 400；提示不再出现 ##。证据 tests/channel-args.test.ts。
#416｜建议关闭（已修）。cafe status / daemon status 显示真实总数（traffic: 788 thread(s)），--json 保留 threads 并增加 threadsTotal；复用 health 已有计数，无新开销。证据 tests/cli-thread-count.test.ts。
#419｜建议关闭（已修）。未知 Thread 的 404 带 message「no Thread <id> here (unknown ID, or not on this Host)」，本机删除过的说明 deleted here；detail/result/stream 与路由兜底一致；cafe thread/wait 与 --json 输出该说明。证据 tests/thread-paging.test.ts「#419」。
#420｜建议关闭（已修）。/api/events 在开流前拒绝未知 type（列出合法类型）、本机不存在的 Thread、未知机器；cafe tail 输出原因并退出，只对 5xx 与断连重试。证据 tests/tail-filters.test.ts。
#411｜建议关闭（已修）。名册目录已删除时 doctor 与 team status 的 next 为 cafe team remove <team>，不再称 running team；只缺 .cafe 时仍为 team sync --dir。证据 tests/team-roster-gone.test.ts。
#412｜建议关闭（已修）。只有身份的 .cafe 不再被列为 skipped/repair；提示「<path> is an agent identity, not a team roster」并给 --dir / team status <team>；上层名册发现不受影响。证据 tests/team-roster-discovery.test.ts。
#417｜建议关闭（已修）。路径授权唯一键 (roster root, member, directory)：trust 合并历史重复，revoke 任一条即撤销该目录的全部授权。真实 Root 上 teamlab/mon 的两条重复：下次 trust-path 会合并，或 revoke-path 任一条即全部撤销。证据 tests/team-path-auth.test.ts「#417」（含反向验证）。
#418｜建议关闭（已修）。团队成员的 hint 身份为 team/member@host，同 Host 不同团队的同名成员分开统计与惩罚；旧 name@host 记录对团队成员不再适用、由新结果重建。证据 tests/routing-hints.test.ts。
#424｜建议关闭（已修）。测试等待 fake runtime 的 argv 记录，4 路并行连跑稳定。
#376｜建议改为「已修，待现场复测」并按新判据验收（判据 8 由代码取证替代双闭库对账，owner 本轮决定）。子节点在已认证的 Root 上行日志里收到无 eventHostId 的行时视为 Root 自己的历史（不再重推来源证据，形状校验照旧）；每个 Order 只写一条 creation（合成 :created 按形状识别）；subthread.closed 可从订单所有者跨链路接受；health 新增 replication.recentRejections；升级后首次启动从位置 0 重读 Root 日志一次。复测：ssh1 升级并重启后，/api/health 的 replication.skipped 不再有 bad_identity，recentRejections 为空，4 个旧 Thread 的 order.routed 已到齐。证据 tests/legacy-history-replay.test.ts（明文 Root 真实历史作夹具，修复前 4 条被拒）；规格 docs/superpowers/specs/2026-12-18-cafe-legacy-history-replay-design.md。
#410｜维持部分解决；#421/#422/#423/#426 已关，#425 待真实 TUI 复测；跨 Home 交接判据不变。
#344｜建议收窄后关闭：隔离默认值自 r174 已上线（Pi --no-mcp --no-extensions -e cafe），本轮真实 Pi 测试（task-stop-e2e、TUI e2e、real-pi-cross-home）均在隔离参数下通过；剩余「OMP 无 --no-mcp」作为已知限制记录，「三臂九单」生命周期演练不再作为关闭条件。若测试者认为仍需，保持未决、不阻塞其他工作。
#293、#397、#409、#386｜不变。
```

**下一步 / 等人。**
- 外部条件：#409、#335、#386。#376 的现场复测（ssh1 升级后看 `recentRejections` 是否为空）需要用户的机器。
- #344：本轮不做（理由见台账建议）。
- Discord 真机端到端仍需 bot token。
- 小项：Web 显示 `rootRefusal`。

### Round 155 — 已移除机器列表与「邀请回来」、Web 列表实测（不做虚拟化）

**用户决定（本轮）。**
- 远程网页和 API 维持共享 token，暂不改逐设备凭据。
- 加「已移除的机器」列表。
- Web 虚拟化先实测再定。

**已移除的机器。**
- **查看**：Root 列出被吊销的机器，有两个入口：`GET /api/hosts/removed` 和 `cafe host removed`。
- **Network 页**：中心机器上多一节「已移除的机器」，每台都有「邀请回来」按钮。
  - 按钮通过只限本机访问的 join command 生成一次性 `--replace` 邀请，并给出在那台机器上要运行的命令。
  - 邀请过期后，页面不再显示为可运行。
  - 列表在机器名单变化时自动刷新。
  - 在其他设备上点击时，会提示到中心机器上运行 CLI。
- **评审修正（IMPORTANT，安全）**：join command 的 `replaceHost` 只接受已吊销的机器。否则，没有操作员凭据的本机进程可以把一台只是离线、仍在册的机器的 Host ID 和名字交给新密钥。其他情况返回 `operator_required`，并指向 `cafe host invite --replace`。反向验证：去掉这条检查后，对应用例失败。
- **另两条评审修正**：
  - 界面只对 `forbidden` 显示「去中心机器上操作」，其他错误显示服务器给的原因；
  - 用例真正兑现了网页生成的邀请。

**Web 列表实测**（headless Chromium，本机；首页默认加载 200 条，「加载更早」每次加 50 条）：

| 条数 | CPU 降速 | 首屏 | 滚动帧 p50 / p95 | DOM 节点 |
|---|---|---|---|---|
| 200 | 无 | 113 ms | 8.3 / 9.5 ms | 2.1k |
| 200 | 4 倍 | 343 ms | 10.7 / 13.5 ms | 2.1k |
| 1,000 | 无 | 103 ms | 8.2 / 10.4 ms | 10k |
| 1,000 | 4 倍 | 306 ms | 34 / 42.9 ms | 10k |
| 3,000 | 无 | 111 ms | 21.9 / 26.7 ms | 30k |

- 加载到 1,000 条需要连点 16 次「加载更早」，3,000 条要 56 次。3,000 条时，每次追加到最后要 266 ms，切换筛选 55 ms。
- 试过只加一行 CSS（`content-visibility: auto`）：3,000 条时 p95 降到 20.3 ms，但 1,000 条时出现了一次 62 ms 的卡顿，所以没有采用。
- **结论**：默认视图即使在 4 倍降速下也流畅。只有主动加载上千条、且设备较慢时才会卡，旧会话通常靠搜索找。按用户定的规则（卡就做，不卡就记录并关掉），这次不做虚拟化，此项关闭。
- **重新打开的条件**：有人反馈翻看大量旧会话时卡顿，或默认首屏条数调高。
- **复测方法**：在临时 Home 里用 `Store.putThread` 预填 N 条，`runDaemon` 加载构建好的 Web，用 Playwright 驱动 Chromium，测量首屏、每次「加载更早」、筛选切换、逐帧滚动（rAF 间隔和 longtask）。CPU 降速用 CDP 的 `Emulation.setCPUThrottlingRate`。脚本没有入库，因为它依赖本机 npx 缓存里的 Playwright。

**验证。**
- 相关套件：host-revocation、web-removed-hosts、web-hub-status、CLI 快照（新增 `host removed`）。
- 完整回归：402 个文件（1 个默认跳过），2,823 通过，3 跳过。前一次运行查出路由表用例漏了新路由，已补上。

**给台账维护者的建议。**

```text
本轮无台账条目变化；新增能力可选复测：TLS 网络里移除一台机器后，中心机器 Network 页「已移除的机器」里出现它，点「邀请回来」得到命令，在那台机器上运行后它重新上线并从列表消失。
其他条目维持 Round 154 的建议。
```

**下一步 / 等人。**
- 外部条件不变：#409、#335、#376、#386。
- 剩余待选：Discord 真机端到端（需要 bot token）。逐设备凭据已决定暂不改。Web 虚拟化已按实测关闭。

### Round 154 — 移除即吊销（TLS 网络）、CI 加 Node 24

**用户决定（本轮）。** CI 加一列 Node 24；下一大项选「双向 TLS」。核实后发现双向 TLS 在 11-27 那批已经实现：Host 链接互验证书，并核对 Host ID、Root 绑定和 SPKI 指纹。真正缺的是吊销，用户选「移除即吊销」，不另设开关。[规格 rev.3](../superpowers/specs/2026-12-18-cafe-host-revocation-design.md)（§6 规格评审，§7 代码评审）· [计划](../superpowers/plans/2026-12-18-cafe-host-revocation.md)。

**做了什么。**
- **Root 上「移除机器」（`forgetHost`）在 TLS 网络里同时吊销这台机器的证书绑定。**
  - 吊销最先写（随后才清理其他记录），并把 revision 加 1，这样移除前发出的、或正在兑现的 `--replace` 邀请都会失效。
  - 写完后关闭到它的链接，把绑定表推给所有子机器，子机器各自断开到它的链接。
  - 旧版本移除过、只剩绑定的机器，按名字再移除一次即可吊销。
- **被吊销的机器在这些地方都被拒绝，错误码 `host_revoked`（HTTP 403），提示里写明回来的命令：**
  - 连接 Root；
  - 与其他机器直连；
  - 证书续签，包括签名过程中被移除的情况；
  - 重放原邀请；
  - 用同名普通邀请时，提示改用 `--replace`。
- **回来的路：** 在中心机器上运行 `cafe host invite --replace <host>`，再在那台机器上用新邀请连接。
- **界面。** Root 只在给人看的列表里（API、snapshot、Web 推送，经 `daemonsForPeople()`）标出有证书的机器；路由和发给子机器的列表不带这个标记。Web 的移除确认（中英文）和 `cafe host forget` 的输出按是否吊销给出对应说明。明文网络行为不变。
- **CI 加 Node 24。** verify 改成 Node 22.23.4 和 24.22.3 两列并行。
- **规格评审里一条没采纳。** 评审说 `declaredParentHost` 把名字当 Host ID 查。核实后发现：TLS 网络里 `parentHost` 存的就是 Host ID（`eventHostId ?? host`），查法正确，不是 bug。

**范围说明（代码评审 IMPORTANT，已如实写进界面文案）。** 吊销挡住的是这台机器的 cafe 接入网络：链接、中继、续签、邀请。它仍知道共享的网络 token，用 token 仍能打开中心机器的网页和 API。要连这个也挡住，需要更换 token，或者给远程访问改用逐设备凭据（见「需要你判断」）。

**验证。**
- 新增 `tests/host-revocation.test.ts`，4 个用例：
  - 吊销后，其他机器得知吊销，那台机器重启后被拒绝且提示正确，续签和原邀请都被拒，`--replace` 后能重新加入；
  - 移除前发出的邀请失效；
  - 只剩绑定的旧记录可以吊销；
  - Root 重启后仍然拒绝。
- 反向验证：去掉吊销写入后，4 个用例全部失败。
- 相关套件（forget-host、tls-*、host-*、web-host-reason、CLI 快照）通过。
- 完整回归：401 个文件（1 个默认跳过），2,818 通过，3 跳过，没有未处理错误。上一版有一条文档注释被插在中间、还有一个关停后读库的未处理错误，都已修复。
- 写页门和压测没有跑：改动不涉及事件写入和复制，只多一张小表的读取与一次写入。

**给台账维护者的建议。**

```text
#335｜不变（仍等真机重启验证）。
新增能力（无对应台账条目）：TLS 网络里「移除机器」即吊销其证书；被移除的机器需 cafe host invite --replace 才能回来。可选复测：两台机器组网，停掉一台后在中心机器移除它，再启动它，应看到「removed from the network」提示且连不上；按提示 --replace 后恢复。
其他条目维持 Round 153 的建议。
```

**需要你判断（下一轮）。**
1. **远程网页和 API 的访问是否改用逐设备凭据。**
   - 现状：知道共享 token 就能用。
   - 改用逐设备凭据后，被移除的机器连网页和 API 也打不开，但手机和浏览器的接入方式要变，比如首次扫码或配对。
   - 不改：被移除的机器若要彻底挡住，仍需更换 token。
2. 被移除的机器在界面上不可见。可以考虑在 Network 页加「已移除的机器」列表，并提供「邀请回来」按钮。小项，没做。
3. 外部条件不变：#409、#335、#376、#386。剩余大项：Web 列表虚拟化、Discord 真机端到端（需要 token）。

### Round 153 — CI 修复：Node 22 键截断、Linux 目录身份

**发现。** GitHub Actions 的 `ci` 从 Round 125 前后起在 `main` 上连续失败约 30 次，一直没人注意到。CI 跑在 Linux 上，用 Node 22.23.4（`engines` 允许的最低版本）；本机是 macOS + Node 24，所以本地全绿。CI 的测试步骤里有 6 个真实失败，因为这一步失败，后面的 routing eval、web check、web build 和打包冒烟这些年一直没有跑过。

**修复（3 个提交）。**
- **Node 22 键截断（真实 bug）。** Node 22 的 `node:sqlite` 把 TEXT 列当 C 字符串读，遇到 `\0` 就截断。`task_stops`、`withdrawal_outbox`、`withdrawn_orders` 的键含 `\0`。在 Node 22 上重启后，同一 Thread 的多条停止记录会塌成一条，跨机器的键会塌成主机名。库里存的字节是完整的，所以 `DaemonState.map`/`replaceMap` 改为把键当 BLOB 读出再解码，不需要数据迁移（`packages/daemon/src/store/daemon-state.ts`）。
- **Linux 目录身份（真实缺口，#335 相关）。** 旧规则把「出生时间等于 ctime」当作平台没记录出生时间，这是 libuv 在没有 statx 时的回退行为。但 Linux 上刚建的目录，出生时间本来就等于 ctime，于是删掉重建、又碰巧复用 inode 的目录会被当成原来那个，路径授权和写入范围在目录重建后仍然有效。现在改为每个进程用几个长期存在的路径（临时目录、home 目录、`/`、node 可执行文件）判断一次平台是否记录出生时间（`birthTimesRecorded()`，在 `teams/dir-identity.ts`）。
- **测试本身的平台依赖。**
  - CLI 帮助快照：帮助文本先按真实路径折行，再替换成占位符，所以路径长度会改变折行位置。测试里两个临时路径改为补齐到同一长度。
  - 一个 daemon 存储用例原先放在 happy-dom 的 web 测试文件里，Node 22 打包不了 `node:sqlite`；已移到 `tests/channel-stats.test.ts`。

**验证。**
- 本机 Node 22.23.4（`~/.nvm/versions/node/v22.23.4`）：
  - 复现了 5 个失败，修复后全部通过；
  - routing eval 74/74；
  - web check 和 web build 通过；
  - 打包冒烟通过。
- CLI 快照的反向验证：用 `TMPDIR=/tmp` 模拟 Linux 的短路径，修复前失败，修复后通过。
- Node 24 完整回归：400 个文件，2,814 通过，3 跳过。
- 写页门和压测没有跑：改动只在 state 映射表的读路径，不涉及写入和复制。
- 第一次推送后 CI 的测试步骤已全绿，Linux 上目录身份的修复也就得到证实。随后失败的是从没跑过的打包冒烟：CI 机器上没装 Pi/OMP，「真实运行时只读探测」按设计（#273）不允许被跳过。CI 里改为显式设置 `CAFE_RELEASE_SKIP_RUNTIMES=1`，脚本会打印这项被跳过；本机发版门槛仍然要求真跑。没有在 CI 里装最新版 Pi/OMP，因为上游一变 CI 就会红，而且装的也不是用户实际在用的版本。

**流程补充。** 每轮推送后，用 `gh run list -L 3` 看 CI；失败时用 `gh run view <id> --log-failed` 查原因，并在当轮或下一轮修好。

**给台账维护者的建议。**

```text
#410｜维持「已修复，待复测」；补充：在 Node 22 上重启后停止记录会塌缩的问题已修（键读回被截断），复测时若测试机用 Node 22，请包含一次 daemon 重启后再停止/查看停止状态。
#335｜维持原状态（仍等真机重启验证）；补充：Linux 上删掉重建同名目录、inode 被复用时，旧授权不再沿用（出生时间判断改为按平台一次性判定）。
其他条目维持 Round 152 的建议。
```

**下一步 / 等人。**
- 外部条件不变：#409 指定仓库、#335 真机重启、#376 授权样本、#386 原生作业。
- 待选大项：Web 列表虚拟化、双向 TLS、Discord 真机端到端（需要 token）。CI 已经存在，本轮已修复，不再列为待选项。
- 可以考虑：CI 加一列 Node 24（目前只测最低版本 22），代价是每次运行多花约 7 分钟 Actions 时间。

### Round 152 — 跨机器真跑、多跳删除缺口核实、推送授权

**用户决定。** 从本轮起，每轮做完、合并进 `main` 并通过完整回归（涉及复制或存储改动时，加写页门和多 Host 压测）后，自动推送到 `origin main`，并在总结里写明。只推 `main`，不强推，不删分支。

**跨机器真跑（真实 Pi）。** `CAFE_REAL_PI=1 npx vitest run tests/real-pi-cross-home.test.ts`（默认跳过；可用 `PI_BIN` 指定 Pi）。
- 场景：三台 TLS Home。人在 owner Home 上发问；front 和 dev 是 worker Home 上的 headless Pi 成员，由本地回环脚本模型驱动（零费用）。front 在 worker 上委派给 dev，dev 执行长命令。人在 owner Home 上停止任务。
- 通过的检查：
  - dev 的单由 worker Home 创建，并带 owner 的任务；
  - dev 的命令被中断，worker 上的单变为 cancelled；
  - owner 上的状态为 Stopped；
  - 停止后前门的模型调用为 0。
- 反向验证：关掉转发后，dev 的命令一直在跑，用例超时失败。
- 共用代码：脚本模型和 Pi 成员启动移到 `scripts/pi-loop.ts`，单机脚本 `scripts/task-stop-e2e.ts` 也改用它，重跑 8 项全部通过。

**多跳删除缺口：核实后不需要改。** Round 151 的残留里写过「Root 不把删除通知转给只持有副本的其他机器」。本轮按多跳场景实测：委派链更下游的 Home（收到的是子单的子单）手里没有被删父单的副本，在它那里挂父单下的关联工作本来就会被拒（`unknown_parent`），所以不需要 Root 再转发。曾试写的 Root 转发代码已撤回，避免无用的复杂度；改为新增一条用例固定这个不变量，规格的残留说明已更正。

**验证。**
- 完整回归：400 个文件（1 个是默认跳过的真跑用例），2,814 通过，3 跳过。
- 本轮没有改 daemon 代码（只改测试、脚本和文档），按分层策略不跑写页门和压测。
- 真跑使用已安装的 Pi，没有调用付费模型。

**给台账维护者的建议。**

```text
#410｜维持「已修复，待复测」；补充证据：已用已安装 Pi 在三台 TLS Home 上真跑跨机器停止（另一台机器上 Pi 成员正在执行的命令被中断，状态为已停止，前门停止后零次模型调用）。
#401｜维持「已修复，待复测」；补充：多跳情形（委派链更下游的机器）核实无缺口，那里没有父单副本，挂在它下面的关联工作本来就被拒绝。
其他条目维持 Round 151 的建议。
```

**下一步 / 等人。**
- 外部条件不变：#409 指定仓库、#335 真机重启、#376 授权样本、#386 原生作业。
- 待选的较大事项（需要用户定范围）：CI（GitHub Actions）、Web 列表虚拟化、TLS 第二阶段（双向 TLS）、Discord 真机端到端（需要机器人 token）。

### Round 151 — 跨机器整任务停止（#410 剩余）、远端删除事实（#401 远端）、观察唤醒收紧

**用户决定（本轮开始时选择）。** 跨机器停止采用「停止转发 + 远端准入围栏」，不转移控制权；#401 远端采用「删除事实转发」，不做逐单在线核验。[规格 rev.2](../superpowers/specs/2026-12-18-cafe-cross-home-stop-and-withdrawal-design.md)（§6 是规格评审的修正，§7 是代码评审的修正）· [计划](../superpowers/plans/2026-12-18-cafe-cross-home-stop-and-withdrawal.md)。

**跨机器停止。**
- 任务所在的 Home（A）停止任务后，会把停止转发给所有持有这个任务工作的 Home。这些 Home 从三处找出：A 手里的开放副本、参与过的 Agent 所在机器、各 Home 回报里点名的其他机器（可以逐跳发现）。
- 收到转发的 Home（B）的处理：
  - 按 A 的名义记一行停止，键里带 A。
  - 取消 B 自己建的这个任务的单，并级联到它们的子单。
  - 中断 B 上持有这个任务许可的运行。
  - 从此 B 上的创建、升级、答复、派发和 `order/start` 都拒绝这个任务。
  - 回报 B 这一部分的状态。
- A 的状态合并各 Home 的回报。确认已停止的 Home 记入行里的 `confirmed`。所有 Home 都给出最终答复后记 `settled`，此后不再转发。
- 关联链路放宽：别的 Home 建的父单，它的 `task` 也会被继承。

**远端删除事实（#401）。**
- 在创建它的 Home 上删除已结束的 Thread 时，在同一个删除事务里写一条待发记录（outbox）。收件方是：写过它事件的 Host、它投递过的 Agent 所在 Host、Root。
- 对方收到后记一条撤回记录，键里带发件 Home。之后这张单下的新关联工作（委派、关联跟进、升级）一律拒绝，提示与本机手动删除相同。
- 路由 await 之后的复查覆盖所有关联类型。
- 删除镜像副本不算撤回。

**两轮独立评审。**
- 规格评审：1 CRITICAL、5 IMPORTANT，已全部写入 §6。CRITICAL 是：停止键原来不带 Home，任意 Home 都能伪造停止别人的任务；现在键里带发件 Home，所有匹配都按单自身的任务 Home 计算键。
- 代码评审：4 IMPORTANT，已全部修复（§7）：
  - 单 Home 的停止每次启动都要重扫；
  - 回报「无法确认」的 Home 会被无限重试；
  - 明文网络下待发记录会无限增长；
  - 超长的 `operationId` 会让停止发不出去。

**传输与边界。**
- 转发只走有证书身份的 Host 链路：Root 在线时经 Root 转，否则按需建直连。明文网络不转发，状态照旧显示「无法确认」。
- 收到转发时，来源按链路认定。Root↔子机链路上由 Root 盖章，子机只信上行链路给的来源。
- 后台重试从 5 s 翻倍到 5 min，链路恢复时立即重试，最长一天。旧版本 Home、被遗忘的 Home、回报「无法确认」的 Home 都算已给出最终答复。
- 新表 `withdrawn_orders` 和 `withdrawal_outbox` 都是按需建表（吸取 Round 150 的教训）。撤回记录会抬写者下限；待发记录不抬，普通删除仍然可以降级。

**观察唤醒收紧（#410 已知限制）。** 一次唤醒涉及多张单时，只携带拿到许可的那几张；对话框等待仍会单独唤醒。「只靠来源关联、且已结束的单不遍历」这一限制经评估后保留：这类单的接收方不会再被这个任务唤醒，影响可以忽略。

**验证。**
- `tests/cross-home-stop.test.ts`（三台 TLS Home）4 例：
  - 远端子单被取消，远端许可和升级被拒，状态变为 Stopped 并记 settled；
  - 无路由时显示无法确认，重试后送达；
  - 第三方 Home 伪造的停止无效，而且不遮挡真正的停止；
  - 删除后远端拒绝新的关联子单，删除前跨机委派正常（正反成对）。
- 三个反向验证各自对应的用例变红：去掉转发、去掉撤回检查、键不带 Home。
- 「旧 Home 缺新表」的读写测试；观察唤醒用例及其反向验证。
- 完整回归：399 个文件，2,813 通过，2 跳过。
- 写页门 pagesPerOrder 182.642 → 182.642（+0.00%）。
- 真跑 `node scripts/task-stop-e2e.ts`（已安装 Pi + 本地脚本模型）：8 项全部通过。
- 多 Host 压测：对 main 交错跑 3 轮，每轮 33 个文件、191 例，两边都是 0 失败。
- 本轮没有调用付费模型。真实 Pi 的跨机器真跑没有做：两台 Home 的 TLS 注册脚本还没有写，跨机器部分由上面的三 Home 测试覆盖。

**给台账维护者的建议。**

```text
#410｜建议维持「已修复，待复测」，并补充：跨机器的任务也能停了。在发问的那台机器上 cafe stop（或 Web「停止整个任务」）后，另一台机器上由那边成员建出的子单也会被取消，那台机器不再启动这个任务的新工作，状态会合并各机器的回报（已停止／正在停止／无法确认，并点名联系不上的机器）。需要机器之间启用 TLS；明文网络仍显示「无法确认」。复测：A 机的人问 B 机成员，B 机成员再委派给 B 机另一成员；在 A 机停止任务，B 机两张单都应停下，状态最终为「已停止」。
#401｜建议改为「已修复，待复测」（远端部分）。在创建它的机器上删除已结束的 Thread 后，会通知收到过它工作的机器；那些机器收到后，拒绝挂在它下面的新关联子单和关联跟进（提示与本机删除相同）。父单未删除时跨机器委派照常。复测：r169/r170 序列——Root 上 cafe thread <parent> --rm 后，在 child Host 上让成员对该父单委派，应被拒绝（unknown_parent）；正常跨 Host 委派仍成功。已知不做：别的机器只在收到通知后才拒绝（中间有窗口）；Root 不会把通知转给与这张单无关、只是持有副本的其他机器。
#335｜维持「已修复，待真机复测」。#344、#397 维持。#376 维持 P0 未决等授权样本。#386、#409 维持（#409 仍等指定仓库）。
```

**下一步 / 等人。**
- #335 的真机 APFS 重启。
- #376 的授权样本。
- #386 的原生作业。
- #409 需要用户指定一个有人照看的真实仓库。
- 运行中的 Pi/OMP 成员要重启，才会用上新扩展（观察唤醒的改动）。
- 跨机器真跑脚本（两台 Home 的 TLS 注册 + 已安装 Pi）可以作为下一步补上。

### Round 150 — 整任务停止落地（#410）、改名运行时识别、保留期更正

**#410 整任务停止（已实现）。** [规格 rev.3](../superpowers/specs/2026-12-18-cafe-task-stop-design.md) · [计划](../superpowers/plans/2026-12-18-cafe-task-stop.md)，按计划 Task 1–5 完成，并经过一次独立代码评审。评审提出 2 个 CRITICAL、5 个 IMPORTANT，均已修复，并做了反向验证。
- **任务归属。** 关联的 Order 带不可变的 `task`（根 Order 加创建它的 Home）。只有以下几种经过认证的链接才会写入：委派、上报、澄清答复，以及带交付证明的 `taskProvenance`。最后一种是成员正在处理某个任务时发起的独立提问，交付证明指这张 Order 交给过它或由它创建。只有 provenance 的 `parentOrderId`、旧版本留下的关联父单、复制过来的 `task` 都不会被算进任务。
- **停止记录。** 停止只写一行 `task_stops`。第一次停止时在同一事务里把 schema 下限抬到 14，旧版本（上限 13）从此拒绝打开这个 Home。停止的效果执行完会标记 applied，启动时只补做没标记的那几条。
- **准入规则。** 以下各处统一用 `taskAdmits`：创建、替换在路由 await 之后、澄清答复及其重试、每次 dispatch。
- **受管会话。** 扩展声明 `order-start` 后，每次注入 Order、每次被 Cafe 事件唤醒前都要先申请许可，许可只存在内存里。拿不到答复就什么都不启动：Order 和唤醒都留在队列里稍后重试。唤醒只在空闲时注入，被拒绝的唤醒只提示人，不进入模型上下文。Pi/OMP 的续跑仍算同一次运行，运行结束时结清许可，重连后重新申报。daemon 推送 `task/stopped` 时，会中断持有该任务许可的运行。
- **状态。** 每个停止有一份内存状态，在停止时（或重启后第一次读取时）建好，之后靠关闭事件保持最新，读取时不再回扫日志。结果分三种：Stopped / Stopping… / 无法确认。原因是结构化代码，CLI 和 Web（中英文）各自措辞：旧扩展或其他类型的 Agent、另一台机器、Cafe 重启后尚未重连（10 分钟观察窗）、断开时还持有许可。
- **入口。** `cafe stop <thread> [--order]`；Web 在委派工作仍在跑时提供「停止整个任务」；`GET/POST /api/threads/:t/orders/:o/stop`。原有的 `cafe cancel` 不变。

**真跑（无付费模型）。** `node scripts/task-stop-e2e.ts`：已安装的 Pi 1.7.0 加本地脚本化模型，前门委派给 dev，dev 执行 `sleep`，然后由人停止任务。8 项检查全部通过：dev 的命令被中断，状态为 Stopped，停止后新的关联工作被拒绝，前门停止后的模型调用次数为 0。反向验证：关掉扩展的许可检查后，前门在停止后又被唤醒了 1 次，正是 #410 报告的问题。实现中已知的限制写在规格的 Status 里。

**#344 补充。** 运行时除了看文件名，也看可执行文件所属的安装包（`runtimeOf`）。改名或带版本号的路径同样会套上隔离参数；只有识别不了的包装脚本仍沿用旧启动方式。已做反向验证。

**#397 更正。** Round 149 夸大了「保留期答不了」：已有待答问题或仍在进行的子单时，Root 清理会保留父单，答案可以核验并完成（新增端到端测试）。真正剩下的只有一种情况：配置了 `retention.days`（默认关闭），且对一张早已关闭、超过保留天数、没有任何依赖的 Order 新提问。

**验证。**
- 合并前完整回归：398 个文件，2,806 通过，2 跳过。
- 类型检查和 Web 构建通过。
- 写页门（120 单 / 3 Host / 10,000 条历史）：pagesPerOrder 从 182.667 到 182.675（+0.00%），普通 Order 没有多写。
- 多 Host 压测对 main 交错跑 3 轮：两边都是 0 失败。
- 本轮没有调用付费模型。

**给台账维护者的建议。**

```text
#410｜建议改为「已修复，待复测」。cafe stop <thread>（Web「停止整个任务」）停止整个任务：委派出去的工作被中断，任务不再启动任何新工作（包括子任务完成后不再唤醒前门），状态如实显示 已停止 / 正在停止 / 无法确认 及原因。已用已安装 Pi 1.7.0 + 本地脚本模型真跑通过；关掉许可检查时前门会在停止后被唤醒（即原问题）。复测：团队前门委派后在 Web 点「停止整个任务」，工作者正在跑的命令应停下，前门不再开始新一轮，状态变为「任务已停止」。限制：另一台机器上的工作、旧扩展或非 Pi/OMP 的 Agent 只会显示「无法确认」；成员需重启后才用上新扩展。
#409｜建议改为「可以开始」：#410 已具备，等使用者指定一个有人照看的真实仓库再做目标试跑。
#344｜维持「已修复」；补充：改名或带版本号路径的 pi/omp 也会被识别并隔离。
#397｜维持「已修复，待复测」；更正 Round 149 的限制说明：有待答问题时 Root 会保留父单，答案可完成；只剩「配置了保留期且对早已关闭的旧 Order 新提问」这一种情况。
#335｜维持「已修复，待真机复测」。#376 维持 P0 未决等授权样本。#386、#401 维持。
```

**部署事故（已修复）。** 合并后重启真实 daemon 时，它启动约 10 秒就退出，被 launchd 反复拉起，报错 `no such table: state_task_stops`。原因：state 表只在一次性的 schema 步骤里创建，已有的 Home 不会再跑这一步；而所有测试都用全新的数据库。修复方式：第一次停止时，在同一事务里建表；没有这张表时，读取停止记录返回空。新增了「旧 Home 没有此表」的测试，并做了反向验证。修复后 daemon 稳定运行，团队成员（含 TUI 会话）都已重连。教训：新增 `STATE_MAPS` 表，或任何要在已有 Home 上读的表，必须用旧库测试一遍。

**下一步 / 等人。**
- #335 的真机 APFS 重启。
- #376 的授权样本。
- #386 的原生作业。
- #409：现在可以在指定的、有人照看的仓库上用 #410 做真实目标试跑（需要用户指定仓库）。
- 跨 Home 的任务控制（规格「交接」部分）仍未做；另一台机器上的工作会如实显示「无法确认」。
- 合并后运行中的 Pi/OMP 成员要重启，才会加载新扩展和 `order-start`。

### Round 149 — 澄清按父单 Home 路由、目录身份跨重启、写 worker 隔离、整任务停止规格

**#397 路由与父单提示。** [规格](../superpowers/specs/2026-12-18-cafe-linked-routing-and-open-questions-design.md)（独立评审后定稿，取代 Round 148 的「来源补发义务 + 目的回执」路线）· [计划](../superpowers/plans/2026-12-18-cafe-linked-routing-and-open-questions.md)。根因：Root 在追加时用自己手里的父单副本算该把子 Thread 送给谁，Root 还没收到父单（或已裁剪）时就漏送，之后不再重算。修复：创建关联子单的 Host 在 Order 上写 `parentHost`（父单创建者 Home），Root 先自己推导，推导不出且该键是已知 Host 时才用提示；它只是路由提示，不授予权限。父 Thread 新增派生字段 `openQuestions`（本 Home 能回答、仍待回答的首轮澄清数，与 answerClarification 用同一证据），CLI 显示「needs your answer」并给出 `cafe thread <id> --children`，Web 归入进行中并提示等你回答。Root 的 `thread/task-statuses` 额外给出 `questionIds`，本 Home 缺的会在后台按已知 ID 补抓（每次至多 8 个、60 s 重试窗）。负对照：关掉回退或计数/补抓或 `linkedParent` 守卫，对应测试都会红。**保留期（Round 150 更正）**：已有待答问题或仍在进行的子单时，Root 保留期清理会保留父单，答案能核验并完成（`tests/linked-routing.test.ts` 端到端覆盖）。剩下的只有：配置了 `retention.days`（默认关闭），且成员对一张早已关闭、超过保留天数、无任何依赖的 Order 新提问，此时问题能送到但答案无法核验；不值得为此放开墓碑。离线保存答案仍未做。

**#335 目录身份跨重启。** [规格](../superpowers/specs/2026-12-18-cafe-reboot-stable-directory-identity-design.md)（取代 12-12 草案）。macOS 重启会改 APFS 的启动期设备号（dev），路径和 inode 不变；以前团队记录比较 dev，所以重启后 team start 撞上自己的终端预留、路径授权变 stale、sync 把所有成员重启。现在身份 = inode + 平台记录的出生时间（0 或等于 ctime 视为未知），dev 仍写给旧版本读但从不比较，所有比较走 `teams/dir-identity.ts`。不再写/读每成员 launch hash（`members: {}`），运行中 worker 的目录由内存里的 `dirIdentity` 核对（启动时冲突、sync 撤销、unsafe 清扫三处）。授权加可选 `birth`，重新 trust 时就地补上。旧代码上 3 个重启用例全红，新代码全绿；同路径重建目录仍判为替换。限制：出生时间未知的平台只比 inode；卷根 inode 2 的假重叠。真机 APFS 重启仍需测试者验一次。

**#344 写 worker 隔离。** 无模型金丝雀探针（临时 HOME，金丝雀全局扩展 + 金丝雀 MCP，只发 `get_state`）：Pi 1.7.0 `--no-extensions --no-mcp -e cafe` 两者都不加载，Cafe 工具和内置 bash/edit/write 仍在；OMP 19.4.1 `--no-extensions` 不加载环境扩展但 MCP 仍启动，`--no-tools` 不能与 `-e` 同用，配置里也没有关 MCP 的开关。决定：所有 headless Pi/OMP worker（含写权限）默认同一组隔离参数，只读再加工具白名单；不加开关（默认即用户要的）。独立评审 approve；补充文档：Pi 的 `--no-extensions` 也去掉扩展注册的模型 provider（含内置 llama.cpp），headless 成员默认模型须来自 `models.json`；只有名为 `pi`/`omp` 的可执行文件被识别，自定义名沿用旧的继承式启动；运行中的 worker 要重启后才换参数。OMP 的 MCP 是已记录的残留。

**#410 整任务停止。** [规格 rev.3](../superpowers/specs/2026-12-18-cafe-task-stop-design.md) · [计划](../superpowers/plans/2026-12-18-cafe-task-stop.md)。本轮只做到规格与计划，未实现。核心：关联 Order 上写不可变的 `task` 归属（取代保留谱系表），停止 = 一行持久 `task_stops` + 同事务抬写者下限，启动/唤醒用每连接内存 grant + 一条只读准入规则（普通 Order 不多一次提交）。两轮独立评审均为 approve with changes，问题已全部写入 §5（重启后须等受管 Agent 重连才可判 Stopped、扩展侧重复拒绝、队外 Agent 判「未确认」、唤醒走空闲注入、单独的 `taskProvenance` 字段、仅认证链接继承）。下一轮按计划 Task 1→5 实现，最后用已安装 Pi + 回环模型真跑。

**验证与集成。** 合并前完整回归 395 文件、2,788 通过、2 跳过（首跑唯一失败是 write-scope 的叠放文档注释，已修）；类型检查与 Web 构建通过。团队/supervisor/名册相关 28 文件 229/229；worker 相关 12 文件 206 通过 2 跳过。写页门：120 单/3 Host/10,000 历史，pagesPerOrder 182.692→182.767（+0.04%，门限 1%）。多 Host 压测对 main 交错 3 轮：两边 33 文件 191/191，均 0 失败。本轮改了 daemon（#344 运行参数、#335 supervisor），合并后需要 `cafe daemon stop/start` 并重启写 worker 才生效。

**等人做的事。** #376 授权的双闭库样本；#335 一次真机 APFS 重启（重启前后 `cafe team start` 不报预留冲突、授权仍 active、sync 不重启成员）；#386 原生 launchd/systemd 作业；#409 等 #410 实现后再做真实仓库目标试跑；#344 若有成员依赖扩展提供的模型或 OMP MCP，需要使用者确认。

**给台账维护者的建议。**

```text
#397｜建议改为「已修复，待复测」。关联子 Thread 现在按父单 Home 路由（Root 推导不出时用子单携带的 parentHost 提示），父 Thread 显示待回答问题数，缺的问题后台按 ID 补抓。复测：Root 尚未收到父单时由成员发起澄清，问题应到达 owner，回答后完成；父 Thread 显示「needs your answer」。已知不做：父单早于 Root 保留期时答案无法核验；离线保存答案另立。
#335｜建议改为「已修复，待真机复测」。目录身份不再比较设备号，改为 inode + 出生时间；不再存每成员启动哈希。复测：真机重启 macOS 后 cafe team start 不报自己的终端预留冲突，外部路径授权仍 active，cafe team sync 不重启任何成员；删掉目录再同名重建仍要求重新 trust。
#344｜建议改为「已修复」。写权限 Pi/OMP worker 也只加载 Cafe 扩展，Pi 同时不连 MCP；OMP 的 MCP 无开关，作为已知残留记录。复测：本机装一个全局扩展后启动写权限成员，扩展不应加载。注意：扩展注册的模型 provider 对 headless 成员不可用。
#410｜保持未决，状态改为「设计已评审，待实现」。新设计用 Order 上的任务归属 + 一行持久停止记录 + 启动/唤醒许可，两轮独立评审通过（附修改）。验收不变：Stop task 后不再启动新工作、正在跑的被中断、状态如实显示 Stopping/Stopped/未确认。
#376｜维持 P0 未决，等授权样本。
#386/#409｜维持状态；#409 依赖 #410 实现。
#401｜维持，随跨 Home 任务控制一起验。
```

### Round 148 — 补抓原子提交与本机停单的运行器前置

**#397。** [独立复审规格](../superpowers/specs/2026-12-18-cafe-clarification-commit-unit-design.md) · [实现与先红后绿记录](../superpowers/plans/2026-12-18-cafe-clarification-commit-unit.md)。已知 ID 补抓走专用持久单元：原始问句、`done` 关闭与最终 Thread 投影一次提交，已有确切问句时只补关闭。TLS 发布者按本机原父单的交付核对，另查来源、原始事件冲突和保留记录。实际 SQLite 对照复现了旧路径在关闭插入失败后遗留创建、延迟外键 COMMIT 失败前已返回。修复后双故障都没有留下新历史、热 Thread 或通知；撤掉故障可用原双 ID 重试，第一个通知回调从独立连接已经读到完整结果。独立代码与 TS 复审所指合法 Notice 问句及非 Error 的通知异常均先红后绿。不改变普通复制协议、schema 或能力公布。

**#397 下一步。** 本轮只实现显式补抓的事务原语，未交付来源提交未送达义务、目的 Home 提交后正回执、默认 requester inbox 或离线保存答案。按接纳规格先完成前两者，再直接用同一目的端接纳事实支撑 owner-first keyset。不要用历史窗口、Root 可见性或复制水位代替回执。如果 #397 与 #410 分开发首个受保护版本，后者必须用其实际前驱重验写者门槛；两项不能靠各自预先声称同一 schema 下限来互相围住。

**#410。** 独立只读复核新增[实装前置 Task 0b](../superpowers/plans/2026-12-17-cafe-local-task-stop-activation.md#task-0b-qualify-the-actual-managed-execution-boundary)。旧 Pi 的 `order/receive` 和 `markDispatched` 不证明启动许可；取消能在 `agent_settled` 前丢掉归属，子单完成等 `triggerTurn` 还能重新唤醒任务。首个实装候选仍是一个持久身份、非联邦 Home、一款受管 Pi：实际入口和回环脚本模型即可，逐段停在 ACK、在途许可、已注入和终局回执，证明确切运行代次不可继承、未消费不可重启及已运行确切终态。Round 147 拦截已安装发行入口的边界保持，仍需针对该入口的明确授权。本轮没有运行已安装 Pi、外部模型或激活真停单。#399 继续只算旧诊断关闭。

**外部条件。** #376 授权双闭库副本、原双 ID 与同期归属仍待；取证工具基础测试已跑，未访问业务库或回拨游标。#335 等隔离 APFS 物理重启正反例；#344 Pi 真实入口与 OMP MCP 分验；#386/#332 等隔离原生作业；#401 随跨 Home 接单验正常委派及 stale mirror；#409 等 #410 和指定可看护仓库；#293 等确切坏样本，不扩通用弹窗。未改外部反馈台账，未部署、未操作现场进程。推送授权附完整交付条件，未使用。

**验证与集成。** 最终完整回归 393 文件、2,774 通过、2 跳过；项目与 Web 类型通过。澄清/提交/Store/删除定向 59/59，P0 只读取证工具、schema 围栏和团队 CLI 定向 35/35；多 Host 对照基线与候选各 33 文件、191/191。3 Host、120 普通单、10,000 历史对照为 21,917→21,917 WAL 帧（182.642 页/单，未测未来的新回执路径）。只将验证通过的原子补抓和交接纳入本地集成；后续以实际 git 引用和部署读回判断现场状态。

**给台账维护者的建议。**

```text
#397｜部分解决。加已知 ID 原子补抓判据：关闭 INSERT 或目的端 COMMIT 失败不能留下新半条、热元数据或通知；原双 ID 重试完整，首个通知已可回读两事件和终态。Notice 与持有合法创建可补。来源义务、目的回执、默认 inbox、离线答案仍开。
#410｜保持未决。先以一款受管实装运行器验确切启动前许可、旧代次拒绝、进程中断续办、任务触发的后续唤醒和确切终局；现有队列恢复和前驱合成围栏不能代签。
#376｜P0 未决，授权样本一到先只读对账一单，不回拨游标。#399 维持关闭，#401 保留跨 Host 授权反例。
#335/#344/#386/#409｜维持状态，等各自隔离现场。#293 继续观察，#332 保持延后；不扩大既有关闭项。
```

### Round 147 — 写者实包取证、确切澄清补抓、定点恢复

**本轮范围。** 接着 Round 146 推进并独立复审，未激活团队真停单或新投递协议。工作在单独开发分支进行；只有已验收的切片可进入本地 `main`。用户的临时推送授权以全部工作完成为条件；只完成切片时不使用该授权。不更改外部反馈台账，不操作现场 daemon、数据库、系统服务作业或个人配置；未跑付费模型。

**#399 写者门槛。** 评审纠正了旧设计：首次受管接单和旧写者下限在同一 COMMIT 生效，不能等到第一次停止；正常完成与停止意图按同一个权威提交的先后裁决。已发许可最多消费一次，回执丢失时查处置，不重新注入；关闭普通 Order 也不能丢掉未结算许可。按[本机激活计划](../superpowers/plans/2026-12-17-cafe-local-task-stop-activation.md) Task 0 从确切前驱归档构建 npm 包，核对三个可执行文件哈希。在两个独立隔离 Home 验出起始水位 12/13 均可启动，真实延迟外键 COMMIT 失败后仍可启动，合成接单记录与水位 14 提交后才拒绝；回读无新增业务事件及遗留 PID 记录。没有实现受管根状态、运行器许可或持久停单，也没有给生产 schema 分配 14。下一步是一个非联邦 Home、一款受管 headless 适配器：在真正执行前绑定确切 assignment 与进程实例，终局/不可消费独立取证，验证旧 worker 和已有旁路写者，再接单一状态。不要把旧单诊断、`order/receive`、`markDispatched` 或进程 idle 当作停止回执。

**#397 确切补抓。** 旧式已知 ID 补抓可能拿着不完整响应先写入问句，之后没有发布关闭。现按确切父子双 ID 检查创建与 `done` 关闭，共用配对规则；Root 使用已有索引，最多取三条拒歧义，不扫描整轮历史；接收端保留原信封扩展字段，拒绝跨单 ID 冲突、缺身份及相反保留证据，按本机原父单和交付记录复核。已持有可信创建时补缺的关闭，复制位置因冲突被清空不等于事件不同。只有关闭的损坏历史留待成对写入与投影重建，同 Thread ID 的无关会话不改动。三 Host 夹具在独立 SQLite 连接上复读原事件，覆盖旧响应半条、错 Order、跨单 ID 碰撞、TLS 无身份、重复关闭、保留扩展字段及上述复审反例。此切片不保证目的端成对回滚或发回执。按[澄清接纳规格](../superpowers/specs/2026-12-17-cafe-clarification-acceptance-design.md)继续：来源提交发布与重试义务，目的端专用原子写入单元提交后才出回执，然后默认 inbox、离线保存答案。直接将两次现有 `recordEvent` 包进 ambient 事务会撞 `ensureLogOpen` 和出站发布不变量；不要用复制水位或 Root 屏幕代替目的证明。

**#335 恢复建议。** `status`/`doctor` 共用提示只建议重试受旧终端预约阻挡的成员，空名单不给全队 `start`，阻塞中的 `sync` 仍用 `sync`。新增两条先红后绿，相关 62/62；两位 reviewer 未发现阻塞。没有改授权的目录身份或自动恢复。物理重启后的同目录正例及同路径替换负例仍需隔离 APFS。继续走一处稳定目录身份规则，别按路径或裸 inode 自动授权。

**阻塞和取舍。** 自动审批拒绝执行已安装 Pi 1.7.0 的三臂九单（本地脚本模型）及外部插件的 `sdd-workspace` helper，均未改工具绕过。前者需针对该实装发行入口授权，OMP MCP 另验；后者不是产品依赖。#376 缺授权双闭库、原双 ID 和同期归属，先用只读脚本对账一单。#386/#332 等授权隔离原生作业；只修根因，不调预览报错优先级。#401 本机保护保持，r169/r170 随团队接单做正反对照：不要一刀切破坏现有跨 Host 委派，也不要把镜像提升为可签发新派工的权威。#409 等本机真停单、目标仓库及可监督窗口。#293 保持观察，不扩任意弹窗。

**验证与集成。** 开发树终审修正后全量 393 文件，2,771 通过、2 跳过；项目及 Web 类型通过。相关澄清 79/79，CLI 原请求人精确答复另验 1/1。最终多 Host stress 与基线各 33 文件、191/191。真实写页对照 120 单、10,000 历史、3 Host：21,917→21,917 帧、182.642→182.642 页/单。远端 `main` 已只读核对未分叉。仅将验过的补抓、恢复提示、实包证据与交接快进到本地 `main`；保留开发分支，不推送。未部署。

**给台账维护者的建议。**

```text
#399｜旧确切诊断可按收窄判据复测关闭，真停单另留验收。已证实实际前驱会拒绝合成受管接受后的高水位；未交付运行前许可、持久停止或重启续办。
#397｜部分解决。已知 ID 补抓拒绝半条或冲突，保留合法旧信封并补缺关闭；目的端原子提交回执、默认 inbox、离线答案仍开。
#335｜部分解决。恢复命令不再启动无关席位；物理重启自动恢复及同路径换目录拒绝仍待原生正反验收。
#401｜部分解决。跨 Host 镜像承接不算新授权；保留 r169/r170 与正常跨 Host 委派成对验收。
#376｜P0 等授权双闭库对账一单，不回拨游标。#386/#344 保留状态，等原生作业和实际发行入口；#332 延后。
#409｜指南保持，真实一轮等真停单。#293 继续观察，#333/#341/#392/#400/#405 不扩大范围。
```

### Round 146 — 团队接单后的任务控制；先交付旧单自助诊断

**已定设计。** [团队接单与停止规格](../superpowers/specs/2026-12-17-cafe-team-task-control-design.md)独立评审后明确单一授权归属：发起 Home 预留唯一接单方，接单团队在自己的 Home 持久接受后继续负责，提问者关机不妨碍后续派活。网络可以换路，等待超时不转移执行权。早到 stop 要在接单方持久挡住迟到接受；正常完成与停单在同一权威提交竞争。用户只做一次「停止任务」，主状态为「正在停止／已停止」；无法核实时保留未确认。已停止要求禁止新增、所有既有许可已结算或不可消费，不能从 Order 关闭、收到通知或 idle 推断。当前没有启用这项功能。

**实际变更。** [第一阶段计划](../superpowers/plans/2026-12-17-cafe-legacy-task-control-evidence.md)。#401：本机保留期清掉确切父单后，热缓存与已记凭据不再足以开新子单；有真实关联的入口核对确切创建，挂起换单在最后一次等待后复查。来源标记不受影响；扣住活跃本机谱系的现有保留期规则不变，远端镜像缺证仍开。#399：确切请求人或本机 operator 才能获得旧轮次诊断；闭合前门的 `stale_order` 保留退出码与零取消副作用，有证据时列双 ID、子单接纳 Host 与 operator 命令。成功取消后可说明仍见到的早期轮次工作。按确切对查历史中间节点，有访问与条数上限；不把镜像或空列表当全网结果。权限没有扩大；CLI JSON 仍只输出一个对象。

**独立复核。** 第一阶段规格和实现均经独立审查。终审补了三个先红后绿的边界：访问上限用完但没有找到活单仍明确 `limited`；合法的下划线 Host 可生成指令；`--json` 成功回执不受文本格式化或新版本可选字段影响。跨 Host 对照验证父单凭据不能取消远端子单，远端本机 operator 可以。旧级联、未知镜像、旧同 ID 重派未扩大保证。#397 的隔离 Store 探针本轮复跑，仍是两页各访问 32 条、32,768 个无关键不扫描、append 水位不变却有陈旧候选。#376、#386 和更新相关五文件定向 126 项通过，仅是本地证据。

**下一步和边界。** 按[本机激活续接计划](../superpowers/plans/2026-12-17-cafe-local-task-stop-activation.md)把本机稀疏归属、实际交给运行器前的许可和持久停单成套实现，再接团队跨 Home 交接与单一 UI 状态。当前 `order/receive` 只证实领取流程的一步，`markDispatched` 在 Pi/OMP 注入后才调用，不能用作执行前围栏。Pi/OMP、Bridge、session-host、serve 的真实停止证据不能互相代替。旧写者下限和运行时能力未验前不要公布功能已启用，更不要把诊断当 #409 的停止条件。#397 保持目的端 COMMIT 回执 → 默认 inbox → 离线保存答案；确切证据夹具不等于已交付协议。#386 继续用隔离原生作业验角色与未写配置，不默认上线 v2；#332 单独验第三臂。

**待外部证据。** #376 缺授权双闭库、原双 ID 和同期归属，先只读对账一单。#335 缺隔离 APFS 跨物理重启正例与同路径替换负例；#344 缺已安装 Pi 发行入口的针对性执行授权与 OMP MCP 独立实装；#386/#332 缺授权原生作业；#409 仍等整轮真停单和指定仓库、模型及预算。不反复运行模拟器代替它们。不操作在用 daemon、在线业务库或交接提及的临时进程。

**验证与集成。** 终审修正后在开发树全量 393 文件、2,766 通过、2 跳过；项目和 Web 类型检查通过。合入前用 GitHub 实际分支读回确认未分叉。已验收的两个源码切片与交接收进本地 `main`；合入树 4 个定向文件 117/117、项目类型和差异检查通过。整个任务控制尚未完成，暂不使用本轮附带完成条件的推送授权。保留开发分支。不把源码合入当安装、上线或现场重启；本轮未运行付费模型。

**给台账维护者的建议。**

```text
#399｜按最新收窄的「确切取消诊断」判据建议复测关闭：文本有受权限限制的子单命令，JSON 给确切双 ID、接纳 Host 和观察是否受限，不重复嵌入 shell 命令；当前轮次取消后如实提示早期工作。另留整轮持久停单验收，不宣称本轮已有单击停任务。
#401｜部分解决。增加一条可关闭的本机保留期回归：父创建被清且缓存仍热时拒绝新关联，迟到换单亦拒且原工作可完成；远端镜像并非新授权仍需真实正反例，暂不关闭。
#397｜部分解决。显示与精确读取保持；目的 Home 接纳回执、默认 inbox、离线答案仍开。
#376｜P0 未决。来源序号只用于比较同一事件；创建与后续转移分别对同期所有权，旧 assignment 单独核对。不回拨水位。
#335/#344/#386｜维持状态，等实际可验环境；#332 延后。#409 的指南交付，实仓验收不提前。
#293 维持观察；#333/#341/#392/#400/#405 维持现有关闭范围，不扩一般弹窗、路由统计、自动续接或停单队列。
```

### Round 145 — 本机维护端点、保留期回归与稀疏控制选型

**方案。** [重推后的规格](../superpowers/specs/2026-12-17-cafe-durable-control-slices-design.md)经过独立评审。保留 Thread、Order 和现有复制日志；控制和送达分别保存提交后可重查的窄事实。优先比较按原轮次索引的活跃直接父节点，保留仍被引用的中间节点，不给每个后代重复存全套反向边。真实 Store 微负载（每阶段 384 条、每组 16 条、共享祖先）：四臂普通写都是 918 帧；关联写/结算分别为基线 1635/682、无祖先查询的紧凑路径 1835/858、逐后代反向边 2237/1295、保留直接节点 2013/985。单独的内存 SQLite 查询对照中，8,191 个直接子项加 8,192 个无关行，取一条深四级证据只需四次父键索引查找，按 run 翻页走覆盖索引。不把这些结果当启动、尾延迟、远端兼容或上线证据。

**#401 / #399。** 仅当实际删掉 outcome 统计才失效路由提示。真实 HTTP 先红后绿覆盖删零 Thread 但删统计的路径。实际隔离 daemon 重开同一 Home 后仍保护活跃孙单的旧中间轮次，取消孙单后正常回收；SQLite 延迟外键迫使真实 prune 在 COMMIT 失败，独立连接查无目标墓碑，Thread、缓存、JSONL 与附件均未提前清理，解除故障后重试通过。保留正文仍是过渡。下一步把直接父、原授权轮次与可重查的所属事实接进接纳提交，区分活跃执行、仍被引用的证据及可继续接纳的授权期限。六类关键边界是接纳、末次异步路由返回、投递、领取、取消、恢复。还没有本机持久停单，不能从这些测试推断已完成；不要为无法证实的旧谱系授权，也不启用不完整的旧写者下限。

**#397。** 正对照现在以来源 Home 的确切创建和关闭事件 ID，在目的 Home 独立读连接查到两条提交；漏收、浏览不写和已知 ID 补抓的负对照保留。真实 Store 现有小探针再次证实两页各访问 32 条、旧写者能在 append 水位不变时删来源记录。后续先实现两事件组成的逻辑交付：来源保留未交付义务，目的提交后才回执，同一接纳处置即使后来撤回或已答仍可在重放窗口内读回。没有上线目的端回执、默认收件箱发现或离线保存答案。

**#400 / #386。** [端点切片](../superpowers/plans/2026-12-17-cafe-update-home-endpoint.md)把公开升级和回退固定到所选 Home 的端口：不同 `CAFE_DAEMON` 明确拒绝，端口零不能用于更新；已选端点贯穿包获取、排水、停机、备份、切换和回退。排水后 PID/Home 不再匹配不请求停机；进程标记或作业有正面存活证据，不从 HTTP 静默推断可切换；就绪拒绝重定向。状态保留本地发行信息，另一 Home 的 Health 不计作本机。夹具的代理插桩仍走仅供内测的接口。没有上线默认 v2，也未确认实际原生作业静默或回退接手。继续验证工件代际、确切前驱、原生作业、回执丢失和回退路径，集合第三臂另验。

**实包记录补证。** Round 144 的两份 0.2.0 包，包内 `dist/cli.js` 与解包文件的 SHA-256 分别为 `8663d6628203fa16577c5823ee3e1a1a93e52cee14d044fd1fcb6cf04a4a19ab`（协作包）、`73649e7441c87791108a501347c52bb415812d59af4b71bff3cf9536b7f677dd`（租约前旧包）。用新临时 Home 回读，协作包 `schema-version` 为 13（退出 0），旧包没有该命令（退出 1）；旧包曾经打开库的 `user_version=0` 不是可读上限。这是旧夹具的工件证据，未以此声称本轮 `update apply` 已过原生实包验收。

**验证。** 终审修复后在同一工作树全量 393 文件、2,756 通过、2 跳过；类型和差异检查通过。端点新增九个定向用例均通过。保留期、澄清、谱系和墓碑定向 55/55，终审的租约时限与 marker 区分另有定向复跑。没有把源码验证当现场部署。已无冲突快进到本地 `main`；合并树类型与差异检查和定向 16/16 通过。多 Host stress 对 `origin/main` 一轮，各 33 文件、191/191；不同时间段的耗时不当性能对照。

**外部门槛与取舍。** #376 仍先等授权双闭库与一单同期证据，不改在线游标；#335 等隔离 APFS 跨物理重启，#386/#332 等隔离的授权原生作业，#344 等实装 Pi 三臂和独立 OMP MCP；#409 等真停单及明确仓库、模型和预算。本轮没有使用付费模型或改变现场服务。早期端点红测在漂移后的回环端口留下三个临时候选，自动审批拒绝清理；后续测试已把两侧端口都纳入清理，勿把旧临时进程当真实服务。#392/#405 保留关闭；#293/#333/#341 不扩机制。没有新反例不能取代实装复验。

**集成与发布。** 本轮已本地快进合入。按本轮授权尝试普通推送一次，自动审批因待推范围含未公开设计和交接内容而拦截；未换工具、拆分或重试。远端未更新。后续先审 `git diff origin/main...main`，再由人决定公开范围；源码推送、安装包验收和现场部署分别记。三个红测临时候选的清理也被自动审批拒绝；如仍存在，先按 PID、启动时间、临时包路径对应进程再处理，不动现场 daemon。

**给台账维护者的建议。**

```text
#401｜部分解决。缓存回归已修；实际隔离重启和 COMMIT 回滚已验。远端与已断历史未知，不把整段保留当稀疏谱系。
#399｜未决。直接父节点方案有真实 Store 微负载对照；持久意图、旧写者围栏、迟到领取及远端回执没上线。
#400｜部分解决。独立验收本机固定端点、端点/PID 变化拒绝、无响应但有正面存活证据时拒绝和回退同规。默认 v2、原生交接与离线正证据仍开。
#397｜部分解决。正常与漏收的正反对照均以两条确切事件取证；目的 Home 提交回执、inbox 与离线答案仍开。
#376｜P0 待授权闭库对账一单。#386/#332/#335/#344 分别等原生或实装证据，不用代理夹具代替。
#392/#405｜维持关闭。#293/#333/#341｜观察；仅反例或实装短复测，不扩弹窗、指标或自动续接。
#409｜本机停单后再跑有人看护的真实目标；风险触发独立复核，有可复用经验才提议，不要求每单审批或必填 lesson。
```

### Round 144 — 保留活跃谱系、排水失败收敛、澄清确切事件

**#399 / #401。** [确切工作准入规格](../superpowers/specs/2026-12-17-cafe-work-admission-design.md)经独立审阅，[保留期计划](../superpowers/plans/2026-12-17-cafe-retention-dependencies.md)先交付防止本机主动割断已知谱系的一片。真实隔离 Daemon 在旧实现中会清掉仍有开放孙单的中间 Thread；之后父单手动删除成功，孙单仍开放。现在自动与手工 prune 共用一次批量保护，复用确切创建读取，从开放单、本机跟踪与待答候选按旧轮次向上查。预览和执行先观察同一提交状态；真正筛选与墓碑同事务。普通旧历史照常删，最后一支完成后释放保护。1,025 个无关开放单、64 个共享祖先的活叶及 64 个无关候选，只核对共享祖先一次。没有普通单额外写入或 schema 改动。保留期间留下的是完整旧 Thread；这不是在接纳时保存稀疏谱系，也不修补旧写者或远端已造成的断链。终审补了不同到期时间的取消证据：若撤回的澄清本批仍保留，确切的父单取消记录也保留，否则下一批会误判为待答；两者都到期时可一起清理。

**#399 下一步。** 先定「一个已保存答案、各次安全执行各有确切身份」；本机停单无需等待自动重试上线。接纳事务存确切原始轮次与直接父证据，用真实负载选择活跃稀疏专表；普通单写入不得增量。用同一准入判定覆盖 create/replace/answer/retry、路由返回、投递、领取、恢复，意图和旧写者下限同批启用。旧终局或丢回执时不授权自动重跑。已知旧同 ID 重试的终局与开放投影可能不一致，清理保守保留，禁止从旧关闭推定后一次执行已停止；由准确尝试模型修，不覆写旧关闭。先以提交意图后强退、旧版拒绝、新版重启不漏派为本机验收；远端已有许可和运行器中断分别验明。当前前门 `done` 后尚不能停止整个本机 run。

**#400 / #386。** [托管写者交接规格](../superpowers/specs/2026-12-17-cafe-writer-handoff-design.md)经独立审阅。[排水失败保护](../superpowers/plans/2026-12-17-cafe-drain-error-containment.md)已阻止当前 `update apply` 在非 2xx、重定向、断连、过大、坏编码、重复字段或错误回执时继续停机和发布；不再合成空 drain。旧路由成功响应仍不构成认证停机，未切换为 v2。Round 141 两份草稿已只读复核，未应用。下一步仍须确证配置端点、原生作业无排队启动、实际工件代际与可接管租约；自动与显式回退不绕过同一写者判定。原生角色、配置副作用和中断接手分别验，#332 的 launchd 第三臂另验，集合保持关闭。

**写者实包对照。** [取证计划](../superpowers/plans/2026-12-17-cafe-packaged-writer-controls.md)。从 Git 快照用各自锁文件离线构建、打包现版和引入租约前的历史前驱，公开接口均只在自有临时 Home 与回环。现版持租约时拒绝竞争；受认证的同次 stop 回执之后，核实确切子进程退出，持租约时端口明确拒绝且 PID 标记不存在，第二个协作实包仍拒绝，释放后同 Home 正常再启动。前租约历史包没有 `schema-version` 命令，独立只读回读其已开库的 `user_version=0`（并非可读上限）；真正在线时 v2 拒绝，新租约仍可取得且旧进程继续健康。证明租约不能替代旧写者判断，不是任意既有 Home、`update apply` 或原生管理器的离线证明。现版安装包冒烟 20 项通过。

**#397。** [目的端接纳规格](../superpowers/specs/2026-12-17-cafe-clarification-acceptance-design.md)独立审阅，[取证计划](../superpowers/plans/2026-12-17-cafe-clarification-exact-evidence.md)用原 Home 的独立 SQLite 只读连接，比对确切创建、关闭事件的双 ID 和事件 ID，证明漏掉的两条均不落盘，按 ID 浏览也不写，已知 ID 补抓后精确落盘。后续正常发布是正对照。现有 KV 范围仍 32/32；同 append 水位不保投影一致。未交付目的端接纳、默认 inbox 或离线保存答案。先以 COMMIT 后回执、丢失重放、晚到父证据为门槛，再测真实 Store 索引成本；Root 视图不是目的 Home 回执。

**验证。** 终审修复后隔离全量 393 文件，2,745 通过、2 跳过；typecheck 与 `git diff --check` 通过。终审前多 Host 33 文件、每侧两轮、4 worker，均 191/191；终版三 Host 1,400 事件写页门禁 21,920 → 21,917 帧（−0.01%，门槛 +1%）。写页负载主要覆盖正常订单，不能代替大批 retention 的延迟验证。源码合入、远端引用、实包装载和现场部署请分开核对。交接提交本身会推进引用；接手先看 `git status --short --branch`、`git log main`，必要时只读核验远端。

**集成与发布。** 本轮成果已无冲突快进到本地 `main`；合并树 typecheck、定向 5 文件 43/43 和差异检查通过。按本轮授权尝试一次普通推送，自动审批因待推交接含外部试用反馈衍生内容而阻止发布到公开远端。未换工具、拆分或重试，待人工审阅 `git diff origin/main...main` 和提交范围；源码发布与现场部署分别判断。

**外部门槛。** #376 等获准双闭库、原双 ID、采样时间和同期归属；#335 等隔离 APFS 物理重启正负对；#344 等指定已安装 Pi 入口的隔离三臂和单独 OMP MCP；#386/#332 等隔离原生窗口；#409 等本机停单闭环、获准仓库、模型和费用上限。未动在用服务、未查在线业务库、未启动付费模型、未写外部台账。

**给台账维护者的建议。**

```text
#399｜未决。首次答复确切取消按上一轮验收；本轮保留期保护不是停止意图。按前门已答复仍可停止原轮次、迟到准入和重启受同一围栏、远端回执分列复测。
#401｜部分解决。本版本 prune 保留证明仍被本机活跃后代/待答依赖的旧轮次；无关与已完成依赖照常清理。已发生的历史断链、旧写者和远端未见仍未知。不把本机保护外推为全局安全。
#400｜部分解决。非法数值及错误 drain 继续停机/发布可按独立判据关闭；v2 默认接线、确定离线、原生切版和回退仍开。
#397｜部分解决。两条确切事件的缺席和按 ID 补写均由独立读连接证明；默认收件箱发现、目的端回执、离线可保存答案仍开。
#392｜本轮收尾只读核对时台账已按收窄判据标已修；保留关闭。不扩大为同 Thread 队列或即时可见保证。
#386 / #332 / #335｜分别保留门槛，不用模拟器结果代替原生角色/接手、集合第三臂或物理重启目录身份证据。
#376｜保持 P0，等授权闭库对账一单，不回拨在线游标。
#341 / #333 / #293｜仅复测缺身份拒绝与显式重开；不扩自动续接、路由统计和通用弹窗。#405 保留已修，确定性拒绝和已落库失败双 ID 分开。
#344 / #409｜保持开放。先验实际运行时；实仓等本机停单和选定仓库、模型与费用上限，经验提议可选。
```

### Round 143 — 确切取消、澄清到达证据与认证维护

**#399 本轮交付。** [运行身份规格](../superpowers/specs/2026-12-16-cafe-run-identity-design.md)独立评审后，[确切取消计划](../superpowers/plans/2026-12-16-cafe-exact-cancel-ownership.md)实现两个可独立验收的修复。活动 Order 的接受 Host 由确切双 ID 的跟踪决定，不再用 Thread 的首发者。镜像提示只查确切当前轮次，旧元数据在确切创建矛盾时不猜；澄清答复提示用接纳 Host 的本机 operator 命令。三 Host TLS 夹具验证首次答复的 `order.cancelled` 和取消终局均落库，原父单人类凭据并未取得额外权限。旧跟踪的延时清理不会移除同 ID 的新跟踪；有历史关闭的旧重派拒绝并标 `cancellation_unverified`，没有伪造持久取消，也不把这条路径当作新尝试已交付。

**#399 接手顺序。** 将一次答复接纳和每次可执行尝试分开。只有旧尝试已被围栏且有正证据未开始，或执行端可可靠对账，才创建新 Order/assignment；超时或丢回执不授权自动重跑。新关联工作在承诺前保留经过验证的精确发起 run（Host 身份与原双 ID）及直接父证据，避免中间正文清理割断活跃后代。合成 SQLite 三臂每 16 条同批：普通写 WAL 帧 baseline、保留关联部分索引、活跃关联表均 1,024；512 条关联写为 128/181/174，随后关单为 128/128/181。这仅是合成对照，不是 Store 预算；活跃索引的关闭成本换来有限历史占用和按活动直属 run 的查询，真实负载下再选。新写者下限与真正执行意图、准入和恢复同批生效；跨 Host 仍要在接纳方对账并留持久回执。前门已关闭的委派停单未完成，不发真实目标单。

**#397 本轮取证。** [送达设计](../superpowers/specs/2026-12-16-cafe-clarification-delivery-design.md)和[隔离计划](../superpowers/plans/2026-12-16-cafe-clarification-delivery-evidence.md)独立审阅。三 Host 中只在 Root 暂缺父相关性时，第一条新澄清在发布 Host 和 Root 保有同一创建及关闭，原 Home 没有事件和 Thread；下一条正常发布到达也不修第一条。按 ID 浏览会返回 Root 的视图但不落盘，显式已知 ID 补取才写入，以此区分浏览、持久到达和发现。不是自然漏收发生率。Store 探针仍 32/32，元数据种子、水位负对照仍成立。先以目的 Home 已提交的接受为送达证据，再选请求人稀疏索引；旧写者、晚到父证据、重启、真正全漏收覆盖和生产 inbox 均未完成。

**#400 两端已互通，升级入口未切换。** [认证维护计划](../superpowers/plans/2026-12-16-cafe-authenticated-maintenance.md)任务 1–2 和任务 3 的直连传输已推进。用用途隔离的双向证明绑定 Home、进程实例、尝试和完整回执，不传可复用 operator key 或磁盘 verifier；v1/v2 共用一次排水归属。真实隔离子进程验证收到匹配回执后确切 PID 退出，丢 stop 回执不推定成功；轮换取消未完成 drain 等待，严格解码拒绝重复字段。Store begin-hook 的独立测试证明外层被 SQLite 回滚时不会继续自动提交业务写。当前 `update apply` 未使用新传输，仍是旧排水路径；未宣布能力、未改变回退或发布。下一步把新传输接入升级发布事务，对已获回执路径和确实离线路径分别给出实包证明。在同一租约下确认进程、服务作业和旧 PID 标记，未知旧写者不推定静默；继续查 Round 141 两份取证草稿。原生 launchd/systemd 与 #386 可共用环境，各自验收。

**#392 可复测收口。** [规格](../superpowers/specs/2026-12-16-cafe-linked-notice-hint-design.md)经独立审查。原请求人对确切本机忙单发纯文本 Notice，只有单播目标已接纳且仍可按完整地址到达时，返回同一 Home、原凭据和原双 ID 的独立 Notice 命令。真实隔离 CLI 已执行，原单保持运行；附件、不同显式目标、广播、错误凭据或失效目标保留原提示。没有同 Thread 队列、自动发单或即时可见保证。

**验证。** 全量隔离门禁 393 文件，2,725 通过、2 跳过；最后补了到期后不采集排水快照的反例，该反例先红后绿，最终维护相关 3 文件 45/45，项目 typecheck 与 `git diff --check` 通过。在独立临时目录以锁定依赖离线构建、`npm pack`、安装并执行 20 项实包冒烟；另用构建出的 CLI 启动独立前台进程，直连验证同实例签名停机回执和真实退出。没有把实包冒烟当成 `update apply` 端到端或原生服务管理器验收。集成与远端状态以现场 `git status --short --branch`、`git log main` 和远端引用复核；发布不等于部署。

**集成和发布。** 本轮提交已无冲突快进到本地 `main`；合并树定向 10 文件 83/83、typecheck 与 diff 检查通过。合入前从 `origin` 读取过 `main`，与本地基线未分叉。按本轮明确授权尝试一次普通推送，自动审批因交接含外部反馈派生内容而阻止向公开远端发布；没有更换工具、拆链、改写或重试。请先审阅待推差异。未部署或重启现场。

**外部门槛。** #376 等授权闭库、原双 ID、采样时间和同期归属证据；先只读对账一个确切轮次。#335 等获准隔离 APFS 物理重启正反对照；#386 和 #400 可共用实包与专用 launchd/systemd 环境，各自出判定；#332 集合能力仍关，单独验第三臂；#344 实装 Pi 资源与恢复、OMP MCP 单独取证。#409 不要求每单先审或必填 lesson；等本机能停单且确定仓库/模型/上限后再执行有人看护的实仓一轮。付费运行本轮获准，但未启动模型。未访问在线业务库或操作在用服务。外部台账保持只读，只提供修改建议。

**给台账维护者的建议。**

```text
#399｜未决。首次澄清答复可按双 ID 在接纳 Host 由本机 operator 持久取消；旧同 ID 重派明确未验证且不误清跟踪。前门关闭后的原请求人停单、新执行身份、准入与重启及远端回执仍缺。
#397｜部分解决。隔离验证有正常复制进展但旧问题整条未到原 Home；已知 ID 补写不等于默认发现。请求人 inbox、晚到父证据和提交后断连回执仍开。
#400｜部分解决。维护 v2 daemon 与直连客户端已对真实隔离进程互通；升级命令默认未切换，旧写者及原生上线/回退仍未验。
#392｜建议按收窄判据复测后关闭。同 Home、同原凭据、单一已接纳本地目标时能执行独立命令且不影响原单；无队列、不承诺即时看到；附件等非该范围只提示查原单。
#401｜本机已知依赖可验收；第 5、7 条移除旧实现引用，远端或丢谱系仍未验证；第 3 条仅对确切手动删除证据要求明确过期。
#405｜保留已修；将不落单判据写为已验证的确定性拒绝，不要承诺所有未知目标都不落单。已落库失败回执须含双 ID。
#376｜P0 未决，等授权闭库样本；不回拨在线游标。
#409｜部分解决；改为按风险触发独立复核、确有经验才选择性提议，实仓未验。
#293/#333/#341｜不扩通用弹窗、路由统计和自动续接。#341 仅实装复测明确拒绝无成员身份且显式重开进原席位。
```

### Round 142 — 团队寻址、删前保护与试跑约定

**#405 团队内派单。** [规格](../superpowers/specs/2026-12-16-cafe-roster-addressing-design.md)经独立审阅后实施。正式名册成员的裸成员名和职责在自己的团队解析。成员离线不派给别队。跨团队和 shell/MCP 直达用完整地址。全局同名不给同 Host 特权，歧义给可执行地址。实例号不会再落入职责解析，同名 alias 也不能抢本机待同步的 canonical 地址。Edge 先保留本机已分配的实例号，再等待 Root 同步。保留人名冲突的报告指引和隐式追问。新单的确定性拒绝在落单前返回，已经落库的失败回执带双 ID。

**#401 本机删前保护。** [共用依赖规格](../superpowers/specs/2026-12-16-cafe-task-control-facts-design.md)和[计划](../superpowers/plans/2026-12-16-cafe-manual-delete-dependencies.md)经独立读审。手动删除在墓碑的同一事务检查现存依赖，拦住运行中的子单及挂在旧轮次下的孙单、待答、已接纳且仍在运行的答复。普通无依赖删除、显式搁置的副本和 retention 保持原行为。使用原索引的同时间 seek，游标只在本次观察内有效；为早期 Thread 行漏掉的入边，通过有上限的活动单和待答候选逆查确切创建。待答候选复用启动时的澄清修复扫描，并随事务提交更新，检查时仍以确切提问和答复事件为准。已知关系超预算或来源不明时保留 Thread。没有新增事件写入、索引、schema 或协议。这个保护覆盖本机持有的证据，无法证明远端漏收或已清理关系不存在。

**#399 / #397 / #400。** [本机停单计划](../superpowers/plans/2026-12-16-cafe-local-exact-stop.md)具体到启动前、迟到路由、持久领取和恢复。独立评审发现已失败后重开的答复仍有旧 `failed` 终局，会吞取消事件。隔离 TLS 探针另证实接受该答复的 Host 目前会被 `cancel` 错认成非 owner。先解决确切答复 owner 和活动尝试的持久证据，再同批接入意图、准入、恢复和更高写者下限。跨 Host 仍需 owner 回执。#397 隔离 Store 已证明删中间发布事件能同时保留陈旧候选、log ID 和 `MAX(rowid)`；32/32 有界读取保持。已独立评审[按请求人从本机证据重建的候选方案](../superpowers/specs/2026-12-16-cafe-requester-inbox-rebuild-design.md)，并写[隔离对照计划](../superpowers/plans/2026-12-16-cafe-requester-inbox-rebuild.md)。比较复用启动扫描的内存投影和持久索引，分别验元数据漏投影、父证据迟到和远端从未收到发布的覆盖，不以上述水位判为完整。#400 尚未接 CLI，按独立审过的认证计划一起接双向证明、同次回执、旧写者处理和原生验收。

**#406–#409 团队用法。** [中英指南](../guides/team-goals_zh.md)补齐可复制 brief、独立复核触发点、仓库自有选测和门禁、测试改动证据、Observer 告警和可选 lesson。小修改独立复验。改契约、范围或验收断言时保留授权和原证据，扩大授权范围用新双 ID。`google/uuid` 记录支持先复核能拦住真实冲突，完整新流程与主动停止、重启分开验收。未发真实目标单。继续等本机停单与获准的仓库、模型和费用，再跑有人看护的实仓单。Orca 负责多目标编排，Cafe 负责确切交接和控制，项目策略授权等效裁定与台账写入。

**验证。** 最终产品树全量 391 文件、2,689 通过、2 跳过，281.40 秒；最终复核相关 11 文件 108/108，项目 typecheck 与 `git diff --check` 通过。标准三 Host 写页对照 1,400 个事件，21,923 → 21,917 页（−0.03%）；多 Host 33 文件两轮分支/基线交替，两边均无失败。#397 探针另证元数据种子可漏掉保留的确切发布事件。合入状态以 `git log main` 和现场远端引用为准，部署与源码分开核对。

**集成与发布。** 已无冲突快进合入本地 `main`，合并树定向 6 文件 94/94、项目 typecheck 和 diff 检查通过。按本轮明确授权尝试一次普通 `git push origin main`，自动审批因待推历史含本地测试反馈衍生的交接细节阻止向公开远端发布。未换工具、拆分、改写或重试推送。推送前 `fetch` 确认远端跟踪引用。本地提交完成后 `ls-remote` 遇 TLS 连接失败，之后的现场远端状态未知。源码、发布、安装和重启分别核对。

**待输入。** #376 仍是 P0，等待获准闭库副本、原双 ID、接收端及时间、对齐的源日志和同期所有者证据。#332/#335/#386/#344 仍各自等原生或实装验证。外部台账配套归档缺失，外移历史未核验；外部台账保持只读。未部署或修改生产能力。

**给台账维护者的建议。**

```text
#405｜源码已修，建议复测。同 Host 双队同名、本队离线、带实例号、跨 Host 歧义、失败双 ID。跨队明确地址，全局同名不以 Host 猜测。
#401｜部分解决。本机保留证据的删前、删后保护均已交付。远端缺口、已被清理的关系仍未验收。
#399｜保持未决。独立核对了精确读、写者围栏和重开答复所有权的反例。持久意图、准入、恢复和远端回执待交付。
#397｜部分解决。实证旧写者可在 append 水位未变时让候选过时。请求人 inbox、重建与远端覆盖仍开。
#400｜部分解决。保持现有 daemon 回执，CLI 认证接入和原生升级尚未交付。
#406/#407/#408｜指南已按风险触发复核、仓库验证规则、行为级测试审查交付。建议用这组判据复核，删除每单审批和逐行审批要求。
#409｜保持部分解决。指南可选经验提议，新的实仓流程仍待验收。
#376｜P0 未决，等授权材料先对账一个确切轮次。
#293/#333/#341/#392｜保留原问题复测口径。只有新的阻塞证据才扩机制；同名派单单列 #405。
```

### Round 141 — 停单写者围栏与升级身份取证

**#399 写者围栏。** [规格](../superpowers/specs/2026-12-16-cafe-stop-writer-gate-design.md)先经独立评审，再按[计划](../superpowers/plans/2026-12-16-cafe-stop-writer-gate-evidence.md)验证。普通 schema 12 和确实写过集合策略的 schema 13 两臂，在同一个真实 daemon 写租约下证明：只写意图标记不能挡旧写者；两项写完后异常回滚，两项都不可见；意图和更高测试下限一起提交，在 daemon 停止前就能由另一连接读回。旧 daemon 和新开的 `migrate:false` Store 都拒绝，旧启动不添加业务事件、PID 清理、租约可再获得。校验和匹配的两个历史实包（可读上限 12 / 13）也在各自隔离前台 Home 拒绝合成下限 14，保持原意图和业务记录。这不是为生产分配 14，不是已发布停单。新版本若提前可读新下限，必须已经执行并恢复该意图；不能只提高可读上限。既有连接、断电、跨 Host 权威另验。

**#400 不接半条在线路径。** 源码联调发现本机端口、Health 与同一 TCP 都不足以认证最初接听方；部分 Node 环境还会把 loopback fetch 交给环境代理。没有采纳会向未认证对端发长期 operator key 的路径。[双向认证规格](../superpowers/specs/2026-12-16-cafe-authenticated-maintenance-design.md)经独立评审，已写[下一阶段计划](../superpowers/plans/2026-12-16-cafe-authenticated-maintenance.md)。使用按用途区分的双向证明，不把磁盘 verifier 变成凭据，签名绑定操作、实例、尝试和回执；轮换、超时、未知或丢回执均不得推定已停。用户选定认证和回执一并上线，不先发布离线限定版本。当前 `update apply` 默认与回退入口未改，不能拿本轮取证认作修复。

**#400 的两份隔离草稿。** 离线原型 4/4，证明同持 SQLite 租约、原子旧 PID 标记、端口明确拒绝与 manager 非活动可以挡新来的竞争者，但挡不住已进入旧版标记清理分支的在途进程。暂不接产品。候选 fault proxy 迭代经独立复核和 2/2 回环测试，只在选择候选版本时拦 snapshot/rollback，前驱的维护交换直连配置端口，回切后旧版也直连；未跑 native。两份局部草稿按 `git stash list` 中 `cafe round 141: offline upgrade fence proof` 和 `cafe round 141: candidate-only native drill routing` 查找；先读其范围，不直接用来发布。下一次原生三臂需要重建可协作的上限 12 前驱与上限 13 候选，历史旧包仍可作明确拒绝对照，集合继续关闭。

**先做什么。** #399 先收敛确切意图、停单后准入与崩溃后续办，再接授权 owner 回执；历史谱系缺失和远端无回执保持未知。#401 复用关系证据做删前保护，不借用停止权限。#400 按完整认证路线推进，不用人工停机当新版本长期默认。#397 在原请求权和覆盖边界明确后接可重建、有界的 inbox，不扫全库、不扩大最近窗口。#333/#341 的原用户故障可按 Round 140 复测口径收口；#293/#392 不增加通用机制。

**用户决定与待输入。** #376 选择先提供一单做只读对账，本轮尚未收到授权的源/接收闭库副本、原双 ID 和同期证据；不去读取业务库或回拨游标。实仓选择等本机停单闭环后再定仓库、模型和费用，不发真实单。#335/#386/#332/#344 各自留待隔离 APFS、原生服务管理器或实装运行时的独立授权和证据。

**验证与集成。** 写者围栏与租约 23/23；含候选代理草稿定向 25/25；隔离离线原型 4/4。项目 typecheck 和 diff 检查通过。没有生产写路径变更，不重跑全量。`main` 与本地 `origin/main` 跟踪引用仍一致；新增证据与文档保留在议题分支，没提交、合并或推送本轮。未部署、重启或修改外部台账。

**给台账维护者的建议。**

```text
#399｜未决。意图和测试 schema 下限原子提交可以阻止两个真实旧包再开库；仍没有停单入口、谱系准入或重启续办/远端回执。
#401｜部分解决。先前本机删后准入围栏保留；本轮未接删前操作。
#400｜部分解决。daemon 回执保留；CLI 默认未改。待双向认证、真实旧写者竞态和实包/native 验收；不要把两份草稿当修复。
#397｜部分解决。尚未交付原请求人 inbox 和远端覆盖。
#376｜P0 未决。已选择先只读对账一单；等待获准闭库副本和同期证据。
```

### Round 140 — 依赖取证、维护回执与待办边界

**#399/#401 依赖证据。** [规格](../superpowers/specs/2026-12-16-cafe-exact-dependency-read-design.md)经独立评审，补齐提交快照与碰撞预算后写[计划](../superpowers/plans/2026-12-16-cafe-exact-dependency-read.md)。真实隔离 Store 不改索引即可分开 seek 同时间 `rowid` 和更早时间；2048 条同时间兄弟、8192 条无关行里，尾页取两条同时间和一条更早记录共访问三行、不排序。覆盖超安全整数 rowid、首/续/尾页、缺游标行、同类型错 Thread 创建碰撞，以及写组未提交时同连接可读但独立快照不可读。独立代码复核指出续页和同类型碰撞对照，应对后 5/5。该游标只在一个观察快照内有效；负对照证明删除最大 rowid 后可被新子单复用，复用旧游标会漏掉新子单。没有生产读者、迁移或写入变更。历史中间节点消失和远端证据缺失仍不能推出无依赖。

**写侧接手顺序。** #399 仍要先完成原请求人耐久停止、准入及重启围栏、写者旧版拒绝和 owner 回执；#401 删前保护复用确切依赖，不借用停单权限。先验证无完整谱系时的明确未知以及正常 standalone 删除不受影响。避免把 `rowid` 变成持久游标、把现有集合 schema 当成停单写者围栏、或把可见本机视图当作全局完成。#397 复跑既有隔离探针仍为 32/32 有界访问，投影不感知写者留下陈旧候选；尚未交付 requester inbox，也未验证漏掉整个远端提问的覆盖。

**#400 超时显示。** `ask`/`wait` 提示共用整数毫秒转秒，不再把有效的短等待写为 `0s` 或错误小数。普通取消、等待澄清、委派报告及被动等待 4 个反例先红后绿，定向含真实 CLI 51/51，独立复核确认只有文案变化，不改变何时取消。

**#400 daemon 端。** [同次回执计划](../superpowers/plans/2026-12-15-cafe-same-attempt-update-receipts.md)第一段落地：未公开能力的本机 operator 交换绑定 PID、Home、实例与尝试；`prepare` 不排水，`stop` 只能消费已完成的 drain 回执。单调截止不因重试延长，到期自动接单，已提交停机和原手动排水分别保留。隔离真实进程复测发出排水的客户端退出后，同 PID 仍能交付已接纳回复并恢复接单；错误 PID 拒绝，正确回执导致该 PID 退出。独立复核指出晚到 drain 需留停机预算，反例先红后绿后固定 2 秒开始窗、3 秒回执/停机余量；定向 73/73（其中维护 12/12），typecheck 通过。CLI 未接，旧 `update apply` 的不安全排水仍在。接手以认证 `/instance` 为第一权威见证，补客户端丢回执不发布、明确旧前驱离线、实包和原生验证；不要从 Health PID 或已发请求推定成功，不公布新能力。

**验证与集成。** 一次全量通过：391 文件、2677 通过、2 跳过，墙钟 215.46 秒。全量起跑时已含维护原始 11 例，之后回执余量的第 12 例先红后绿，最终树对应七个文件定向 73/73、项目 typecheck 与 `git diff --check` 通过。集合 schema 围栏定向 8/8。没有改生产 Store 或复制写路径，未跑写页与多 Host 压测。成果已快进到本地 `main`，合并树定向 86/86、typecheck 通过。源码合并和部署分别核对；本轮只读 Root protocol 7、schema 12、恢复完成、集合未公布。

**外部门槛。** #376 仍唯一 P0：等授权双闭库及同期证据，先对账一单，业务库与游标不动。首个实仓目标、允许模型与费用尚未选；有人看护单可准备，无人值守未验收。#335/#386/#332/#344 继续各自原生验证。不因写入本地或发布源码推断现场部署，不重启生产、不启新集合、不改外部台账。

**给台账维护者的建议。**

```text
#399｜未决。已有有界关系与快照取证，观察不等于持久停单；待原请求权、重启续办、owner 回执。
#401｜部分解决。已由上一轮交付本机确切删后围栏；本轮取证未接删前路径，旧轮次及远端未知要保留。
#397｜部分解决。已知澄清展示与精确回答可用；默认 inbox 的 owner-first、重建与远端覆盖仍待验。
#400｜部分解决。小数超时文案已修，复测普通取消、被动等待、等待澄清和报告。daemon 同次回执已用隔离真实进程验证；在线 CLI 接线、丢 stop 回执不发布、实包及原生仍待验。
#376｜P0 未决。待授权闭库和同期样本，先只读对账一个原双 ID。
#333 / #341｜可按原用户故障评估收口：#333 等具体误派才重开；#341 先实装复测没有幽灵注册且能显式恢复原 slot。线上比率和自动续接不绑关单。
#293 / #392｜不加通用弹窗机制或同会话队列；分别等下一单受阻或常见流程重复受阻的新证据。
```

### Round 139 — 有界团队目标与本机父单移除围栏

**本轮完成。** [团队目标指南](../guides/team-goals_zh.md)和[规格](../superpowers/specs/2026-12-16-cafe-team-goals-and-review-design.md)明确：团队常驻，单个目标有终点。前台用普通 Order、确切结果和独立复核决定下一步；达标、停下或遇到真实阻塞后保持静默，只有新依据和授权才开新轮。不新增调度器、目标表、台账写者或 Orca 依赖。Tester 提供证据，独立复核人只在授权范围内确认等效；承诺变更由有权者决断，台账写权独立。复核本人终答与代答/补报分开，失去回执先回读。规格独立评审后编计划，指南另做盲读。三种处置用源码和隔离回归做只读对照，再在临时台账演练等效关闭、判据仍未满足、残项待授权。临时台账校验通过，陈旧预览被拒绝，未改其他台账。

**#401 局部实现。** [删除后准入规格](../superpowers/specs/2026-12-16-cafe-deleted-parent-admission-design.md)：本 Home 明确移除的确切父轮次不再接受新链接委派、澄清、继承追问或在途替换；替换通过最后一个异步点后、原子提交段之前复核。手动删除先结清前一组，墓碑随 COMMIT 对准入可见，镜像大小统计失败不能掩盖已提交事实。答复入口仅向持有原单凭据且问题发布证据匹配的调用方解释本机移除；无新答复、不重派、不新增删除后提交回放权限。普通答复恢复使用同一确切父轮次的所有权与交付，Pi/OMP 不再把未知父单改写为建议发无链接新单。不是删前依赖保护、跨 Host 撤权或持久停止。

**验证。** 两份规格先独立评审，源码另经代码、TypeScript、鉴权复核。首次五个反例先红后绿；复审新增父单缓存错配、公开错误口径、镜像统计失败和扩展拒绝传播也先红后绿。最终定向 77/77，项目类型检查通过。全量 390 文件、2663 通过、2 跳过，204.22 秒。标准三 Host 写页对照 1400 个事件、21917 个 WAL 页均持平（182.642 页/单）；多 Host 基线交替对照两轮，每臂每轮 191/191，通过。未改生产 schema、协议、集合能力或数据。

**索引取证。** 在隔离真实 Store 中比较现有部分索引与仅追加 `thread_id DESC` 的替换候选。4 KiB WAL 页，预填 8192 行；每形态 1024 次 Thread 行插入、每 16 行一次提交，形态之间截断 WAL。在这组固定形态下，普通不链接写入两臂都是 1089 页；分散链接 2068 → 2209 页，同时间链接 1497 → 1576 页，替换 DDL 另 78 页。这是合成索引成本，不是整个 Order 路径或 p99，不能拿来批准生产迁移。结合上一轮同时间分页访问数，下一步对照相关读者和真实链接写入分布；本轮不装候选索引。

**待审与未做。** #399 下一步仍是原请求人停止、耐久恢复和 owner 侧回执；#401 仍缺删前保护和跨 Host 未知判据。#397 需原请求人的可重建有界投影和远端覆盖，不扩大客户端过滤。#400 仍按同实例同尝试的维护交换做，不拿本轮准入改动证明在线升级。#376 等授权的双闭库和同期身份/日志对账材料，先只读一单；不动业务库和游标。#335、#386、#332、#344 各自保留原生验收。真实模型试跑还需选择获准的低风险仓库、运行时及费用范围；验收不把隔离台账或假运行时当实仓通过。未运行 Connector 身份修复或往返、未启集合、未重启生产。现场部署必须用本机健康入口核对协议、schema、恢复和实际公布的能力，不从 Git 状态推断。

**集成与发布。** 本轮产出已快进到本地 `main`；合并树定向复测 32/32，产品代码与全量通过的版本一致。按本轮授权尝试一次普通推送，自动审批以公开发布范围含运行细节和外部反馈衍生内容拦截。待推历史由维护者审阅；未重试、拆分、改写或换工具。不要把本地集成当成已发布、安装或重启。

**给台账维护者的建议。**

```text
#401｜部分解决。已实现本机确切删除后拒绝与原请求人诊断；删前保护、跨 Host 证明未完成。
#399｜保持未决。删除围栏、分页和写页证据不能代替停单意图、重启续办或 owner 回执。
#397｜保持部分解决。默认待答 inbox 和可证明的本机/远端覆盖未交付。
#400｜保持部分解决。同实例、同尝试停机回执尚未交付。
#392｜不加同会话队列；仍可评估在权限和目标明确时提示独立链接通知。
#376｜唯一 P0；待授权闭库与同期材料后先只读对账一单。
```

### Round 138 — 团队状态、排水准入与精确查询取证

**本轮完成。** Teams 卡片和抽屉不再把留存历史失败标成当前异常；保留在线、进行中、等待、部分视图、名册警告和打开频道。现有 API 历史计数不变，未增加轮询、索引或写入，移除未使用的 Thread 订阅。近期失败须按确切 Order 的关单时间统计；现有事件索引不能按频道和时间有界查这个窗口，未用活动时间或截断页近似。[团队规格](../superpowers/specs/2026-12-15-cafe-team-current-health-design.md)。#403 澄清答复入口复用对象解码；非对象稳定 `bad_request`，保留空请求的字段错误和已有答复鉴权。

**#400 排水围栏。** 已排水时，拒绝为未接纳的新单登记请求人，拒绝初次澄清答复创建及失败答复重派；已接纳的幂等结果仍可回读。三个反例先红后绿，未修改手动排水、停机或升级器路线。旧在线升级器仍可能在丢失、错误排水回执后继续停机。按[同次回执计划](../superpowers/plans/2026-12-15-cafe-same-attempt-update-receipts.md)先做可预协商的 daemon 同实例/同尝试握手，再做 CLI 和旧前驱离线判据；自动过期、真正原生管理器和 #332 各自验收。

**#397 / #399 / #401 只交付取证。** [待答键范围探针](../../scripts/check-clarification-inbox-index.ts)使用真实隔离 Store 与 32,768 条无关键：两页各只访问 32 条，schema 仍由原集合事实从 12 跨到 13；未维护投影的写者删除会留下过时候选。现有归属索引不能直接支撑 owner-first，整体仍缺生产投影的事件内维护、旧写者/重建覆盖、实际写页，以及完全未收到的远端提问的发现或回执；不能把无本机候选显示成已验证无待答。[计划](../superpowers/plans/2026-12-15-cafe-requester-clarification-inbox.md)。[关系夹具](../../tests/delegated-lineage-evidence.test.ts)证明旧子轮次可以用严格 successor seek 找回，保留期可切断中间链。旧索引在同时间大量兄弟下扫描一整组；隔离复合候选把页访问限制在页大小附近，未更改生产索引。下一步先测替换索引写页和精确提交围栏的两种竞态，再证明跨 Host owner 回执可重入；未实现 durable stop 或删前保护。

**Connector 与实仓飞轮。** [Connector 规格](../superpowers/specs/2026-12-15-cafe-connector-lifecycle-design.md)独立评审：旧标记不能证明身份从未登记，需明确来源、可续办登记、耐久撤权和混版写入口互斥；未做重装、启停或平台往返。隔离团队委派、原单报告、独立 observer 与旧取消路径 87/87。尚未选择代表性低风险实仓，未用真实模型做端到端或把夹具算作实装验收。试跑保持同一 Host、单单、确切 revision 和结果双 ID；可靠停止前有看护，不扩大并行。

**验证与集成。** 最终合并门禁全量 390 文件、2,655 通过、2 跳过，墙钟 197.43 s；复审修复后定向 82/82，项目、Web 和探针脚本类型检查通过。Web 构建通过，原体积提示仍在。#403 在字段校验后才拉取远端事实，#400 在拒绝新请求前不淘汰幂等回读，两处复审反馈均先红后绿。生产服务和外部台账未改；Root 只读回查协议 7、schema 12、恢复完成、集合关闭。接手分别核查 Git 引用和实际运行能力，不要从代码合并推断部署。#376 仍唯一 P0：等授权双闭库与同期身份/日志证据，先只读对账一个原双 ID，不读在线业务库、不回拨游标。#335/#386/#332/#344 保持各自原生门槛。

**发布状态。** 本轮产出已快进到本地 `main`；合并树定向 118/118，待答键范围探针复跑一致。按本轮授权尝试一次普通推送，被自动审批拦截：理由是公开发布范围含内部运行细节及外部测试反馈的衍生信息。远端跟踪引用未更新。未重试、拆分、改写历史或换工具；发布前由维护者审阅完整待推历史。没有运行新包或重启生产。

**给台账维护者的建议。**

```text
#403｜源码已修，建议复测后关闭。含澄清答复 null/数组/标量的稳定错误，空请求及正常答复不变。
#398｜台账已关闭，不重复开启。
#397｜部分解决。原请求人 inbox 仍开放；有界候选索引已取证，尚无覆盖和写页验收。
#399 / #401｜保持未决 / 部分解决。历史关系、保留期断边和同时间分页已取证，提交围栏和跨 Host 回执尚未交付。
#400｜部分解决。排水时不建新身份、不接受首答或重派失败答复，已接纳回读不变。同次停机回执、自动恢复接单及原生验收仍开放。
#376｜P0 未决。等授权材料，先对账一单。
#293 / #341 / #333｜继续观察；#392 不加同会话队列；#335 / #386 / #332 / #344 保留原生门槛。
Teams｜建议复测新版 Web 卡片及抽屉；历史仍可查，不需要补一个近似失败数。
Connector｜先锁定历史身份来源与写者互斥，再验无重装修复及启停恢复；不以 Gateway ready 代替真实往返。
```

### Round 137 — 澄清证据、追问和升级工件交接

**本轮完成。** #397 的 CLI/Web 使用同一澄清判定。持久接纳优先于滞后的轮次和快照；已接纳或作废的表单不再提示同一问题。`cafe answer` 按确切子会话点查并沿用原答复鉴权，子项超出首屏仍能答。#401 仅增加精确本机手动删除诊断：旧父轮次确有墓碑才撤下未答澄清，Root 合并也不能把它重新变成待答；已经接纳的答复优先，保留期清理和缺副本不是手动删除证据。

**追问和输入。** #398 允许在线且亲自给出上一轮终答的 observer 接续。新单、广播、只收到未回答与代答路径保留限制。名册移除适用于发起追问的成员；Root 的旧离线接收者不盖过可达的原目标。#403 的对象型管理入口统一校验；保留原空 body、413、鉴权次序和 Order 字段错误契约。TLS 正常续期先验证地址再消费挑战，错误选择纠正后可继续。

**升级工件。** [已评审切片](../superpowers/plans/2026-12-15-cafe-immutable-release-preflight.md)。输入包私有快照绑定校验和与解包，版本/协议探针、复制和最终发布都比对完整目录身份。当前版本目录只增不覆盖。同版相同工件保留目录和首份迁移前备份，同版不同内容在排水前拒绝。工件最终验证与发布、备份、pending 和指针切换均持真实写者租约；候选启动前交还。晚到的工件拒绝不留下 pending 或占用首份备份。适用现有相互配合的更新器，保留版本目录与回退兼容。在线排水与停机绑定、旧前驱离线判据、自动恢复接单、任意可选代际和原生接手仍待交付。

**验证。** 合并门禁全量 389 文件、2,645 通过、2 跳过，墙钟 209.67 s。最后一处升级拒绝顺序变更后，完整更新测试 40/40，项目 typecheck、Web 类型与构建、离线路由 74/74。Web 构建仍有体积提示。源码经独立复核；隔离跨 Host 路径覆盖 Root 回读和旧轮次墓碑。真实构建的包在隔离 Home 通过首次启用、同工件再次应用、目录复用和回环读回的 PID 更替，协议 7、schema 12。这不是原生 manager 或 #332 第三臂的通过。生产 Root 未重启，现查协议 7、schema 12、恢复完成、集合能力关闭。Git 发布状态重新查本地和远端引用；发布不代表现场已部署。

**集成与发布。** 本轮产出已快进到本地 `main`，合并树复测 109/109。按本轮授权尝试一次普通推送，自动审批因待推历史包含内部测试反馈和运行细节而阻止了向公开远端发布。只读回查确认远端未变。未换工具、拆分推送、改写历史或重试；由维护者核对完整待推历史的披露范围。生产状态与 Git 状态仍须分别查证。

**接手优先项。** #376 是唯一 P0。等授权的源、接收端闭库副本和同期身份/日志证据，先用现有工具对账一个原双 ID，不读业务库、不回拨游标。#397 待 [请求人 inbox 计划](../superpowers/plans/2026-12-15-cafe-requester-clarification-inbox.md)，按原请求人及精确父 Order 分页前选入，不逐行补查，不跨越独立的集合 schema 门槛。#399/#401 写侧按[已评审规格](../superpowers/specs/2026-12-15-cafe-delegated-stop-design.md)先证明历史子轮次关系、提交围栏和跨 Host owner 回执；孤儿诊断不等于删前保护。#400 先做同一实例、同一尝试的预协商排水/停机回执，之后才接入未提交停机时的自动过期。#335、#386、#332、#344 继续各自的隔离 APFS、原生 manager 与已安装运行时门槛；没有执行待授权步骤，也没有修改外部 issue 台账。

**给台账维护者的建议。**

```text
#397｜部分解决。复测 Web 已接纳状态、Root 慢副本、旧版待答和首屏外答复；默认 inbox 的原请求人选入仍开放。
#398｜源码已修，建议复测后关闭。已答在线 observer 可接续；真离线、仅收到/中途回复、代答和名册移除为反例。
#403｜源码已修，建议复测后关闭。对象型管理请求统一拒绝非对象；保留空请求、413、旧字段错误；错误续期地址可用原挑战纠正。
#400｜部分解决。数值校验、工件及写者交接已完成；旧版在线排水和停机绑定、自动过期、通用代际未完成。
#401｜部分解决。确切本机手动删除、已接纳优先和 Root 合并已验；删除准入与跨 Host 依赖保护仍开放。
#399｜未决。旧轮次孙任务与远端 owner 回执都不能用当前级联替代。
#376｜P0 未决。等授权样本，只读对账一单；分别验空库重放和已有缺口的有界补齐。
#335 / #386 / #332 / #344｜保留各自原生验收条件。
#293 / #341 / #333｜观察。#392 暂不增加同会话排队机制。
```

### Round 136 — 输入边界、等待与任务读侧

**已交付的源码范围。** `ask`、`wait`、`daemon drain`、`update apply` 和频道列表在 I/O 前验证相关数值，时间单位和零值按语义分别处理。HTTP 解析不再把失败当成空请求；过大请求继续返回 413，语法错误返回稳定的 `bad_request`，管理请求对象先验证后执行。保留真正空 body 的旧契约、频道零值无界和旧 drain 小数兼容。`wait --wait-timeout` 只结束本地等待；首次精确结果回读未完成时，即使前门 Order 已 done 也不冒报成功；保留已有 ask 取消语义。

**查询和展示。** 路由统计分开本轮零目标与真实广播，不混入旧轮目标或未记录决策；fan-out 以有接收者的轮次为分母，计本轮可见目标（包括回退），不把它说成初次路由选中数。历史分页区分合法到头、找不到游标和旧 Root 无法验证；滞后的 Root 不覆盖本机已解析的游标。CLI 列表、普通详情、子项和 follow 消费已有澄清投影；不改底层 Order 状态。默认 requester inbox 的待答选入仍未改。

**独立评审后的两条后续。** [有界维护规格](../superpowers/specs/2026-12-15-cafe-bounded-update-drain-design.md) · [输入计划](../superpowers/plans/2026-12-15-cafe-update-input-boundaries.md)。本轮未改 live updater 停机、回退、stage 发布或排水自动过期。接手先证明两次动作绑定同一进程、旧版本明确兼容、工件不覆盖可选代际、写者租约贯穿发布，再做可自动过期的排水会话；保持原生三臂各自归因。

[按轮次停止规格](../superpowers/specs/2026-12-15-cafe-delegated-stop-design.md) · [澄清读侧计划](../superpowers/plans/2026-12-15-cafe-clarification-read-side.md)。现有级联只沿子 Thread 的当前轮次，可能漏旧轮次孙任务；不能直接变成 durable stop。删除守卫须与子单、替换、答复准入围栏一起验证，暖缓存和离线授权不能当成无依赖。暂不改 #399/#401 写侧、认证协议或业务 schema；已有孤儿还需用精确手工 tombstone 判定，不靠副本缺失。Requester inbox 需按原请求归属做有界筛选，不能逐行补查。

**验证与集成。** 两份规格分别独立评审，源码也走独立复核；数值下溢、首次结果回读超时、已关闭前门仍待答澄清、无目标统计和滞后 Root 游标均有回归。最终定向 78/78，真实 CLI 澄清通过，typecheck 通过，离线路由 74/74。标准 `npm test` 全量 389 文件、2,586 通过、2 跳过，墙钟 218.18 s（最慢 CLI 73.340 s、update 67.893 s、doctor 31.781 s）。首次把 `TMPDIR` 指到仓库内部时有 19 项失败，继承了包的 ESM 与上级 `.cafe`，不能作合并证据；用标准系统临时目录消失。接手用 Git 引用和 Root Health 现查发布和进程状态，不从交接提交推断。

**发布门槛。** 本轮产出已快进到本地 `main`，合并树定向 78/78。按本轮授权尝试了一次普通推送，自动审批拦截；只读回查确认远端引用未变。没有拆分、改写或换途径重试。接手先审完整出站历史的披露范围并由用户决定发布，不把本地合并当作远端部署。现场 Root 未重启，协议 7、schema 12、恢复完成，集合能力关闭。

**未执行的原生/数据步骤。** #376 仍先等授权双闭库素材及同期证据；未读业务库。#332 待孤立 launchd 实包第三臂，下一阶段按已有计划复核 fixture；#344 待实装 Pi 入口明确授权，认证和 OMP 单验；#335 仍缺隔离 APFS 跨物理重启正负对照；#386 托管和接手待隔离 launchd、systemd 来宾。未重启生产 Root，不开集合能力、不改外部台账、不发布 npm 包。

**给台账维护者的建议。**

```text
#396｜源码已修，复测无目标、历史累计目标、未决追问和真正广播。
#397｜部分解决。列表、详情、子项和 follow 可读澄清事实；原请求人的 inbox 补选仍待验。
#400｜部分解决。输入拒绝在副作用前；排水回执、工件发布和自动过期仍开放。
#402｜源码已修，复测合法到头、跨 Thread ID、Root 滞后和旧 Root 空页。
#403｜源码已修。复测 JSON 语法错误与 413、空请求和有效管理操作的区别。
#404｜源码已修。续等支持只停止等待的 --wait-timeout；首次结果读取受阻时不误报完成。
#399 / #401｜继续开放。保留精确轮次授权、旧轮次孙任务及删除后的准入反例；不要把只改提示记为关闭。
#376｜P0 开放。授权取证到齐后先复核一单，再分开验证空库重放和已有缺口补齐。
#335 / #386 / #332 / #344｜保留各自原生门槛。#293 / #341 / #333 继续观察；#392 不加队列；#398 尚未改。
```

### Round 135 — 中断恢复诊断、有效启动角色、原生包预检

**#335 已做。** [独立评审规格](../superpowers/specs/2026-12-15-cafe-interrupted-roster-recovery-status-design.md) · [计划](../superpowers/plans/2026-12-15-cafe-interrupted-roster-recovery-status.md)。主管恢复以已有 durable intent 为准，补齐本机端等待旧组退出与验证、提交失败的投影。`team status` 和 `doctor` 共用诊断；旧等待不会归给新 intent，本机诊断不会归给远端名册。人工停用、安全 hold、终端占用及运行中的成员保持原意。恢复成功后清除观察，提示按实际围栏走 `team sync`。目录身份、授权与 hash 迁移继续等隔离 APFS 跨物理重启的同一对象和同路径替换正负对照。

**#386 已做。** [独立评审规格](../superpowers/specs/2026-12-15-cafe-effective-startup-role-design.md) · [计划](../superpowers/plans/2026-12-15-cafe-effective-startup-role.md)。把有效启动角色从持久配置分开，TLS 和 Health 使用同一有效角色。普通保存保留磁盘的角色，含进程启动后已完成的显式 `config set mode`。角色读取只校验该字段，Root 地址写失败时保持活动地址，发现循环记录并重试。隔离验证覆盖 scratch CA 与签名私钥匹配、临时 Root 不改 child fallback、无覆盖重新启动为 child。托管作业 argv、实际签发过渡、已知实包回退、同版工件代际和原生接手仍按各自门槛，安装格式未改。

**#332 原生前置。** [三臂计划及校验和](../superpowers/plans/2026-12-15-cafe-native-forward-recovery-drill.md#round-135-package-readiness)。前代与候选实包在忽略的 `output/round135-native.CM3HxD` 重建；打包 CLI 实报协议 7、上限 12 / 13。独立回环前台进程均读回启动 schema 12，只有候选夹具公布集合能力。三臂命令在注册随机标签前被自动审批拒绝。下次需明确授权在 GUI 域注册及清理本轮脚本的隔离作业；原生停机竞态、替代 PID、原双 ID 和显式拒绝仍待验。普通 CLI/Web 用户结果另验。生产能力仍关闭。

**#344 / #376 阻塞。** 已确认安装的 Pi 1.7.0 发行入口。真实九单执行需要对已安装 `dist/bundle/cli.js` 的单独明确授权，自动审批拒绝启动；已就绪的[计划](../superpowers/plans/2026-12-15-cafe-pi-applied-resource-drill.md)无需改路径或替代成模拟结果。九单之后分别评审资源应用、撤权和认证，OMP 另验。#376 没有经授权的双闭库副本、原双 ID、peer、采样时间、源日志标识与同期所有者证据；用现有离线工具优先对账一单，业务库和游标未访问。

**验证与集成。** 两份规格分别经独立 subagent 评审后编计划，两项实现再次独立复审。初始五条回归先红后绿；复审指出的五个反例也先红后绿。整合定向 70/70、项目 typecheck 通过。合并门禁全量 389 文件、2,562 通过、2 跳过、0 失败，墙钟 201.84 s（不含锁等待）；最慢为 update 62.991 s、CLI 57.757 s、doctor 31.456 s。现查生产 Root 仍为同一监听进程，协议 7、schema 12、恢复完成，集合能力关闭；没有 restart、npm 发布、压力/page gate 或修改外部台账。接手用实际本地和远端引用判断发布状态，不能从交接提交推断。

**发布状态。** 本轮全部改动快进到了本地 `main`，合并后定向 9/9，离线路由 74/74。按本轮授权尝试普通 push 一次，自动审批认为待推历史含本机夹具路径与运行细节，不准将这些内容发布到公开远端。只读复核远端 `main` 未变化。未换工具、未拆分重试、未改写历史。待审完整出站提交的公开范围；仅删最新交接中的文字不能消除较早历史里的内容。

**给台账维护者的建议。**

```text
#376｜P0 未决。等经授权的双闭库副本和同期证据，优先对账一个原 Thread/Order；分别验事件等价、所有权和指派。
#335｜P1 部分解决。中断 sync 恢复可区分等待和阻塞，本机诊断不混入远端名册。目录身份与授权自动恢复待隔离 APFS 配对验收。
#386｜P1 部分解决。临时启动角色、磁盘 fallback 和显式持久编辑相互独立。托管角色、实包回退和原生中断接手未完成。
#332｜P2 部分解决。前后代实包的协议、上限、回环启动已核；未注册 launchd 或跑第三臂。能力关闭，普通 CLI/Web 慢答仍另验。
#344｜P2 未决。实装 Pi 入口已确认，九单等单独授权。认证与 OMP 继续独立。
#327 / #333｜沿用慢测与墙钟的发布留证，路由等具体误派再诊断。不增人工预算表和线上率。
#293 / #341｜观察。以同一成员下一单交付、同连接身份与双开排他作关闭证据。
#392 / #353 / #395｜维持未决、延后、源码已修。忙 Notice 暂不排同 Thread 队列；保留 Codex 手工路径与正文保真。
```

### Round 134 — 恢复诊断、托管角色与原生验收准备

**已做。** #335 的 `doctor` 对已有结构化 restore failure 的队伍不再同时打印名册匹配的绿项。保留独立的 roster drift、手动停用和安全 hold；`team status` 与 `doctor` 仍复用同一个恢复原因渲染器。隔离 daemon 同路径替换的回归先红后绿。未改目录身份、权限、reservation、launch hash 或 restore 产品决策。

**#332。** [现有原生验收计划](../superpowers/plans/2026-12-15-cafe-native-forward-recovery-drill.md) 已有 [三臂实包夹具](../../scripts/check-managed-collection.ts)。第三臂绑定候选 PID、保留成对 shutdown 守卫，在有界停机窗口验证从 12 到 13 的正常订单提交，随后检查真实应答、替代 PID、原单和集合单、备份及显式回退拒绝。独立评审后补了失联/预算反例、真实慢答的持久 grace 证据，以及干净退出、原生命令成功和单次启动计数的归因要求；只有转发完整成功的替代快照才可计入。回环传输测试与更新/Schema 回归只证明本地构件，未注册 launchd 作业或跑第三臂。下次授权后先跑这一组；`local-collection-v1` 仍关闭，默认 CLI/Web 的体感行为另验，不能把本机显式路径当作全面覆盖。

**#386。** [独立评审后的角色规格](../superpowers/specs/2026-12-15-cafe-managed-service-role-design.md) · [取证计划](../superpowers/plans/2026-12-15-cafe-managed-service-role-evidence.md)。已把角色语义与中断接手拆开。隔离源码负对照：Root 启动覆盖不改变原 child 配置；普通改显示名却把运行角色回写成 Root。其他阻断是同版异代在停机前替换发布路径、旧 CLI 对未加载新定义的处理，以及实际 TLS 签发和过渡写入。先证新 Home 的实际签发能力、同 PID/Home/角色、已知发布对的回退与有效作业定义，再定是否能独立交付；未改产品作业格式或自动接手。launchd 隔离注册与专用 systemd 来宾都待安排。

**验证。** 最终分支的隔离全量为 389 文件、2,553 通过、2 跳过、0 失败；墙钟 195.85 s（不含锁等待），最慢为 update 62.268 s、CLI 55.642 s、doctor 29.472 s。前一次全量遇到评审新增的停机预算红测，同一反例修正后转绿。定向更新/Schema 36 项、归属与配置 111 项、离线路由 74/74；项目与 opt-in 脚本类型检查通过。未跑原生、付费、新发布、复制压力或 page gate。接手重新比较本地与远端引用并只读检查当前 Root，不使用历史 PID。生产协议、业务 schema 和能力默认均未更改。

**集成与推送。** 本轮产出快进合入本地 `main`，合并树复跑 #335 和回环停机夹具 9/9；生产 Root 只读检查监听和 Health 是同一未重启进程，协议 7、schema 12、恢复完成，集合能力关闭。按本轮授权尝试普通 push 一次，自动权限检查因拟发布交接可能包含非公开外部台账衍生材料而拒绝；只读远端核查确认未更新。未换工具、未拆分重试、未重写历史；本条记录也只留在本地，后续需先审阅出站范围。

**其余证据门槛。** #344 需要针对已安装 Pi 发行入口的授权；沿 Round 133 的可信项目、fake-global、prepared profile 三臂验收，不更换入口或用夹具代替真运行。真九单之后再定 sync 原子采纳、撤权和认证读取/刷新/写回；OMP 和生产默认不变。#335 的目录身份继续等隔离 APFS 物理重启的同一对象正对照和同路径替换负对照。#376 等授权双闭库副本、一个原双 ID、接收端和同期证据；不读业务库，不回拨游标，不批量回填。

**给台账维护者的建议。**

```text
#376｜P0 未决。先对账一个原双 ID。事件等价、所有权和指派分开，以空接收端重放及已有缺口幂等补齐分别验收。
#335｜P1 部分解决。恢复失败不再伴随同队绿色检查；目录身份与自动迁移仍等隔离 APFS 跨重启证据。
#386｜P1 部分解决。预览和部分补偿已覆盖；角色规格、取证计划已完成，角色副作用和原生自动接手未实现。
#332｜P2 部分解决。第三臂已实现到脚本，回环传输有正负控制；不计为原生通过，不开能力，不改 legacy grace。
#344｜P2 未决。现有三臂夹具保留，未跑授权的实装 Pi；认证和 OMP 独立，生产默认不动。
#327 / #333｜墙钟和慢测随现有发布证据留档；路由等具体无法解释的误派。不增加预算表或线上比率。
#293 / #341｜继续观察。以后分别用实际下一单交付和同连接、双开排他验收，不按状态或合成凭证关闭。
#392 / #353 / #395｜维持 P3 未决、延后、已修。不扩 Notice 队列，不做实验 Codex 自动挂接，不重做正文保真。
```

### Round 133 — Pi 固定资源验证与尚缺证据

**范围。** 优先推进 #344。产出 [独立评审后的规格](../superpowers/specs/2026-12-15-cafe-pi-applied-resource-drill-design.md)、[计划](../superpowers/plans/2026-12-15-cafe-pi-applied-resource-drill.md) 和 opt-in 验证脚本。目标是 `team sync` 确定资源、初启/retry/restore 复用上一份仍授权的已应用资源。工作区内容保持实时。工具、skill 和模型输入的固定靠运行时实测，`--agent-dir` 同时改变 `auth.json` 与 `models.json` 的读取位置，已有认证与刷新语义仍须另证。本轮未变更 daemon 产品路径、协议、业务 schema、worker 默认或台账。当前 Root 只读 Health 为协议 7、schema 12、恢复完成，`local-collection-v1` 未公布。

**验收。** 全量隔离套件在开发分支和合回 `main` 后均为 388 文件、2,551 通过、2 跳过、0 失败。墙钟分别为 220.22 s、191.76 s；合并后最慢 update 61.828 s、CLI 55.100 s、doctor 29.833 s，仅用于留档。typecheck 通过，离线路由 74/74，安装预览、Linux 补偿、目录恢复诊断另跑 45 项。回环模型夹具通过本地 HTTP 正向及错误 skill 路径、错误调用 ID、错误凭据、写入有字节但回执失败五项检查。仓库自有假 worker 证明隔离 daemon 的 IPC、`team sync`、带 owner capability 的 Order 提交、SIGTERM 后自动 retry 和新 daemon 进程 restore。macOS 沙箱独立证明指定回环端口可达、另一端口被拒。代码审查后收紧了 Home 读例外、实际 worker 端口策略、精确终答身份、每次启动的 npm 归因和进程清理。以上均不构成真实 Pi 生命周期验收，未运行发版、压力或 page gate。

**接手。** #344 的真实三臂被自动权限检查拦截，理由是执行已安装的 Pi 1.7.0 发行入口需要针对该动作的授权。未重试或换入口。授权后运行 [`node scripts/check-pi-applied-resources.ts <已安装 Pi 的规范化 bundle/cli.js 绝对路径>`](../../scripts/check-pi-applied-resources.ts)，用可信项目、fake-global 唯一来源和已准备 profile 各跑初启、retry、restore，保留原双 ID、一份终答和一次 scratch 写入。需证明路径及正文、实际模型、工具、凭据类别、新旧进程和 npm 归因，再决定实际资源保存及生效方式。#332 和 #386 仍等隔离 launchd 注册，#386 的 Linux 臂另需专用 systemd 来宾。#335 等隔离 APFS 真重启及同路径替换对照。#376 等授权的双闭库副本、原双 ID 和同期证据。交接提交会推进引用，接手先现查 `git status --short --branch`、分支差异和 Health。

**推送门槛。** 当轮产出已快进合入本地 `main`。普通 push 尝试一次，自动权限检查认为待推历史中的外部 dogfooding 台账摘要不宜发布；远端引用经只读确认未更新。未重试、未换工具、未重写历史。后续先决定把内部交接与可发布产出分开，或由用户审阅并明确批准待推历史；只从最新文件删文字不能移除前序提交中的内容。

**给台账维护者的建议。**

```text
#376｜P0 未决。先用一对授权闭库样本对账一个原双 ID。origin_seq 比较同一事件的两份记录，所有权和指派另证。拒绝可诊断，已越过游标的有效旧记录需有界补齐。
#335｜P1 部分解决。目录恢复诊断定向复核通过。本轮在自有 APFS 暂存目录观察到同路径替换保持 volume UUID 与 dev，但 inode 与 birthtime 均改变，原目录仍可独立读回。此为同启动负对照，跨物理重启的正对照仍缺。最终按 team start、restore 和无变化 sync 的结果验收。
#386｜P1 部分解决。安装预览和已知未执行候选的补偿已覆盖。角色写入副作用与中断接手分开验收，等隔离 launchd/systemd 的提交、完成、旧代际证据。
#332｜P2 部分解决。把 grace 判据明确应用到新策略，保留旧语义兼容。能力关闭，等 PID 级注入和真实 shutdown 回执的原生第三臂。
#344｜P2 未决。已评审三臂方案并核对本地夹具。真实 Pi 发行入口被权限检查拦截，global-only 和固定资源的真实生命周期都待跑。生产认证、OMP 和默认不变。
#327｜随发布留证。本轮全量已记墙钟和最慢文件，逐文件预算表及夹具压缩无需排入。
#293 / #333 / #341｜保持观察。分别等可信执行标识、现有事件解释不了的具体误派、真实运行时同连接身份和排他证据。
#392｜保留 P3。拒绝已给原双 ID。若补提示，先验证关联权限和目标。没有频繁阻塞证据时不扩队列。
#353 / #395｜沿用台账的延后 / 已修。手工 Codex 团队示例已有完整参数，正文保真由现有回归覆盖。
```

### Round 132 — 原生试验门槛与 Pi 可信项目实测

**范围。** 只改文档、设计证据和验收计划；没有改 daemon、协议、业务 schema、生产 worker 默认或外部台账。源码测试、离线实包构建和隔离真实运行按各自范围验收。Root 只读回同一监听进程，协议 7、schema 12、恢复完成，`local-collection-v1` 未公布；不重启既有作业，不发布包或 tag。

**验证。** `docs/teams` 批次后全量 388 文件，2,551 通过、2 跳过、0 失败（223.23 s；最慢 update 77.185 s、CLI 74.740 s、doctor 38.910 s）。`docs/native` 和 `docs(pi)` 后的合并套件复跑 388 文件，2,551 通过、2 跳过、0 失败（201.64 s；最慢 update 62.416 s、CLI 57.688 s、doctor 30.876 s）。最后一笔仅追加交接台账建议，没有改产品源码、配置、测试或外部台账。typecheck、Web check/build 通过。离线 `test:release --skip-build` 20 项均 ok，含 Pi/OMP 只读探针，scratch 已清理。`routing:eval` 规则 74/74；另定向 collection/identity/team/service 351 项通过。未运行真实 launchd/systemd 注入、npm/tag 发布、付费模型或压力/page gate。

**#386 / #332。** 独立评审后的 [安装中断证据计划](../superpowers/specs/2026-12-14-cafe-interrupted-install-design.md#round-132--evidence-plan-after-independent-review) · [计划](../superpowers/plans/2026-12-15-native-receipt-evidence-spike.md) 分开已杀唯一提交者、外层锁持有者退出但提交者尚活、请求已收未完成、终态回复未持久化；确认并退休 pending 记录后仍需拒绝延迟旧代际。不能把原生作业输出当 Cafe 写者效果。GUI 域可读，但随机标签夹具的原生注册被权限检查拒绝，未重试；无在运行的专用 systemd 来宾。未实现接手或提交独立 manager 模拟器。[#332 原生第三臂](../superpowers/specs/2026-12-14-cafe-managed-collection-drill-design.md#additional-native-arm-schema-advances-during-the-guarded-shutdown) · [实施计划](../superpowers/plans/2026-12-15-cafe-native-forward-recovery-drill.md)：已构建并核验可信回环前后包的版本、协议与上限；候选正常启动仍是 schema 12。下次先补被审查认可的 PID 级 snapshot 注入与 guarded shutdown 透传，在候选停机请求内提交合成 Order 跨至 13；核对原 PID 退出、替代进程接手、原双 ID 和显式回退仍拒绝。本轮未改原生脚本、没有跑实包作业。

**#344。** [运行证据](../superpowers/specs/2026-12-12-cafe-headless-worker-extensions-design.md#round-132--offline-trusted-project-and-package-controls)：Pi 1.7.0 七个离线隔离启动对照通过。忽略／批准项目改变模型选择；本地包的 skill 保留而扩展命令被抑制；全局本地／缺包各触发一次 `npm root -g`，没有 install、update 或 registry lookup。直接用已安装发行入口和沙箱内可信项目开关，未注册用户信任、复制个人 profile 或读业务库。选定的项目包臂又跑真实 daemon、team sync、supervisor 与 guard：初启、杀掉自身 guard 后的自动 retry、daemon stop/start 后的 restore 分别完成真实 scratch Order（原双 ID、一份终答、一次写入），且旧两单恢复后仍可精确读回。固定启动参数、同包版本与同路径下，两次项目内容改动均进入新的 provider 请求；npm 哨兵零调用。故本轮证明的是原生参数不能固定已应用资源，而非可上线的 pinning 方案。首三次运行分别暴露 harness 语法、名册 `bin` 不允许绝对路径、成员 status 是 `idle` 而非 `online`；修正为 scratch `pi` wrapper 与 `idle` 后通过。另跑一个仅 fake-global 包的臂，但它的初始 `HOME` 未隔离且保留项目包副本，故零 npm 调用不能作为全局回退证据，已标 `inconclusive`。OMP、生产默认和凭据隔离未改。

**其余台账。** #376 没有授权双闭库副本、原双 ID、peer、采样时间、源日志标识或同期所有者证据；未读取业务库、远端 peer、备份或游标。#335 等隔离 APFS 跨物理重启和同路径替换成对证据；未改目录身份、grant 或 reservation 产品逻辑。#341 仍为明确拒绝与重开指引，自动续接门未过。#293 等可信执行标识。#333 没有新的具体误派；#392、#327、#353 按本轮取舍：只修了可执行示例，Notice 与测试预算不扩机制。

**给台账维护者的建议（账本仅只读复核）。**

```text
#376｜P0 未决。仍未取得两份授权闭库副本与同期证据，未访问业务库或游标。证据到齐先按一个原双 ID 对账；事件同一性、所有权和指派证据分开判定，不回拨或放宽校验。
#386｜部分解决。Round 132 收窄安装中断证据矩阵；本机 GUI 只读可访问，但随机标签注册被权限门槛拒绝，未执行原生 takeover。继续要求逐命令提交/完成凭据、写者租约交接和同版异代负对照，不用模拟结果关单。
#332｜部分解决。离线可信包已复核 schema 上限与既有源码路径；本轮未运行带 shutdown-race 的原生第三臂。`local-collection-v1` 继续关闭，等隔离实包证明候选停机竞态、PID 更替、原双 ID 与显式拒绝。
#344｜未决。Pi 1.7.0 七项离线对照通过；真实项目包在 retry/restore 后重读改动的设置与同版本包 skill，npm 哨兵零调用。故现有参数未固定已应用资源。另臂 global fallback 未隔离 HOME，记 inconclusive；默认不改，等 resolver 边界和 OMP 独立证据。
#335｜部分解决。恢复诊断与 grant/TUI 冲突处理保持现状；等隔离 APFS 跨物理重启和同路径替换成对证据。自动恢复和 sync 空 restarted 仍是目标，人工 trust/release 只作逃生口。
#341 / #293 / #333｜继续观察。自动续接仍等同连接身份、双开排他和不消费凭证证据；弹窗等可信执行标识；具体误派再用现有事件诊断。本轮无相关产品改动。
#353｜已满足文档判据。Round 132 将团队 Codex 示例补全为 `cafe barista run --tui --agent codex --dir <memberDir> --member <name> --team-dir <rosterDir>`；可自动关闭，自动挂接条件不变。
#392｜保持 P3。忙单拒绝已有精确双 ID，不新增同 Thread 队列；是否直接提示 linked Notice 文案另行验收，本轮无改动。
#327 / #395｜不扩机制。本轮全量留墙钟与最慢文件；#395 维持源码已修，npm 发布独立。
```

### Round 131 — 托管回退拒绝后的有条件恢复

**切片与边界。** [独立评审规格](../superpowers/specs/2026-12-14-cafe-forward-recovery-after-fenced-rollback-design.md) · [计划](../superpowers/plans/2026-12-14-cafe-forward-recovery-after-fenced-rollback.md)。#332 的自动／显式回退共用停机前及写者租约下的 schema 检查。新增恢复仅覆盖同次、不同版本、已见证原 PID 和候选 PID 的 launchd 自动回退；只有停机关联到候选的 PID 与 Home、第二次检查确认旧版不兼容、候选本身可开当前 schema 时才有资格。既有声明的作业必须明确已加载、停机且未禁用，回环端口须正向拒绝连接，才至多请求一次原生启动；已在线的正确替代进程只确认，不再次启动。Manager 与 Health 在完整 snapshot 前后核对 PID，同时保留备份、`current`、`lastGood`、原健康失败和原始回退拒绝。没有进程自证代际的旧作业、同版 apply、显式回退、systemd 和 standalone 不新增恢复动作，不把版本路径或 wrapper 哈希当代际凭据。可选的本机 shutdown PID/Home 头与回执不改变无头调用；协议、业务 schema、legacy grace 以及能力广告不变。

**复审与证据。** 规格评审后收窄原生范围；实现独立复审发现 5 个反例，均先红后绿：错 PID 回执、HTTP 404 仍占真实端口、最后一读报告已禁用、预算过期、snapshot 只有 200 头却截断。最终相关专项 16/16；真实隔离 daemon 的正／负 PID、Home 停机回执 1/1；最终 typecheck 通过。模拟 manager 用真子进程和 SQLite 租约，不等于原生实包通过。现有实包脚本验证早期拒绝，不验证该次停机竞态；批准后用隔离作业和可信包，代理无损转发 guarded shutdown 头；只向原候选 PID 注入 snapshot 失败，在转发它的 shutdown 前用真实合成 Order 跨到 schema 13，核对 PID 更替、`current`、快照及原双 ID，再验显式仍拒绝。`local-collection-v1` 保持关闭，不碰既有作业。

**测试环境注意。** 第一次全量误把 `TMPDIR` 指进本 checkout 的 `node_modules/.cache`：Node 不对其下的临时 TypeScript 安装做类型擦除，而且若干无 `.cafe` 夹具会向上读到项目 `.cafe`。全量 12 项失败（6 文件、296.64 s）；换回标准系统临时目录，不改测试和超时，原 6 文件 83/83。后续用项目标准测试入口及系统临时目录，不把全量夹具放在源码 checkout 下。标准环境最终全量：388 文件，2,551 通过、2 跳过、0 失败，294.23 s（不含锁等待）；最慢 5 文件为 update 64.15 s、CLI 56.18 s、doctor 30.74 s、connector 16.80 s、team-worker-permissions 15.90 s。未改复制或 Store，不跑 stress/page gate；未跑 npm/tag 发布门禁。

**交接与集成。** 按授权快进到本地 `main`；合入后 17 项定向通过（32.16 s）。普通推送被 Auto mode 拦下，未更新远端；理由是交接含外部台账衍生摘要。保留本地提交，不拆分、不换工具重试，接手先核对完整出站范围和授权，并重新读取本地、远端跟踪引用及工作树，不把本文提交硬编码成 HEAD。既有本机 Root 只读回 protocol 7/schema 12、能力未公布且原 PID 未变；未执行旧作业重启、可信项目注册或原生实包注入。目录清理只做本地只读盘点，未删除或移走资料。

**其余进展。** #386 只读对照本机原生帮助：`bootout --wait` 可能无限阻塞，`bootstrap`／`enable` 无对应完成选项，`kickstart -p` 可返回既有 PID；不能当逐命令完成或代际凭据。下一步仍要隔离 launchd/systemd 正向证明请求已接收与完成、租约交接和可执行代际。#344 静态审计实装 Pi 1.7.0：资源发现开关发生在配置包解析之后，显式 skill 固定路径而非内容，offline 仍有本地查找。下一次仅做获批的合成可信项目与 resolver 对照；不读取个人配置、改变 worker 默认或并入 OMP。#335 等隔离 APFS 成对物理重启与替换证据。#376 未得到授权且验证过的双闭库副本及同期证据；未访问业务库、远端 peer、备份或游标。

**给台账维护者的建议（账本仅只读复核）。**

```text
#376｜P0 未决。证据到齐做原双 ID 只读对账；事件同一性、历史所有者和分派证据分别判断，不回拨游标。
#386｜部分解决。登记本机原生命令帮助，非实测凭据；等隔离完成／接手及代际绑定证据。
#332｜部分解决。登记同次不同版本 launchd 自动回退的源码/夹具；真实原生停机竞态和候选重新上线未验，能力继续关闭。
#344｜未决。登记 Pi 1.7.0 resolver 的静态顺序；等获批可信项目、资源复用与包解析的运行验证，OMP 独立。
#335｜部分解决。等隔离 APFS 跨物理重启及同路径替换成对验证，不让旧授权跟随新对象。
#341 / #293 / #333 / #353｜继续观察。续接看同连接和双开排他；弹窗等可信执行标识；路由按具体双 ID；Codex 手工挂接示例加 --agent codex。
#392｜P3 保持未决，必要时只补授权的关联 Notice 提示，不声称忙成员能即时看到，不加队列。
#327｜随下次发布附墙钟与最慢文件，不新增预算体系；#395 维持源码层已修，npm 发布独立。
```

### Round 130 — 安装代际负对照、Pi 真单与剩余门槛

**范围。** 本轮只增加设计证据与交接，没有改产品路径、协议、schema、worker 默认或外部台账。无付费模型或发布。不把旧的「领先远端 6 笔」当现场：接手时本地远端引用日志已显示那批提交随一次推送更新。下一轮重新比较 `main`、远端引用和工作树；既有 Root 的运行态仍应独立核对，不能用已健康的旧进程推断新源码已运行。

**#386 保持部分解决。** [Round 130 安装代际负对照](../superpowers/specs/2026-12-14-cafe-interrupted-install-design.md#release-identity-negative-control-round-130)用真实 `switchCurrent` 和隔离合成 release 证明，相同版本、`current` 指向、解析入口和 launcher 哈希可执行不同 payload。现行同版本 apply 会替换版本目录，不能仅以版本路径或 wrapper 哈希授予写者资格。独立评审接受为证据，不是 native barrier 或实现规格。临时 launchd GUI 域注册未获权限，未执行；本轮无可用的专用 systemd 来宾验证。下次先安排隔离原生环境，补逐命令完成凭据与写者租约交接，再确定支持的不可变代际和旧版回退边界。不绕过注册审批，不碰现有 job。

**#344 保持未决。** [Round 130 Pi 证据](../superpowers/specs/2026-12-12-cafe-headless-worker-extensions-design.md#round-130--pi-restart-resource-controls)：实装 Pi 1.7.0 走真实 supervisor 和 guard。两组共六次 spawn/retry/restore 证明仅加 `--no-extensions` 能抑制 profile 扩展，但同 argv、同入口仍会重读已改的 profile model/skill。单独固定合成 profile 并显式加载 skill，再以回环 Cafe daemon 启动真实写权限成员：初启、自动 retry、daemon stop/start 后的团队 restore 三阶段，各有原双 ID 的一份终答和真实 scratch 写入；假 provider 六次、包管理哨兵零调用。普通未授权项目设置未发生预期覆盖，可信项目对照未获权限，未运行。下一步补可信项目与 resolver 边界、资源变更时的准入；优先使用 Pi 原生控制，不复制个人 profile、凭证或信任库。证据经独立复核，尚不写实施计划、不翻默认；OMP 未做同样验证。

**验证。** 定向 `service-install-linux`、`update`、`team-worker-permissions`、`runtime-probe` 四文件 50 通过／2 跳过，墙钟 37.20 s（不含锁等待）；慢测与失败预算由既有 reporter 输出，不加另一套计时。除此之外是上述隔离证据，本轮无产品差异，不重跑全量、stress、page gate 或发布。没重启现有 Root，没接触业务库、备份或远端 peer。

**集成与推送。** 产出已快进合入本地 `main`。本轮授权下的普通推送被自动权限检查拒绝，理由是出站交接可能含外部台账的非公开细节；没有更新远端。下一轮先审查完整出站范围与发布许可，不拆分或换工具重试被拦操作。

**台账建议（外部只读）。** #395 以源码复测结项，npm 发布仍独立。#376 唯一 P0，等授权双闭库备份、原双 ID、接收端 peer、采样时间、对齐的源日志标识和同期所有者证据；不放宽身份或回拨游标。#335 保持部分解决，等隔离 APFS 跨物理重启及同路径替换负对照。#332 保持部分解决，`local-collection-v1` 不公布，等候选自动恢复在线的原生实包验证，不改 legacy grace。#341、#293、#333、#353 继续观察，#392 不新建队列，#327 随已有发布日志收尾。

### Round 129 — CLI 正文取证、安装/续接评审与隔离验证

**接手与边界。** 外部 `cafe_dogfooding/issue-20261119.md` 只读，现场 12 条开放（7 未决、3 部分解决、2 观察），0 结构错误、251 条 W278（外置归档缺失）。#376 唯一 P0。协议 7，普通启动 schema 12，`local-collection-v1` 保持关闭。没有访问 #376 业务库、对端 peer、备份或接收游标。下次按现场读取 Health、监听 PID 和分支引用，勿沿用旧 PID。

**#395 已实现。** [`cafe ask`](../../packages/cli/src/groups/orders.ts) 接受 `--body-file PATH` 与 `--body-file -`，原位置参数继续有效，两种输入互斥。非阻塞打开命名文件后验证描述符，无写端的 FIFO 不读；文件与 stdin 有字节上限，严格 UTF-8 保留 BOM、CRLF 和行尾，拒绝坏编码、空文件、缺文件且不启动 daemon、上传或发单。发单仍走同一 API；编码及完整请求继续受 1 MiB JSON 上限。`ask --json` 在拿到双 ID 后输出正文 `bodyBytes`/`bodySha256`，覆盖异步、等待、停止等待及已建单后失败；没有确认创建的失败和普通 `wait` 不生成回执。CLI 回执不声明每位成员看见的是同一正文。独立规格审查后先红后绿；独立代码审查另外复现并修正 registry 请求挡住 Ctrl-C/等待计时、大错误输出在慢管道截断、超限 argv 先做附件工作及来源校验优先级。集成复核又为详情、精确快照和澄清轮询接通停止信号，实际 CLI 子进程超时能退出且不取消；在接触 daemon 前按已知完整封套计算上限，需附件/解析元数据的请求在 POST 前复核。没有新增 wire/schema 能力或 MCP 参数。见[设计](../superpowers/specs/2026-12-14-cafe-ask-body-file-design.md)和[计划](../superpowers/plans/2026-12-14-cafe-ask-body-file.md)。

**#386 保持部分解决，未改安装/恢复产品路径。** [方向稿和独立评审门槛](../superpowers/specs/2026-12-14-cafe-interrupted-install-design.md)。本轮明确三项实施阻塞：旧 manager 请求可能比安装器活得久，短暂 idle/absent 不是完成栅栏；待接管的锁交接必须区分预停机意图、写者准入和确认；`current` 可变，回退必须证明实际二进制支持角色/准入，不能仅信 argv、PID 或 Health。原像替换要在 rename 前登记目标 inode，托管角色还须考虑 TLS、`root/connect` 和旧版重定向。独立 macOS 26.6.2 隔离实测：普通 `bootout` 返回 0 时旧 fixture 仍活着并处于 `SIGTERMed`；同一作业 `bootout --wait` 正常完成可提供该版本的移除确认；杀掉等候的命令不取消 native removal。复测已进入 `SIGTERMed` 的原作业，第二个 `bootout --wait` 等原 PID 退出后成功，独立读回确认作业消失；不能推广到管理器尚未收到的命令。新稿明确不把这些证据用于中断后的 bootstrap/enable 或系统级回退。下一步验证逐命令的可重接 barrier 与早晚候选的实际版本，证明后再写实施计划。不得在真实 job 上试错。

**#341 保持观察，未开启自动续接。** [独立评审后的规格边界](../superpowers/specs/2026-12-14-cafe-exact-tui-resume-design.md)：先只为可信的首次显式签发建严格范围，旧无范围证明留显式路径；同一 daemon 的新旧注册入口共用 slot/身份保护，首次发送凭证前从可信本机来源核对同连接 Host/Home；拒绝不变更凭证、队列或成员。评审指出旧明文握手、Host enrollment/暂时证书、旧端回退、启用前通知与队列、同进程重连与新 TUI 生命周期仍需隔离验证。先做稳定身份来源与实装 socket 夹具，不发布无消费方的协议字段或貌似安全的客户端回退。

**#344 已做实装对照，不翻默认。** [原始度量口径和结果](../superpowers/specs/2026-12-12-cafe-headless-worker-extensions-design.md#round-129--paired-measurement-and-capability-checks)。Pi 1.7.0、OMP 19.4.1 每种运行时八对，32/32。Pi 显式扩展 arm 启动 538→409 ms、RSS 180.5→150.9 MiB、物理占用 141.1→108.0 MiB；每对改善，必要的 scratch 写工具、Cafe 工具和 profile skill 保留。OMP 支持排除扩展，但配置的 direct-stdio MCP 两臂仍运行，未证 fake provider 能调用 Cafe 工具，配对性能差穿零。先在生产形态的隔离 Pi 证明工具与资源固定重用、retry/restore，OMP 继续等 MCP 和模型侧确认。未跑付费模型。

**#332 补发布证据，能力保持关闭。** 复跑源码双版本隔离对照：候选 owner schema 13、旧被动接收端 schema 12，原双 ID 两边均读回两份终答；原所有者凭证在恢复后的旧端可读，后续轮次不出现在旧备份。新增 updater 两个回归，在模拟候选关停时于写者租约下把真实 fixture SQLite schema 从 12 切到 13；显式和自动回退均拒绝换 `current`，保留候选指针且清理/不写 pending。测试证明第二次读回保护数据，不证明这个竞态下候选自动重新在线；其余发布范围和原生验收门槛仍保留。未改 legacy grace。

**验证与集成。** 初版完整 `gate:release` 六项均过：全量 388 文件、2,533 通过 / 2 跳过；多 Host 对照每侧 33 文件 / 188 测试，三轮均无失败（候选总 99.3 s、基线 102.4 s，不将一次对照当作提速）；写页门槛 182.642 pages/Order 两侧一致；authority drill 11/11。最终复核只动 CLI 边界后，定向 42/42、typecheck、最终全量 388 文件 / 2,534 通过 / 2 跳过（296.17 s）、Web check/build、严格离线路由 148/148、离线实包（含 Pi/OMP 只读探针）、Claude 插件本地 6/6 均过。现有 Web 大 chunk 与 Claude 插件 `setTimeout`/图标提示保留，Discord 外部运行时离线跳过。验证不等于 npm/tag 发布。不把交接文档自身的提交写成固定 HEAD；接手时用本地和远端引用核验用户授权的快进与普通推送状态。

**运行端。** 合入后的 `main` 相关回归 62/62。按既有约定尝试重启本机源码 Root daemon，自动权限检查要求对现有作业的显式确认，未绕过也未重启。只读 Health 和监听者确认原进程仍健康（协议 7/schema 12，恢复完成，能力仍未公布）。这不是对新源码运行态的验收；授权后确认无开放 Order/忙成员，再重启并核对新 PID 和 Web 资源。隔离实包在发布门槛中已独立通过。

**远端阻塞。** 本轮代码已快进合入本地 `main`，普通推送命令被自动权限检查拦下，理由是待推送交接可能包含来自外部台账的非公开细节；远端没有被更新。保留本地提交，下一轮先审查准确的出站范围并取得用户确认，不重试被拦动作，不换分支、工具或拆步骤把同一内容发出去。

**下一步取舍。** #376 只等两份授权且验证过的闭库备份、精确双 ID、接收端 peer、采样时间和同期所有者证据。#335 等隔离 APFS 跨物理重启与同路径替换负对照，不在使用中主机重启。#333/#331 按现有事件做单单诊断，缺可靠覆盖不造率，真实模型另授权。#392 如果实际频繁阻塞，先只提示现有授权 linked Notice 命令，队列顺序不变；同 Thread 投递方案仍等复制与升级评审。#293 等可信运行时执行标识；#353 手工桥继续；#327 随发布留日志，暂不做逐文件门槛、测试夹具批量重写等低收益工作。

### 下一步候选（Round 129 接手时的留档）

**接手现场（2026-12-14）。** 本地 `main` 与 `origin/main` 同步，工作树干净；Round 128 已合入。外部台账重新读取：**12 条开放**（7 未决、3 部分解决、2 观察），0 结构错误、251 条 W278，无 W201。相对 Round 128 接手时：#394/#347/#350/#381 已关，#331 并入；新开 **#395**（`cafe ask` 没有 `--body-file`/stdin，正文只能走 argv，含反引号或多段 Markdown 会被 shell 预处理；P2，输入侧加法，不改协议）。#293/#341 转为观察；#376 仍唯一 P0。协议 7、普通启动 schema 12；`local-collection-v1` 仍关闭。接手前按现场核对 daemon 健康、PID 和当前引用，不照抄旧值。

**建议顺序（未决部分等用户拍板，勿擅自推进需要决定的项）：**

1. **#386 安装中断的持久阶段证据与自动接手。** 已有真实 SIGKILL 证明 enable 后被杀会留下候选配置和 enabled 单元，现有补偿不会自动接手。下一步是设计同锁下的持久安装阶段与原像栅栏，使下次安装凭作业、文件、写者租约和未确认阶段判断恢复或继续，避免人工拼状态与覆盖用户改动。需独立 systemd/launchd 场景的规格和故障矩阵。
2. **#341 自动续接产品化。** 目前 `omp --resume` 无成员环境会明确拒绝并要求重开。需先做同连接精确拒绝、拒绝时保留原凭证与成员、证明不抢占、同会话双开排他，再切自动续接；收益是消除整队静默离线。
3. **#344 写权限 worker 扩展隔离。** 现状 374–455 MB、加载名册外扩展。规格已限定首片为“只加载 Cafe 扩展与运行必需工具面”，且 Pi/OMP 已验证能启动；下一步在实装运行时验证工具与能力后再决定是否改默认。
4. **#395 `cafe ask --body-file`。** 小而有明确用户收益的输入侧修复：`--body-file <path>` / `-`（stdin），与位置参数互斥；空文件/不存在文件不创建 Order；按原字节建 Order；`--json` 回执带 `bodyBytes`/`bodySha256`；帮助提示哪些正文应改用文件。需更新命令树快照，不影响 MCP/协议。
5. **#332 沉默关窗（等发布门控）。** 已有 `collect: any` 快答后按时间关窗会标 skipped 已 ack 干活的成员。设计：只有从未 ack/心跳者才跳过，`collectionPolicy` 协商，仍走 `local-collection-v1` 发布门槛；保持 `collect: all` 不回退。
6. **#331/#333 统计口径与真实模型抽样。** 规则单投/弃权已收敛；四项比例先定义 `rewriteRate/fallbackRate/skipRate/noOwnerRate` 的可靠分子分母再统计，不猜分母；真实模型抽样需用户另行授权。
7. **#392 忙 Thread Notice 评审。** 提示已纠正到原双 ID；投递语义等复制缺口、协调升级与回退方案一起评审，避免第二套流程。

**等用户判断（本轮未擅自执行）：**
- #386 下一步是先实现持久安装阶段/自动接手，还是先只补原生矩阵、暂不新增持久化？
- #341 自动续接现在进入实现，还是等 #386 收尾？会改客户端注册/续接语义。
- #344 是否将写权限 worker 默认改为只加载 Cafe 与必需工具面，还是暂只暴露差异给 doctor？
- #332 是否本轮开放 `local-collection-v1` 的候选实现，还是维持现状等发布门控齐备？

**建议加载的 skills（供接手 agent）：**
- `issuemd`：只读查询/核对外部台账（勿手改，由测试者维护）。
- `superpowers:brainstorming` → `superpowers:writing-plans` → `superpowers:executing-plans`：用于 #386、#341、#332 的设计与实现。
- `superpowers:test-driven-development`：任何实现任务先写失败测试。
- `superpowers:verification-before-completion`：提交/合并前跑全量、时序负载对照和发布门槛。
- `superpowers:systematic-debugging`：遇到失败先定位根因。
- `cafe`（skills/cafe/SKILL.md）：操作/检查 cafe daemon、root 与线程。
- `superpowers:finishing-a-development-branch`：收尾合并与推送（需按用户授权执行，不绕过权限拒绝）。

**验证基线（Round 128 末次）：** 全量 387 文件、2,521 通过、2 跳过；定向 91/91；typecheck、Web check/build、离线路由 148/148、离线实包与 Claude 插件本地 6/6 通过。未跑付费模型。

### Round 128 — 精确 Order 等待取证、原生 systemd 安装与 Pi 新鲜度

**接手。** 外部台账只读。接手实测 21 条开放（12 未决、9 部分解决）、0 结构错误、203 条 W278，未报告 W201；#393 仍已关，新开 #394。协议 7、普通启动 schema 12；`explicit-defer-v1` 公布，`local-collection-v1` 关闭。#376 仍唯一 P0；没有授权备份与同期所有者证据，本轮未打开业务库或调整游标。

**#394 精确等待。** [独立评审后的规格](../superpowers/specs/2026-12-14-cafe-exact-wait-replay-design.md) · [计划](../superpowers/plans/2026-12-14-cafe-exact-wait-replay.md)。CLI/MCP 内部请求精确证据，Connector 和旧 SSE 调用保持既有合同。首次回放、游标缺口用现有 SQLite 索引补精确终答证据，最多检查 32 候选、128 KiB 帧预算，不读取进度正文来找终答；超限或缺证明确提示。补读帧和脱离回放窗口的关单不推进游标。回放与实时队列服从同一背压预算，实时关单不得插队。`wait` 与 `cancel` 纠正可读 Thread 的错 Order ID，不能用纠正建议替换取消目标；Agent/Observer 读取与取消权限不变。CLI 固定开等时选择的 Order、停止等待只带已收到的证据；MCP 区分“收到一份答复”和“Order 已关”。隔离 collect-all 用真实成员接单和 CLI 子进程验收：第一位的终答已出默认页，第二位仍工作，CLI/MCP 都在关单前显示第一份正文且只有一次。

**#386 原生验证。** 新建隔离 Ubuntu 24.04 ARM 来宾与独立 `systemd --user` 255.4。修前真实 `is-enabled` 对未找到单元返回非零、stdout `not-found`、stderr 为空；包装器给空 stderr 填合成错误，误拒新装。修后保留 stdout-only 状态；退出时处理 SIGTERM 后数字状态仍可能来自 `ETIMEDOUT`，不可当正常读回，红绿回归覆盖。真实 manager 对照：enable 前失败、真实 enable 后注入失败均恢复原文件与启用状态；恢复原先 running-but-disabled 作业时配置、定义权限保持，新 PID 与 Health 一致；真实 start 后注入失败，保留候选并匹配 Health；真实 queued + `MainPID=0` 拒绝且不停止、不改文件。真实 enable 完成后对隔离安装器 SIGKILL：配置保持候选 role，作业 enabled、inactive、无排队，已有补偿不会运行。停止前、文件变更、manager 发布与恢复过程如果要做到自动接手，需要持久且同锁的安装阶段证据；未实现。下一片先在首次修改前保存私有原像，在候选可能获执行权之前立持久栅栏，并设计下次接手前的作业、文件和写者租约复核。`MainPID=0` 不能倒推候选从未运行。原生矩阵用 Node 24.22.3、真实 `defaultRunner` 与仅在选中命令前/后注入故障的 runner，复用 [`service-install-linux.test.ts`](../../tests/service-install-linux.test.ts) 的分支边界。专用 unit 文件已清理，隔离来宾已停止，未操作原有 Linux 作业。

**#347 / #350。** 隔离实装 Pi 1.7.0，不作模型请求。受管 worker 的直接可解析包入口：冷 chunk 移走后 `doctor` 报 Pi package freshness，PID 不变、零重启；不透明包装器：只改内部包时不假定知道，替换包装器本身时发 executable freshness 告警，PID 不变。连同 Round 127 同 PID 冷加载恢复、按原单读回失败，足以结清默认受支持路径。真实长跑和追踪任意包装器内部依赖无证据。#350 的用户目标仍按零例行收尾、必需审查未完成时如实交付原双 ID 验收；现有 observer、playbook、子单证据与运行时失败定向 51/51，本轮未改队列策略或跑真实模型。

**验证。** 最终树 `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2`：387 文件，2,521 通过、2 跳过、0 失败，294.22 s（不计锁等待）。四路 SSE/多 Host/复制对照：同七文件基线三轮 31/31，候选三轮 38/38（含新增回归）。最终独立复审的三项均先红后绿：不能未绑定就开流、缺失终答引用不能变成空终答、游标缺口必须标明证据不全。typecheck、Web check/build、严格离线路由 148/148、离线实包（含实装 Pi/OMP 只读探针）通过。Claude 插件本地测试 6/6，校验报现有 `setTimeout` 类型和图标提示；Vite 保留既有大 chunk 提示，Discord 第三方运行时离线跳过。本机确认没有开放 Order 或忙成员后重启自有源码 daemon，回读新 PID、0.2.0、协议 7/schema 12、恢复完成、能力广告符合预期。运行端接受精确等待标记，Web CSS/JS 两项与构建逐字一致。未重启用户 TUI 或系统，未跑付费模型、未发布 npm、未推 tag。

**集成。** 成果已从 `round-128-order-evidence` 快进合入 `main` 并推送；合入前远端无分叉，合入后同一树定向 91/91 通过。早先刷新 GitHub 与快进合并都曾被自动权限检查或 TLS 握手失败拦下，用户明确指示后完成；以后遇到同类拒绝不要绕过，等用户授权或修复网络。源码 daemon 已从同一工作目录跑过更新后的代码，下一位 agent 仍要按现场 PID、健康状态和当前引用核对。

**可转交台账建议。**

```text
#394｜登记错误 ID 诊断、精确回放与 collect-all 打开中读回。先从 CLI / MCP 用原双 ID 验证两成员案例、错 ID、真正旧单及读取范围；Connector 未扩大回放范围。
#386｜保持部分解决。独立 systemd 实测补齐启动前恢复、启用副作用、running disabled、queued 无 PID 和启动后的保留边界。另记真实 SIGKILL 留下候选；安装中断自动接手仍未实现，不能按返回码猜测候选从未运行。
#347｜建议收窄并结项：受管 Pi 显示稳定失败类别、私有原始错误、原单读回、同 PID 下一单恢复，且实际 freshness 能区分直接包和不透明包装器。不要要求在 Thread 写入原始异常或推断不透明包装器的内部包版本。
#350｜按产品切片收窄并结项：两轮真实团队零例行收尾、真实拒绝保留双 ID、实装 Pi 三态确定性路径；真实模型空答或超时的遵循率继续观察，不改变串行队列。
#376｜唯一 P0，仍等 Root 源库和受影响接收端各一份授权、验证过的备份，加双 ID、接收端 peer、采样时间和同期所有者证据；仅核对副本。
#341/#293/#344｜不启用猜测续接、弹窗归属或扩展隔离默认。#341 先解决同连接精确拒绝、证明保留及真实双开排他；#293 等可信执行标识；#344 等 Pi/OMP 可复用已解析资源。
#332/#335/#365/#381/#392｜保留既有发布和实机验收边界。忙 Notice 不等于普通串行 Order；等复制缺口、协调升级和回退评审。
#331/#333/#319/#321/#327/#329/#353/#378｜单投/弃权既有结论不变；不得猜统计分母。只考虑有用户成本或有同机测量的切片，本轮不做文件行数、低收益写页和非瓶颈轮询，不扩 B2。
```

### Round 127 — 托管安装恢复、原单失败取证与路由单投

**接手。** 外部台账只读：20 条开放（11 未决、9 部分解决）、0 个结构错误、201 条 W278、1 条 W201。#393 已关；缺归档由维护者处理。协议 7，正常启动 schema 12，`explicit-defer-v1` 仍公布，`local-collection-v1` 仍关闭。接手时分别查工作树、远端跟踪分支和运行端，不照抄旧 PID。

**本轮交付。** Linux 和 launchd 的托管安装共用文件映像、写者租约和恢复编排，保留各自管理器的语义。Linux 安装读取 `Job`、PID 与精确启用状态，分开 reload、enable、start；只在能证明候选未启动的边界补偿。观察到候选活动后，即使它已退出，也保留候选与私有旧映像，不擅自倒回配置与数据。恢复活跃旧作业以管理器、Health 相同 PID 为准。[独立评审后的规格](../superpowers/specs/2026-12-14-cafe-managed-install-recovery-design.md) · [计划](../superpowers/plans/2026-12-14-cafe-managed-install-recovery.md)。

CLI `thread --order`、`wait --order` 和 MCP `cafe_wait` 能在旧轮超出 SSE 页后回读原单失败。按事件 ID 去重，最多预览 32 条、每条原因限 1024 个 UTF-16 代码单元并提示截断。复用既有精确事件读取，不改 HTTP 读取范围和 Agent/Observer WS 权限。`doctor` 与 `team status` 共用旧失绑定会话匹配；`doctor` 仅解释已验证本机 Home 的路径，不从显式回环隧道推断归属；Pi/OMP 状态补续接提示。规则零匹配低置信度只试投一人，未匹配者不再成为自动备选。LLM 单候选仍不调用模型，理由如实注明；复审发现新增决定字段在旧版 Zod 直连时会被裁掉并可能冲突，未写入 wire。明确弃权、显式地址、真实多职责和广播语义不变。忙 Thread 的 Notice 不发送，引导查看原双 ID，不建议取消。

**原生证据。** 同一对可信回环包、独立 launchd 标签做前后对照：旧作业约 286 ms 时开始升级，`kickstart` 在 5,003 ms 超时并回退；按现有 10 秒节流加常规 5 秒预算后，约 276 ms 发起、调用 10,015 ms 成功，新版 Health/管理器 PID 相同，无回退。只改 `kickstart` 的预算与空 stderr 的报错，不改候选健康检查或 schema 栅栏。两个标签均已卸载。现有 OrbStack systemd 255 只读确认 `Job=` 和 `is-enabled` 的 `not-found`，未操作其作业。Pi 1.7.0 隔离副本三张受管 Order 同一 PID：OpenAI 预热成功，移走冷 Anthropic Messages chunk 后原单失败且无新增回环请求，`started` 缺省，原始异常留私有日志；复原原字节后下一单真正终答并落盘。运行时探针以 Round 126 基线确认；Round 127 新增读侧由自身回归验证。

**验证与运行。** 首轮全量仅旧 E2E 的零匹配扇出预期失败；第二轮仅失败证据类型的架构导入边界失败，保留检查并从协议根入口导入类型。最终 `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2`：387 文件、2,506 通过、2 跳过、0 失败，271.35 s（不计锁等待）。定向复审 151/151、架构与精确读 33/33、typecheck、Web check/build、严格离线路由 148/148、离线实包冒烟通过。Vite 仍有大 chunk 提示，Discord 外部 runtime 按离线跳过。确认本机无开放 Order 或忙成员后重启自有源码 daemon；PID 已变化，回读 0.2.0、协议 7/schema 12、恢复完成、能力广告符合预期，两项 Web 构建资源逐字节一致。未重启 TUI 或系统，未调用付费模型，未发布 npm 或推 tag。

**可转交的台账建议。**

```text
#386｜保持部分解决。dry-run 已做监听和作业归属预检。Linux 定向覆盖 reload/enable 失败、有启动迹象时不回滚、既有 running disabled、enabled-runtime、并发改档、queued 无 PID 与恢复 PID 换代；原生 launchd 即时升级超时的前后对照通过。独立 systemd manager 的故障矩阵与安装进程中断后的恢复待验。
#347｜登记实装 Pi 受管冷加载失败、同 PID 下一单成功，以及 CLI/MCP 原轮失败证据。长期运行与 opaque wrapper 尚未验，收窄为部分解决。
#341｜登记 doctor 和 Pi/OMP 状态诊断，保持部分解决。自动续接还需同连接 Home/Host、拒绝不清换原凭证、不创建或抢占身份的实装证明。
#331/#333｜登记零关键词命中一次低置信度试投、模型明确弃权零投递。区分确实无人负责与描述不足；建议改正要求 rules 零投递的判据。真实模型抽样、可信统计分母及四项线上比例未做。
#350｜建议按已证产品切片收窄后结项：两轮真实团队零例行收尾、真实拒绝如实交付、实装 Pi 的三态确定性工具路径。真实模型空答或超时遵循另作授权抽样；不改普通串行队列。
#392｜保持开放。本轮只给忙 Thread 上未送达的 Notice 提供查看原单的下一步。正式功能仍待持久复制缺口、协调升级与回退评审。
#376｜唯一 P0。等两份授权备份、精确双 ID、接收端 peer、采样时间及同期所有者证据。仅用既有工具对账副本，不改业务库或接收游标。
#332/#335/#365/#381｜保留各自环境和发布门槛。collection 能力不公布；APFS 跨物理重启与同路径替换、真实 SSH 双 Host TLS-only 和丢线首拨未复跑。
#293/#344｜分别等可信弹窗执行标识、两个运行时可固定复用已解析资源；不猜归属、不翻默认。
#319/#321/#327/#329/#353/#378｜保持已证隔离边界与同机测量；文件行数、低收益写页、非瓶颈轮询和 Codex 自动接入暂不投入。#348 沿用原单业务幂等规则。
```

### Round 126 — 原生回退、审批失败与 MCP 原轮次取证

**接手。** 外部台账只读。`issuemd check` 为 20 条开放（11 未决、9 部分解决）、0 个结构错误、201 条 W278、1 条 W201（#293 正文过长）。缺失归档由维护者处理。r141 已关闭 #393，新版 observer 按原双 ID 撤回 r140 的缺汇报误判。源码协议 7，普通启动 schema 12，`explicit-defer-v1` 已公布，`local-collection-v1` 保持关闭。README 按用户要求本轮略过。

**本轮完成。** MCP 工具描述、待答/取消与待汇报提示带原 Thread/Order 双 ID。夹具两轮由不同提问者发起，把第一轮挤出 SSE 默认页。`cafe_wait` 从已经读取的 exact result 补原轮终答及未验证转述来源，按事件 ID 去重。CLI `wait --help` 说明退出 0 取决于 Order 关闭为 done，委派汇报可以仍在等待。未改退出行为、协商协议、schema 或权限判据。

**可转交的台账建议。**

```text
#332｜保持部分解决，登记原生 launchd 实包证据。隔离验收包只调整回环绑定、候选版本和候选能力广告。故意使 updater 的候选 snapshot 回 503，两案都先证明候选健康、实际 PID 等于管理器 PID。schema 12 自动恢复旧版；schema 13 保存候选、原单及两份真实落盘终答，拒绝自动和显式降级。旧包在两个克隆上分别经前台、原生作业拒绝 schema 13，事件无变化。带原 operator key 的升级前备份启动旧包，原提问者可用原双 ID 补报。结合 Round 125 混版证据，继续保留系统范围和发布门槛。未覆盖 schema 恰好在两次检查之间改变的分支。
#386｜保持部分解决。上述是已安装作业的升级回退。它未覆盖 Linux 安装部分成功或被中断后的恢复。已有 OrbStack 用户管理器可查询，非 root 私有命名空间无法挂载标准用户总线路径，未操作该管理器的作业。准备独立账号/VM 后，逐一核对部分 enable/start、配置、定义、原 PID/新 PID 和写者租约。另登记刚启动立即升级时的 launchd 节流现象，见下文。
#350｜保持开放并登记实装 Pi 1.7.0 RPC 的三态。三次新前门会话由回环脚本模型驱动真实工具，真实 Cafe reviewer 夹具确定性返回等待超时、空终答、拒绝。每次只创建父单和审批单；父单都保留未完成与原审查双 ID。超时后精确读仍 working，后续批准以原双 ID 唤醒并补报；另两案仍 awaiting_report。这里的超时是提问工具停止等待，审批单可继续。真实模型的空答复、超时遵循和可选补充审查待验；真实拒绝与零例行收尾沿用外部台账 r140/r141。#392 独立。
#293｜保持部分解决，现有版本不做推断归属。实装 Pi 1.7.0 / OMP 19.4.1 的工具调用和同时运行的后台回调能发出除请求 UUID 外相同的取消帧。OMP form 甚至可早于 tool_execution_start。只保留 worker 启动级诊断。待运行时能从弹窗分配点返回可信执行标识、并能绑定精确投递凭证时再设计提问者可见证据。
#347｜保持部分解决，登记同一 Pi 1.7.0 进程首次加载冷 provider 的证据。隔离副本中先跑 OpenAI completions，移走尚未加载的 Anthropic Messages chunk，切换模型后在 HTTP 前报 module load error。热 OpenAI 仍能答。原字节复原后同 PID 下一问成功。未走 Cafe 受管 Order，也未测长时间运行或 opaque wrapper；保留这两项边界，优先验证受管 Order 的错误分类及下一单。
#376｜唯一 P0。仍需 Root 源库、受影响接收端各一份授权和独立验证的备份，以及精确双 ID、接收端 peer 标识、采样时间、同期所有者证据。用 legacy-history-evidence.ts 只读核对，不改业务库或接收游标。
#335 / #365 / #381｜#335 等 APFS 跨物理重启及同路径替换负对照。#365/#381 约一次真实 SSH 双 Host 重启，分别验 TLS-only 映射和原地址优先。
#331 / #333 / #341 / #344｜保留开放。路由先积累难例及有覆盖的统计分母；真实模型另授权。#341 续接须验证原凭证在拒绝时不变。#344 先证实两个运行时都能固定并复用已解析资源，再考虑默认。
#319 / #321 / #327 / #329 / #353 / #378｜B2 保持已证隔离边界。#321/#327 可继续积累同机基线与真实中断证据。连接数、文件行数、低收益写页和 Codex 自动接入暂不投入。#348 沿用显式报告幂等规则。
```

**原生验收复跑。** [独立评审后的规格](../superpowers/specs/2026-12-14-cafe-managed-collection-drill-design.md) · [计划](../superpowers/plans/2026-12-14-cafe-managed-collection-drill.md) · [探针](../../scripts/check-managed-collection.ts)。用 `b7869aa` 的前驱源码和本轮 MCP 修复后的源码分别打包。两次完整矩阵通过，后一次从干净源码重建候选。架构结论按实际演练限定为 native launchd 的独立验收包。第一次在旧作业刚启动时升级撞到 `kickstart` 超时，提前自动回退。生成的 plist `ThrottleInterval` 为 10 秒。探针等旧作业越过该窗口再施加可控 snapshot 失败，避免把节流当成候选健康问题。计划外观察留作独立复现，未修改生产启动策略。核对演练标签均已卸载。

**验证与运行。** `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2` 首跑 289.17 s，386 文件、2,484 通过、2 跳过；定向 25/25、typecheck、Web check/build、严格离线路由 148/148 和离线实包冒烟通过。实包运行了实装 Pi/OMP 探针，Discord 外部 runtime 离线跳过，Vite 保留既有大 chunk 提示。确认没有开放 Order 或 busy 成员后重启本机源码 daemon，回读新 PID、0.2.0、协议 7/schema 12、恢复完成、`explicit-defer-v1` 有广告、`local-collection-v1` 无广告。Web CSS/JS 与构建逐字节一致。未重启系统或用户 TUI，未跑付费模型或发布 npm。

### Round 125 — 精确 Order 取证、终端等待与混版恢复

- **接手。** 外部台账只读，复核 21 条开放（12 未决、9 部分解决）、0 个结构错误、200 条 W278、1 条 W201（#293 正文过长）。归档由维护者恢复。代码默认协议 7、schema 12，`explicit-defer-v1` 已公布，`local-collection-v1` 仍关闭。用工作树和实际 `/api/health` 分别核对源码与运行端。
- **#393 建议登记实现与隔离验收，保留真实 observer 复测。** 同一可读 Thread 的错 ID 和外部 Order ID 得到相同的 scoped 错误。按可读 Thread 给当前 Order ID，显式 ID 始终读指定轮。不可见 Thread 保留原通用错误，提问者 RPC 权限和失败方式不变。HTTP 按既有读取权限纠正不存在于当前 Thread 的 Order ID。Playbook 要求用原 Order 的报告证据，读不到时记录证据缺口。测试覆盖两轮、跨频道链接和普通提问者。 [规格](../superpowers/specs/2026-12-13-cafe-order-evidence-unification-design.md) · [计划](../superpowers/plans/2026-12-13-cafe-order-evidence-unification.md)
- **#293 保持部分解决。** 等待需要本机已接单的当前会话、同一 Thread/Order 与活跃分配才影响默认单播 idle 窗口。心跳仍续租约，既有 idle 到期会结算当前 Order。默认 idle 两小时，绝对上限六小时。显式截止、硬上限、跨 Host、grace、收集和重放合同保持原状。空 `activeOrders` 覆盖 legacy ID，Web 和 CLI 的活动轮不会借用旧轮弹窗；原取消后的终端提示继续存在。真实隔离 daemon 以缩短 idle 窗口实测仍有心跳的任务到期。后台弹窗取消仍只有 worker 启动级证据，待确切运行归属。
- **#350 建议登记消费者切片，主条保留开放。** 保持 r140 两次零例行收尾。`cafe thread --order`、CLI wait/ask、MCP 和 Pi/OMP 展示已知失败或无结论子任务的双 ID。子单关闭失败仍可有确切报告，保留原状态并以报告为准；取消或普通完成项不会把失败挤出预览。Observer 子单频道受限。验收触发必需审查等待超时、拒绝和空答复并通过 `cafe_result` 回读精确证据。真实团队仍待确认前门遇到这三种结果时如实交付。#392 另走复制缺口与协调升级评审。
- **#332 保持部分解决，登记源码双版本与原 owner 恢复证据。** [`scripts/check-collection-recovery.ts`](../../scripts/check-collection-recovery.ts) 接收一份可信、依赖已安装的 schema-12 源码 checkout，仅在回环和私有 scratch Home 运行。当前 Root 隔离启用策略，确收两份答复并升到 13。旧 Child 经下一轮成为参与者，补齐原策略与两份结果，保持 12。把写入策略前的独立库备份与原 operator key 带入另一个 scratch Home 后，旧版可读原单，原提问者凭证可补报，异凭证被拒，策略写入后的 Order 不在备份。该探针使用两套真实源码 daemon，原生托管实包自动回退和其他部署形态仍须独立验收。能力保持关闭。
- **#335 / #344 / #347。** #335 复跑注入 dev 漂移的拒绝对照，本轮未挂载磁盘映像，也未重启系统；继续等待 APFS 跨重启样本及同路径替换负对照。#344 在独立 Home 用实装 Pi 1.7.0 / OMP 19.4.1 和包内 Cafe 扩展回读注册工具。相同启动参数在 profile 加入哨兵扩展后，Pi 15→16、OMP 28→29；显式加载 Cafe 并关闭发现后分别 13、28，均无哨兵。不翻默认。固定重试行为需要运行时能复用已解析的 profile 与资源，单独保存 argv 或工具名不够。#347 的运行时包新鲜度定向测试通过，仍待长跑进程首次加载未载入 provider。
- **#376 和原生作业。** #376 只跑合成对账。需要 Root 源库与受影响接收端各一份授权、已独立验证的 `cafe daemon backup --to <file>` 副本（当前版本支持时可在线取得），以及受影响 exact 双 ID、接收端对源的 peer 标识、捕获时间和能证明当时所有者的日志或同期身份记录。副本含私有正文。本地用 `scripts/legacy-history-evidence.ts` 只读对账，供外发的摘要去掉本地路径。业务库、receive cursor 与旧 owner 证据保持原状。#386 的 native Linux 探针只读确认有 systemd 255 user manager；现有 VM 与账号并未隔离，仍需独立 manager 下的部分启用和恢复验收。#319 B2 未扩大范围；#365/#381 仍约真实 SSH 双 Host。
- **双语入口。** README 指明已接入工具以及保存双 ID，指南给出精确等待和报告核验，包内 skill 同步 Ctrl-C、显式取消和等待的区别。协议不兼容诊断指向版本对应的运维指南。发布包链接随 `v<version>`，0.2.0 的发布 tag 页面随发布核验。
- **其余优先级。** #331/#333 合用路由硬例与有覆盖的分母，真实模型抽样另授权；#341 继续等精确会话身份与拒绝不改凭证的证据；#321/#327 留同机基线，#329/#353/#378 暂缓，#348 维持按业务幂等而非正文去重。
- **验证与运行。** 最终静止源码全量 `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2`：386 文件、2,484 通过、2 跳过、0 失败，首跑 263.81 s（不计锁等待）。首轮失败是领域模块从未允许的协议子路径导入，改用协议包入口；第二轮全量撞到新增的失败优先级红测，修复后定向和独立最终全量均通过。Typecheck、Web check/build、严格离线路由 148/148、实包离线冒烟与 63 条仓库内链接通过。Discord 外部运行时按离线跳过，Claude 插件 6/6，仍有原有计时器类型和缺图标告警。#332 源码混版探针连续三次通过。确认无活跃 Cafe Order 且注册表无 busy 后仅重启本机 Cafe daemon：回读新 PID、0.2.0、协议 7/schema 12、恢复完成、`explicit-defer-v1` 有广告、`local-collection-v1` 无广告。Web 入口两项构建资源逐字节一致，快照未报告 stale。未重启系统或用户终端、未跑真实付费模型、未发布 npm。

### Round 124 — Agent 文档入口、路由取证与观察者收尾

- **接手。** 先查工作树、`main...origin/main` 和实际 `/api/health`，分别看本地 CLI 与 daemon 版本。外部台账只读，复核 20 条开放（11 未决、9 部分解决）、0 个结构错误、200 条 W278，归档留给维护者恢复。协议默认 7、schema 12，`local-collection-v1` 仍不广告。
- **双语文档。** README 首问前区分「已安装直接提问」「首次试跑」「维护源码」。操作指南核对 CLI 与 daemon 的不同版本入口，Claude 插件地址命令改成 `/cafe-barista`。仓库内仍用相对链接，实包使用对应 `v<version>`。0.2.0 tag 的真实页面随发布核对，当前本地只看到 v0.1.5。无需新增根目录 `AGENTS.md`。
- **#331：建议登记已补齐的审计切片，主条部分解决。** 假模型选九个合法候选，仍向前三名投递，`whyNot` 逐项列出六名被截者。先以旧代码复现只列三人，再验证修复。建议验收把 `abstain + []`（零投递）与 `unicast + []`（畸形，记录后回退）写成两项。真实模型原始决策/实际投递评分及与 #333 共用的统计仍待。
- **#293：建议登记 CLI 文本切片，主条部分解决。** `cafe thread` 与 `--order` 对开放 Order 显示 `Last reported:`，弹窗和忙成员活跃分配都须匹配原双 ID。缓存 Edge 仍有时间限定的上报语义。离线、历史已关、旧接口缺状态、有新活跃数组却为空均省略。复用 CLI 已读 registry，不改变 JSON、协议、schema 和取消时限。新增 CLI 回归先红后绿。后台弹窗取消仍只有 launch 归属，待确切运行到 Order 的证据。
- **#350：建议登记默认流程切片，保留开放。** r139 真实团队的行级通知已为 0，人工加长的 watch 仍使最后子单后等待约 314 秒。移除默认强制收尾问询。引用可核验结果后可以交付，可选 review 有独立 exact Thread/Order，必须完成的审查或批准仍是依赖，覆盖与证据需要归因。普通 Notice 和运行时队列合同未变。独立评审后，保留既有 exact/Thread 投影和运行时串行能力，未增加通用控制队列。定向测试验证生成指令，真实团队用新会话对照短/忙 observer，核对例行收尾单为 0、父单等待、补充 review 归因和必需审查超时的诚实状态。无授权的付费模型不进本轮。 [规格](../superpowers/specs/2026-12-13-cafe-order-waits-and-observer-close-design.md) · [实施计划](../superpowers/plans/2026-12-13-cafe-order-waits-and-observer-close.md)
- **#376 / #386 / #332。** #376 P0 等授权且已 checkpoint 的闭库副本与同期所有者证据，先逐 Order 对账，业务库和游标保持原状。#386 待隔离原生 systemd user manager，OrbStack 没有运行的 Linux 机器，未找到合适的本地缓存镜像。#332 按托管自动回退、混版被动复制、原 owner 升级前备份恢复验收，能力继续关闭。
- **取证回归。** 分支复核发现 Pi/OMP 的提问者精确结果曾丢 operator override 标签。补齐 SDK 既有来源字段，由提问者和 observer 共用同一渲染，保留 reply event ID。旧逻辑先复现，定向修复通过，报告不能把 operator 的答复当作 observer 批准。旧 v4-40 离线脚本已在 #319 v10 B3 退场，文档标明其历史范围。
- **其余建议。** #333 先以硬例区分无人负责和规则未识别，再定带覆盖分母的统计。#335 已在本 checkout 的 APFS 取同一 boot 负对照：保留原目录并在原路径建新目录，设备号相同、文件 ID 与创建时间不同；恢复原目录后三项一致。本机私有基线留在忽略目录 `.superpowers/sdd/2026-12-13-cafe-order-waits-and-observer-close/apfs-baseline-*/sample.json`，物理重启后读其中的 `observed` 目录再比对，不能把同一 boot 样本当跨重启授权证据。目录标记复制后不能授予写权限。#341 真机 exact 续接，#344 真实运行时工具范围与成本，#347 活进程首次加载未装入 provider，#365/#381 真实 SSH 双 Host 重启，#392 协调升级和复制缺口仍待。#319 保持受控托管边界，#321/#327 留同机测量，#329/#353/#378 后排，#348 继续避免按正文去重。
- **验证与运行。** 定向 CLI 83/83、相关 observer 与结果投影 46/46、路由与频道 53/53，13 份文档的 76 条仓库内链接与锚点通过。首轮全量唯一失败是 `.cafe` 示例回归仍读 README；改为检查双语 agent 和 team 指南及包内 skill，定向 7/7。最终 `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2` 为 381 文件、2,454 通过、2 跳过、0 失败，首跑墙钟 273.75 s（不计锁等待）。Typecheck、Web 检查与构建、严格离线路由 148/148、离线实包首问及实装 Pi/OMP 只读探针通过。Discord 外部运行时离线跳过。确认无 routing/delivering/working Order 后重启本机源码 daemon，PID 已变，回读 0.2.0、协议 7/schema 12，`explicit-defer-v1` 已广告，`local-collection-v1` 未广告，实际 CSS/JS 与构建一致、Web 不 stale。未重载用户终端，已运行的 Pi/OMP 会话需要重载才会收到新 playbook。未跑付费模型、真实双 Host 或原生 systemd，未发布 npm、未推版本 tag。

### Round 123 — 双语 GitHub 首页与发布包链接

- **接手。** 双语 README 改为 GitHub 项目入口，不套长文写作流程。首屏讲「问熟悉仓库的 agent」，两种语言用同一套单机首问命令。进阶材料迁入 `docs/guides/` 的五组双语指南；开发、测试与发布说明迁入根目录 `CONTRIBUTING*.md`。旧 README 的命令、权限边界和运维提醒按主题保留。
- **发布边界。** npm `latest` 实查为 `0.1.5`；使用官方 tarball、校验完整性后，在隔离 Home 用无模型 Codex fixture 跑通 `init`、启动、注册、首问与 Web。源码包仍为 `0.2.0`。GitHub README 用相对链接；`scripts/build-release.mjs` 把打包版本的仓库链接改到同版本 `v<version>` tag，不把指南打入 tarball。维护者发布前须推送对应 tag 并核对链接；本轮未推 tag、未发布 npm。
- **验证。** 英中首问命令结构一致，90 条仓库内链接与锚点以及 6 个 YAML 示例通过校验。独立复核后把注册就绪判据放到提问之前，并对齐了英中共享频道、升级备份和锁提示。旧实包先在新增的 tag URL 断言处失败；更新包的离线冒烟通过，包括双语 tag URL、同一个首问回执、实装 Pi/OMP 只读探针，Discord 运行时离线跳过。仓库运行代码未变，本轮不重跑全量、不部署 daemon、不调用真实模型。
- **台账建议。** 这一轮不改任何 issue 状态；沿用 Round 122 的 retest 建议。`issuemd` 复核 20 条开放、0 个结构错误、200 条 W278；归档由维护者补。README 的新版 Codex 真模型答案与 npm 对外发布是独立步骤，勿把无模型往返或本地包构建当成已发布。

### Round 122 — Observer 流程、频道建议、终端生命周期与验收取证

- **接手。** 先核对 `main...origin/main`、工作树和实际 `/api/health`。外部台账只读；`issuemd` 复核 20 条开放（11 未决、9 部分解决）、0 个结构错误、200 条 W278，本地缺配套归档，由维护者复原。#304 已按同 Host 显式延期关闭；不外推到跨 Host、子单或自动调度。
- **#350 建议登记默认流程切片，主条不关闭。** r137 的六条是普通 Order，不是 Notice。常规记录不逐条派单；收尾用已有问答一次汇总；只有前门现在需要行动才单独通知。确认或复述不产生第二条通知，独立核实的新事实可以记录。测试覆盖两种权限的 playbook；真实团队仍需以同场景核对回合数、父单延迟和证据完整性。「关联子任务仍跑」不是「前门正在执行无关任务」的证据。不要为 observer 建独立的通用通知协议；#392 只承接需要在忙 Thread 内保存的补充，不替代 #350 的常规审查流程。[规格](../specs/v4-26-observer-watch-and-record.md#6-rev4--350-recording-is-silent-350-2026-12-13)
- **#333 登记本地同 Home 建议，主条开放。** 空频道失败时，只在 CLI 的当前名册匹配 daemon 已同步的权威目录、队名、频道，且前门可达时，在即时提示／JSON 里优先本队。非同 Home、异目录同名副本、新名册未同步、前门不在线不优先；实际目标与持久路由顺序不变，远端不传本机目录。不改未知频道的零落盘预检。#331/#333 的[统计草案](../superpowers/specs/2026-12-13-cafe-routing-evidence-design.md)经独立评审：先做既有事件的有界证据计数；后续按提交位置、所属 Host、精确 Order 记分母，缺覆盖为未知。未实现四项比例，真实模型样本仍需授权。
- **#341 部分解决，不开启自动绑定。** 客户端关闭不再执行已预约的重连，迟到握手不得覆盖当前客户端状态。`/cafe-team` 只打印显式启动命令，不往当前进程写成员和名册环境。独立评审发现通用恢复会清/换 proof，`not_issued_here` 在服务端可先分配新 ID，客户端只读还不够。后续要有同一连接的不可变 Home/Host 证据、服务端拒绝新身份/接管的 exact-only 模式，以及实装 Pi/OMP 的切换、重复活会话、文件替换验证；不按 cwd 猜、不用一个共享 nonce 冒充进程排他。[规格](../superpowers/specs/2026-12-13-cafe-tui-session-identity-design.md) · [首片计划](../superpowers/plans/2026-12-13-cafe-tui-session-lifecycle.md)
- **#386 / #332 / #392 保持原发布边界。** 本机是 Darwin，未发现可用的隔离 systemd user manager；模拟样例不能证明候选部分启用后仍有安全恢复，Linux 探索未合入。下一次先区分 stop、reload、enable、start 的部分成功状态；启动需要新进程能取得写者租约，不能持租约等待 manager 启动它；恢复前必须证明候选不持有运行／待启动权利，再在租约下核对文件映像。分别核对原作业/候选归属、等待启动与 PID、unit enable 状态、配置和 definition；不盲改归属不明的状态。#332 不广告，仍待原生托管自动回退、混版被动复制及原 owner 升级前备份恢复。#392 协议 8/schema 14 仅候选；协调上线、重放校验持久化、缺口修复、旧包拒写未过门。现有候选只让原 Order 的所有者在忙时追加，不能借此赋予 observer 往别人的原单写入的权限。
- **#321 / #327 登记证据，不追行数。** 测试以真正终止的 Store 子进程验证已提交而尚未索引的正文重开后可查；授权索引与事务语义不改。runner 报单次墙钟（不计重型锁等待），Vitest 成功文件前五可见；不把样本当同机基线，不上单次 +10% 门禁。
- **其余。** #376 P0 等授权闭库副本和同期所有者证据；不改业务库、复制游标。#293 普通提问者诊断不猜归属；#347 仍需实机长跑/未加载 provider；#335 要物理重启与同路径替换对照；#344 不翻默认；#365/#381 合并约真实 SSH 双 Host 重启。#319 B2 不扩出已证隔离部署；#329/#353/#378 或按正文去重继续后排。

- **验证记录。** 最终复审修复了「`close()` 后立刻重开，旧退避继续注册」与「TUI 在注册进行中退出，旧启动继续注册」两条竞态；定向回归先失败、后通过。全量曾因 `tests/cli.test.ts` 的 #296 description/context 用例清理 scratch Home 时 `ENOTEMPTY`（业务断言未失败），移除了断言不需要的 headless 启动，原有 CLI 断言保留，定向通过。最终 `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2` 为 381 文件、2,451 通过、2 跳过，首次墙钟 312.28 s（不计锁等待）。Typecheck、Web 检查与构建、严格规则路由 148/148（零不稳定）、离线实包含已安装 Pi/OMP 只读探针均通过；Discord 外部运行时离线跳过。未跑付费模型、多 Host 压力或 npm 发布。
- **本机运行。** 确认没有 routing/delivering/working Order 后重启。立即 start 曾读到正在退出的旧 PID，等实际断开后再次 start，新 PID 已确认。回读协议 7/schema 12，`explicit-defer-v1` 有广告、`local-collection-v1` 无广告；Web 快照无 stale，实际 CSS/JS 与构建逐字节一致。没有重开用户 TUI；已在运行的 Pi/OMP 扩展代码需会话重载才能更新。
- **README 只读调研。** 后续按 GitHub 项目入口设计，不套技术长文写作流程。建议把双语 README 从手册改为项目入口：先说明「问熟悉这个仓库的 agent」，在一屏内讲清前置条件、跑通一次单机首问并给出成功样子；再按任务链接 agents、teams、network、connectors、operations 与贡献。独立参考了本地 Pi、OpenCode、OpenClaw、Ralph Orchestrator、GitHub Agentic Workflows 的公开 README，未联网或跑示例。npm `latest` 未核实，安装命令要按实际发布包验，源码预览单列。移动前核实 tarball 不带哪些专题文件；GitHub 用相对路径，包内链接应指向对应版本的线上文档。本轮未改 README。

### Round 121 — 延期结果收口、原生作业恢复、运行时实测

- **接手。** 先核对 `main...origin/main`、工作树和 `/api/health`；不从提交号推断部署状态。外部台账只读，当前检查 21 条开放、0 个结构错误、205 条 W278；由维护者补归档并保留指针。源码协议仍为 7，普通 schema 12（可读至 13）。
- **#304 建议复测后结掉同 Host 显式延期子范围。** Thread 详情与精确 Order 显示「还没结果」及原 ID 的 `cafe wait`，精确 JSON 保留标志。已知关单的 interim 明确拒绝，不再回报未落盘的成功；带齐原双 ID 可在处理另一单时补报。显式延期只接纳首份有效结果，成员与有权限的操作员共享同文重试/异文冲突规则。试验覆盖两种到达顺序、操作员 HTTP 回执后回读、成员移出注册表后重试、历史精确结果、明文/TLS 和普通委派回归。跨 Host 声明、子单延期、自动补偿及 Connector 晚报仍不在此范围。[规格](../superpowers/specs/2026-12-13-cafe-pending-result-delivery-design.md) · [计划](../superpowers/plans/2026-12-13-cafe-pending-result-delivery.md)
- **#386 仍部分解决，登记旧 launchd 作业。** 隔离原生 launchd 拒绝候选后，已运行的旧 daemon 以新 PID 恢复并与本机健康 PID 一致；原来未加载的保持未加载。两例配置和定义的字节、权限逐一核对。归属不明、已加载候选或配置竞争时不盲改，保留私有旧文件副本。`--dry-run` 归属预检已有，规范首装输出不是漏检。仍待 systemd 部分启用、原生半成功、进程被杀后的恢复；本轮证据不是 #332 托管自动回退或 #319 B2。[规格](../superpowers/specs/2026-12-13-cafe-owned-launchd-install-recovery-design.md) · [计划](../superpowers/plans/2026-12-13-cafe-owned-launchd-install-recovery.md)
- **#341 继续部分解决。** 隔离实装 Pi 1.7.0 / OMP 19.4.1 的 PTY/RPC 续接保留已落盘的会话 ID 和路径；空新会话报告的路径可能还没文件，fork 换 ID 和路径但复制元数据。已评审本地私有绑定方案。先解决会话切换时的重连、拒绝时不改恢复凭证、校验 Home/Host/成员和旧凭证迁移；未修改产品注册或用户会话。[设计与证据](../superpowers/specs/2026-12-13-cafe-tui-session-identity-design.md)
- **#344 登记实装取证，不翻默认。** 两运行时显式加载 Cafe、排除 settings 配置的 canary 扩展，保留工具和 skills；均以回环模型执行写入。OMP 仍启动并调用已配置 MCP；Pi 仍受 settings 和包解析影响。完整项目/包来源及重试恢复矩阵未验。#293 普通提问者诊断、#347 老进程首次加载另一个 provider 保留，未新增行为。[矩阵](../superpowers/specs/2026-12-12-cafe-headless-worker-extensions-design.md)
- **#331/#333 保持开放。** 两个等匹配成员交换等待状态，实际 daemon 两次都选可用者并收到其答复，保留端到端回归。统计建议：`fallbackRate` 的分母为进入模型路径的决策（含队列超时），`rewriteRate/noOwnerRate` 的分母为有效模型决策（含命中模型缓存，排除显式地址和唯一候选跳过），`skipRate` 用已经结算且有证据的多目标收件人计数。实际字段、来源与历史覆盖需另评审，不从 reason 文字推断，不把样本不足报作 0%。真实模型抽样需授权。未知任务仍有界兜底。
- **未做与门槛。** #376 P0 等授权闭库副本和同期所有者证据；#332 仍关闭广告，等原生托管自动回退、混版被动复制和原所有者备份恢复。#392 只保留协议 8/schema 14 候选设计。#335 物理重启/目录替换及 #365/#381 真实 SSH 双 Host 未跑。#319 B2、#321/#327 粒度压缩、#329/#350/#353/#378 和 #348 正文去重按原取舍，不为删行数或新增开关重开。

- **验证与运行。** 两条服务审查发现先加失败用例，再修复停止前最终管理器归属校验和加载旧作业时的配置校验。首轮全量 1 条 `.cafe` 缺失用例只在临时目录清理时 `ENOTEMPTY`；去掉该用例与断言无关的后台 worker，相关定向 69/69。最终 `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2`：380 个文件，2,444 通过、2 跳过、退出 0。Typecheck、Web 检查与构建、严格规则路由 148/148 且零不稳定、`git diff --check` 均通过。离线实包冒烟通过，Discord 外部运行时按离线跳过；另用实包 CLI/daemon 验证延期详情、续单隔离、补报同文幂等和异文冲突。最终服务守卫后重跑隔离原生旧作业恢复。确认本机无打开 Order 后重启源码运行的 daemon，PID 已变，协议 7/schema 12，显式延期有广告、同机收集无广告。确认 CSS/JS/图标字节一致，HTML 仅有预期的图标指纹改写。无付费模型、无 npm 发布。

### Round 120 — 路由判据、显式延期与 Notice 评审

- **接手。** 先核对工作树、`main...origin/main` 和运行端版本。外部台账只读，实查 21 条开放、0 个结构错误、203 条 W278。维护者补配套归档并保留指针。源码协议 7，普通启动仍到 schema 12，可读上限 13。[规格](../superpowers/specs/2026-12-13-cafe-routing-admission-design.md) · [计划](../superpowers/plans/2026-12-13-cafe-routing-admission.md)
- **#333 建议登记可复测切片，保持开放。** 空频道列出可达备选，CLI 不按字母序指定别队。相同文字匹配下使用等待和容量，保留明确职责、团队前门和显式地址。未知任务、独立问候和中文缩写继续走有界兜底。移除试验性的失败枚举和全局汉字别名，保护混版复制和主题分词。离线评测核对精确收件人和逐人正文。中文语义命中、评估真实模型和统计率分母仍待独立证据。
- **#331 建议登记结构化降级，保留真实模型复测。** 模型广播、截断目标、拒绝分片会记录原因，比较题不会被私拆，完整中文机械分片有回归。统计只数近期 Thread 的当前轮降级。弃权保持零投递，畸形输出明确走已有回退。全量率指标和真实模型得分仍缺。
- **#332 保持部分解决。** 比较了现有 negotiated 与 legacy ACK 行为。现有 reducer 和 receipt 已够用，移除了重复谓词和覆盖用例，不引入第二份记录。继续关闭 `local-collection-v1` 广告。原生托管自动回退、混版被动复制、升级前 owner 备份恢复按 Round 119 持续。
- **#304 建议先登记同 Host 显式延期。** Pi/OMP 在一个仍开放、已确认、有受保护投递凭证的单目标 Order 上，通过 `cafe_reply({finalResult: true, resultPending: true, text})` 显式声明。Owner 复用现有终答和报告路径，旧 daemon 用能力检查拒绝。结果状态与关单状态分开，匹配终答和报告时同事务落最新轮投影。同内容重试不增事件，异文冲突，取消先提交则拒绝。测试覆盖 TLS 接纳引用、回复回执丢失、重启、后续轮隔离。成员用原始 ID 补报。跨 Host 发起、作为子任务延期、自动调度和关单后撤销仍待设计。
- **#392 只评审设计。** 忙时追加到预检挑中的 exact open Order，闲时沿用 Notice Order。两条路径的提交点都重新核对预检时的 Order，重试保持原分支。候选协议 8/schema 14，需覆盖 12 和 13 的同步升级、旧包拒写和复制缺口恢复，再重写实施计划。[评审后的规格](../superpowers/specs/2026-12-12-cafe-busy-thread-notice-design.md)
- **续做顺序。** #386 旧 loaded 作业失败的联合恢复、#341 真实旧会话、#293/#347/#344 的现场取证、#335 物理重启与目录替换、#365/#381 SSH 双 Host、#376 授权闭库副本按 Round 119。#319 没有新增 B2 证据。#329/#378 和 #348 保留现有取舍，#350 先测前门的真实占用。不要把合成测试当现场验收。

- **验证与运行。** 首轮全量发现独立问候被误拒、旧结果形状多出 `resultPending: false`。已保留问候的有界路由并恢复旧结果形状。最终 `CAFE_TEST_RERUN=0 npm test -- --maxWorkers=2` 为 380 个文件、2,430 通过、2 跳过。严格离线路由 148/148、零不稳定，typecheck、Web 检查与构建、`git diff --check` 通过。离线实包冒烟运行了已安装 Pi/OMP 的只读探针，Discord 外部运行时跳过。实包探针未重跑延期业务流程，使用 Pi 扩展与明文/TLS 集成测试验证。重启本机 daemon 后核对进程、协议 7、schema 12、`explicit-defer-v1` 已广告、`local-collection-v1` 仍关闭，Web 文件逐字节与构建一致。未调用付费模型或发布 npm。

### Round 119 — 同机收集写入边界、运行时复测与路由

- **接手。** 先核对工作树、远端跟踪引用与运行端。外部台账只读，实查 21 条开放、0 个结构错误、202 条 W278。由维护者补配套归档并保留指针。源码协议 7，daemon 启动迁移目标 12、可读上限 13。运行版本另查 `/api/health`。
- **#332 保持部分解决，能力未开放。** schema 13 是首次提交有效策略事件的惰性写入边界。`insertEventRow` 同时覆盖 append 和 JSONL 导入，版本和事件同事务，普通启动停在 12。显式和自动回退共用 schema 预检，停止写者之后持租约确认并切换。隔离新包曾经协商出同机双目标策略并收到两份终答，Home 从 12 到 13。独立工作树构建的前驱源码包启动 12，`daemon run` 打开 13 时 rc=1，前后 8 条事件的内容摘要一致。旧包在包含原 operator key 的隔离 12 Home 副本上启动；在线单库备份另证可独立读出 13 和全部 8 条事件。显式回退仅通过注入隔离作业的更新器验证，实际探测目标是旧包。可拒写的前驱包证据不能替代原生托管自动回退、混合版本被动复制和原 owner 备份恢复验收。保留广告关闭，不拿旧副本快照当 owner 备份。[规格](../superpowers/specs/2026-12-12-cafe-lazy-schema-fence-design.md)
- **#293 继续部分解决。** 已安装 Pi 1.7.0 与 OMP 19.4.1 在隔离 Home、回环脚本模型下重跑 headless 弹窗。各自第一次弹窗由 supervisor 回取消，CLI 和 observer 同见计数 1 与相同时间，原 PID 和成员完成下一单。真实 TUI 复测中，OMP 零按键后接下一单；Pi 在旧弹窗仍开时拒绝新单且未 ACK，按一次 Escape 后原成员答复下一单。两端分别只用了两次回环模型调用。第三方 Pi 弹窗、普通提问者可见的诊断与跨 Host 传播仍未验。[归因边界](../specs/v4-37-headless-dialog-observation.md)
- **#347 继续部分解决。** 复制 Pi 1.7.0 安装包与 launcher 到隔离目录，回环模型可答。已加载的 chunk 在同一进程中移走仍能作答，重启 worker 后首次 import 则报 `model_error (module load failure)`，原始错误留在本机日志，恢复文件后同一成员再答。opaque 包装器不能据此推断内层安装的新鲜度。长跑和“已启动、未加载的另一个 provider”替换仍待。隔离实验中的 `extension install --agent pi` 实际把操作账户的 Pi 扩展入口由 `index.ts` 换成 `cafe.ts`，之后测试一律传 `-e` 或在隔离配置中启动。该账户配置复原待操作者授权。
- **#386 只登记新补偿切片。** fresh launchd bootstrap 失败且确认未加载时，持写者租约复查并移除本次定义，按实际写入的文件身份和字节恢复配置。已加载、文件改写或归属不可证时报告需恢复。已停止的独立进程给显式启动出口。现有 fake manager、真实临时文件覆盖失败场景。原生半成功矩阵、旧 loaded 作业恢复及 systemd partial enable 仍待，不能当成 B2 证据。[规格](../superpowers/specs/2026-12-12-cafe-install-transaction-design.md)
- **#333 建议登记规则与提示修复，主条保持开放。** 普通逗号不再触发多播，有可识别分句时分别比对候选，两部分有不同的唯一匹配才扩大投递；比较句不会仅凭两个名字误拆。严格分句仍逐字私投，bare `and` 等具备两项工作证据的控制用例保留原正文。歧义职责列出实际频道和可用地址，零投递。零关键词命中保留有界候选，避免中文缩写等有效请求丢单。待单独收集负载排序、指标分母和付费模型证据。#331 维持复测，#334 维持已修。[路由规格](../superpowers/specs/2026-12-12-cafe-rules-routing-precision-design.md)
- **其余裁定。** #341 等真实旧会话，#335/#344 仍按评审后设计取样，#365/#381 合并做真实 SSH 双 Host 重启，#364 保持单库结项。#392 后续按「忙时追加到精确 Order、闲时保留现有 Notice Order」重新评审，特别验证状态切换不能隐式创建或替换。#304 保持开放，持久延期须显式表达，不从终答措辞推断。#348 维持延后、不按正文去重。#376 等授权闭库副本和同期所有者证据，业务库与游标保持不动。#319 无新增 B2 证据。#321/#327 围绕持久性与测量可信度，低收益重写与代码行数暂缓。

- **验证。** 最终产品提交 `npm test -- --maxWorkers=2` 禁用失败重试：379 文件、2,402 通过、2 跳过，exit 0。Typecheck、Web 类型检查和构建、离线路由 70/70、`git diff --check` 通过。`npm_config_offline=true npm run test:release` 安装候选实包，含真实 Pi/OMP 只读探针，exit 0；Discord 只验打包入口，离线跳过外部依赖。早期失败分别是 CLI 帮助快照、Buffer 类型和发行探针 JSON 报告路径冲突，已修并复验。未运行付费模型、原生托管降级矩阵、写页门禁或额外多 Host 压测；未重启运行中的本机 daemon，未发布 npm。

### Round 118 — Dogfooding：同机收集、路由排障与恢复边界

- **接手。** 查分支同步和运行版本，不把源码 HEAD 等同于已部署版本。本轮台账只读；最后一次复读为 23 条开放、0 errors、201×W278。配套归档仍缺，由维护者恢复并保留指针。源码协议 7 / schema 12。
- **#332 保持部分解决，生产未启用。** 隔离测试开启能力时，同机共享正文的显式 `any` 等已确认接收者到已记录的 deadline；未确认者在宽限期结束后跳过。已测 CLI 两份终答、TLS heartbeat-first、重启后的部分跳过与待回放裁决。生产 daemon 不广告也不接纳该标记，旧行为保持不变。独立评审发现，排空也挡不住旧二进制对已关闭 Order 补入被拒的迟到终答。按[计划的发布门槛](../superpowers/plans/2026-12-12-cafe-local-collection.md)设计旧写者拒绝与安全回退，再用已安装新旧实包验收。跨 Host、自动分片、MCP/Pi/OMP 自动协商仍待。
- **#333/#334。** #333 只登记空频道的提示和职责歧义复测。不会自动跨频道投递，不对有归属的追问或子单建议换频道。#334 给排队和模型各自有界的预算；缓存键包含有效提示词、候选与正文，不把尚未进入路由的 `waitingFor` 算作已接入。默认预算总和最多 20 秒（不计调度和降级本身）。未跑付费模型。
- **#347/#348/#293。** #347 早期崩溃缺运行证据时保留 `started` 未知，不暗示可安全重发；仍须在隔离安装目录做真实包替换、opaque launcher 和长跑复测。#348 按正文去重的实验证明会吞掉独立的报告事实，已撤回；保留同文显式补交与同类重试幂等回归。#293 现有取消回执已区分可恢复和仍需去终端关闭弹窗，不重复改文案；真实 Pi/OMP 复测和提问者可见的 headless 诊断仍开。
- **#335/#341/#344。** #335 [稳定目录身份](../superpowers/specs/2026-12-12-cafe-stable-directory-identity-design.md)、#344 [后台运行时能力边界](../superpowers/specs/2026-12-12-cafe-headless-worker-extensions-design.md) 是独立评审后修订的设计草案，不改默认。先为 #335 取物理重启及同路径替换的身份样本，再决定自动恢复；#344 先用确切 Pi/OMP 可执行文件验证工具、扩展和安装副作用。#341 继续用真实旧会话验证显式成员续接，不从目录猜成员。
- **复测与暂缓。** #364 台账已按单库备份关闭；双语 README 提醒不要热拷贝主库，doctor 不猜用户拷贝是否过期。#365 TLS-only 本地端口映射已观察到登记与重启上线，和 #381 一起保留真实 SSH/双 Host 重启验证。#380/#384/#390/#391/#336/#388 沿用已关闭范围，#389 只登记提示词。#331 按已有切片复测。#304 持久延期、#392 协调升级与旧包回滚、#386 原生安装失败恢复继续开放。#376 仍缺授权闭库快照和同期所有者证据，不动业务库或复制游标；#319 无新增 B2 证据。暂不追代码/测试行数、按正文去重或低收益写放大微调。
- **验证。** 最终全量 `npm test -- --maxWorkers=2`：378 文件、2,382 通过、2 跳过，无重试或失败。之前的一次全量撞到 #334 回归已加但修复尚未载入的窗口，不记为产品 flaky。Typecheck、Web 类型检查、离线路由 69/69、`git diff --check` 通过。Claude 插件模拟测试 6/6，验证器仍有两条测试计时器类型警告和缺图标警告。未运行发行包门禁、付费模型、现网 daemon 重启、物理重启或真实双 Host 验收，也未发布 npm。

### Round 117 — Dogfooding：团队恢复诊断、启动说明与双语术语

- **接手。** 先查 `git status --short --branch`、`git log --oneline -8`、`git rev-list --left-right --count main...origin/main`，再单独核对运行 daemon。源码仍为协议 7、schema 12。外部台账保持只读，本轮实查 25 条开放、0 errors、199×W278。由维护者恢复缺失归档，保留存档指针。
- **#335 部分解决。** 普通启动继续保留已提交的写目录身份。被跳过的恢复在本机 `team status` 和 `doctor` 中显示受影响成员和安全下一步。回环 `/api/team-rosters` 仅投影内存中的结构化原因，已重启或已撤下成员的故障提示随状态清理。未知故障仍指向本机日志，复制和 Web 团队端点没有增加原始异常。隔离 daemon 重启实换写目录，确认授权不刷新、成员不启动，核对后显式 `team sync` 才恢复并清告警。[实施计划](../superpowers/plans/2026-12-12-cafe-team-restore-diagnostics.md) 物理重启、稳定目录身份、launch hash 与原生组合故障仍未验收。
- **#341 部分解决。** Pi/OMP 的 Barista 会话使用团队 `.cafe` 却没有成员身份时，不再注册为名册名加序号。`/cafe-team <name>` 给出包含身份、名册目录和工作目录的启动命令。当前目录与成员目录相同才加 `--resume`，否则提示在成员目录开新会话。显式 Customer 保持可用。本机状态只提示与同一实际名册文件相符的旧 Pi/OMP Barista。未实现自动推断成员，需用真实 Pi/OMP 旧会话复测，并继续验证会话与 Host、名册和成员之间的长期绑定。
- **#332/#304/#392 保持开放。** 独立评审要求先完成版本协商、固定 deadline/cutoff、owner 终答准入和中断恢复，再上线保护已 ack 慢成员的结算。短期尝试把新结算应用于旧调用方，已用后续提交撤回。最终树保留 Round 116 的 CLI/MCP `collect` 入口语义，grace 行为未变。[收窄的同 Host CLI 规格](../superpowers/specs/2026-12-12-cafe-multicast-collection-design.md#first-release-and-cross-host-boundary)和[实施计划](../superpowers/plans/2026-12-12-cafe-local-collection.md)已记录。#304 的显式补交继续可用。#392 先定协调升级、旧包拒绝和安全回滚，再触及协议 8/schema 13。
- **可转交复测。** #384 本机 Root 顶栏明示角色，单机提示保持中性，CLI 快速入门把 Root 设为可选；验证真实三种 Hub 状态。#347 文案只说处理已经开始、重发前查看对话。实际原地包替换、opaque launcher 和运行时长跑仍保留。#365 临时 TCP 隧道把 TLS 端口映射到不同端口，裸 `host:port` 实测完成登记和上线，另有自动化端口发现回归。真实 SSH 及同时配置独立 HTTP/TLS 地址仍按需验。#380 从符号链接运行 `npm run typecheck` 时把三个 tsconfig 的项目路径统一至真实目录，编译仍走包公开导出。#390/#391/#336/#331/#388 沿用已有切片复测。#364 推荐按单库在线备份结项，完整 Home 和 B2 的证据另计。#389 只登记提示词。
- **验证与运行。** 最终 `npm test -- --maxWorkers=2`：376 文件，2,358 通过、2 跳过，exit 0。上一轮全量的唯一失败是 CLI 快速入门文案的快照，已对齐并全量复跑。真实路径与符号链接路径的 typecheck、Web 检查与构建、离线路由 69/69、README/术语表的 56 个仓库内链接、`git diff --check` 均通过。在同一临时 Home 验证了单机、本机 Hub、预期 Hub 不可达三种快照及新 Web 入口。重启本机服务时第一次启动返回后进程退出；确认监听和旧进程消失后再次正常启动，重复读取健康状态为 0.2.0、协议 7、schema 12、`webStale: false`。未手工修改业务库、复制游标、租约文件或系统作业定义。未跑实包发布门禁、付费模型或真实多 Host 长跑，未发布 npm。
- **升级与外部依赖。** #376 仍为 P0，缺授权闭库快照及同期所有者凭证，按 Round 115 取证规格继续。#386 预览切片可复测，失败后配置、作业及运行状态联合恢复仍待做。#319 无新增 B2 证据。#344 先分别核实 Pi/OMP 所需扩展和工具。#329/#348/#350/#353/#378 继续后排，#321/#327 继续围绕持久性、门槛与可信测试。文档覆盖 Cafe 英文、中文 README 和对应术语表，其他仓库要等明确路径。

### Round 116 — Dogfooding：在线备份、精确结果与安全恢复提示

- **接手。** 先查 `git status --short --branch`、`git log --oneline`、`git rev-list --left-right --count main...origin/main`。源码协议 7、schema 12；提交不是生产运行版本。未部署、未重启生产 daemon、未发布 npm。外部台账只读，`issuemd check` 为 0 errors、198×W278；配套归档由维护者恢复，不清指针、不重建。
- **#390/#391 可按源码复测。** `config get` 在空 Home 返回 `not_initialized`，在手写配置无存档 token 时不生成可显示的凭据：显式读取提示配置，`--reveal` 省略未设置 token。只读、不初始化，保留非法键提示、正常读取与改端口自救。HTTP、Agent `order/create`、名册发布共用有界单行校验与 `issues[]`，兼容旧 RPC 客户端；CLI 自动发现和显式目录的 schema 错误在 `--json` 中也有结构化字段，保留人读修复提示与重定位错误分类。
- **#336/#384 可复测。** `cafe thread --order` 从选定 Order 的关闭事件取 `linkedOpen`，不借用后续轮次；它是关闭 Host 的历史观察，不是实时进度或补交承诺。默认 Thread 视图补当前委派任务状态；旧 exact 回应不含字段仍可显示。单机正常状态在 Web 壳、设置健康检查、CLI doctor 保持同义；只有预期的 Hub 不可达才用离线提示，旧版信息不足为未知。不把启动 hint 当默认 Root 提升；`init` 给可选启用和复启路径，仍待实机组合复测。
- **#364 可按单库在线备份验收。** [`cafe daemon backup --to <file>`](../superpowers/specs/2026-12-12-cafe-online-backup-design.md) 只读取本机 `CAFE_HOME/cafe.db`，独立读事务固定快照，包含 WAL 中的提交。暂存副本去 WAL 模式，过版本和 `quick_check`，0600、sync 后原子创建目标，拒绝覆盖（含并发目标），不停止 daemon。Node 22.23.4、24.22.3 隔离回归含中途提交、坏源库与独立打开。只备份数据库，不含附件/配置/TLS，不替代 #319 升级前备份；生产负载与长跑未验。
- **#335/#347 保持开放。** 普通恢复和普通 `team start` 保留已承诺的写目录身份，旧 scope 不被隐式刷新。外置 grant 不匹配时给安全重授权命令；已证实改变或消失的 TUI reservation 仍须确认终端关闭再按 ID 释放。普通恢复失败显示 `failed`，细节仍在日志；原生重启后的联合恢复、稳定目录身份、`launchHash` 与 `doctor` 恢复细节待做，不凭 inode 自动授权。`doctor` 对可核实的 headless Pi/OMP 启动器、包与 Pi chunk 目录变更提示，不自动重启，不把未见工具事件当「没有副作用」，不透出原始模型错误。实际原地包替换、opaque launcher 和 `team status` 不算验收。
- **#332/#304 保持开放。** CLI/MCP 显式 `any`/`all` 与省略分别传递；回归仍证明旧 grace 会跳过已 ack 的慢目标，只有 `all` 等完整结果，未改默认结算或报告。已存在的 HTTP 幂等键重试必须保持 `collect` 字段是否存在。读[独立评审后的收集设计](../superpowers/specs/2026-12-12-cafe-multicast-collection-design.md)及[已完成的入口计划](../superpowers/plans/2026-12-12-cafe-collect-intent.md)。下一片只开版本化的同 Host 共享正文 `any`，先钉住持久 cutoff/deadline、收到凭证、终答准入和 restart/cancel；自动分片、双 Host 和显式 defer 分开验。
- **#392 保持开放，规格和计划就绪。** [设计](../superpowers/specs/2026-12-12-cafe-busy-thread-notice-design.md) / [实施计划](../superpowers/plans/2026-12-12-cafe-busy-thread-notice.md) 经独立评审后限定为精确 open Order 的 owner-auth 追加与同一活跃运行的无额外回合同步，不新建并行 turn。协议 8/schema 13 是候选，须先确定协调升级、旧包拒绝与安全回滚、Pi/OMP 验收；本轮未改协议或交付 Notice 行为。#350 的独立观察通知仍另议。
- **验证。** 最终静止源码 `npm test -- --maxWorkers=2`：376 个文件、2,351 通过、2 跳过、0 失败、exit 0；typecheck、Web 类型检查、离线路由 69/69 和 `git diff --check` 通过。首轮全量撞到 Web Settings 新测试已添加、实现尚未载入的窗口，重跑该测试通过；最终完整重跑无该失败，不把它登记为产品 flaky。未跑付费模型、发行门禁、真实多 Host 长跑或原生安装失败演练。
- **仍待人或实机证据。** #376 仍 P0：需要授权的两份已 checkpoint 闭库副本及原创建者/所有者同期材料，再按 Round 115 规格在克隆库取证。不回填生产、不动游标。#386 只登记无凭据预览，补 launchd/systemd 失败后配置、作业、运行态联合恢复；#319 B2 不新增迁移失败保库、旧包隔离或实包交接证据。#341 先证实 resume 会话与 Host/权威名册绑定，#344 需分别验证 Pi/OMP。#331/#388 原复测、#389 只提示词及 Round 114 上的真实多 Host 和长跑判据继续沿用。冻结的去重、测试压缩、低收益写侧微调不重开。

### Round 115 — Dogfooding：安装预检、路由弃权与子单关闭摘要

- **接手。** 先查 `git status --short --branch`、`git log --oneline` 和 `git rev-list --left-right --count main...origin/main`。协议 7、schema 12 不变。源码提交不是运行版本；没有动生产 Home、运行 daemon、npm 或外部台账。
- **#386 登记预览切片，保持开放。** `daemon install --dry-run` 复用真实安装的作业归属分类，无凭据地检查 Home 的本机端口，不探测 `CAFE_DAEMON` 覆盖目标，不转发 `CAFE_TOKEN`，不创建定义、配置或作业锁。拒绝 `foreign`/`unknown` 作业，以及成功回答 health 但 `homeId` 外来或缺失的 daemon；没有取得健康回执不等于证明该端口空闲，仍查作业。已有作业不再展示首次启用命令。隔离 fake manager、双端口 decoy 和 update 回归给出证据。原先失败后只回写 `mode` 的试验未合入；本轮不宣称配置、服务定义或运行态恢复。下一步按[独立评审后的恢复规格](../specs/cafe-service-install-recovery.md)先钉住真实停机、待启动与连续租约，再持证补偿普通 launchd/systemd 安装；与 #319 B2 独立计证。
- **#331 可安排复测。** 有候选时，模型显式 `abstain` 是零目标、零分配、零派送；畸形输出走明确记录的规则回退，不是偷偷选首个候选。复测两类 JSON、正常分片、显式目标、前门与通知中断恢复。只有完整的机械两分句可作为模型变体发送，否则送共享正文。协议 7 旧 Edge 仍零投递但可能保留旧不可用分类；新 Edge 应显示准确原因。未跑付费模型。#333 的负载信号、#334 的排队/缓存及 #332 的 collect 策略未改。[规格](../specs/cafe-router-abstention.md)
- **#388/#389 登记行为与提示词切片。** 摘要从已有索引取精确 parent Order 的关闭事件，能核实子单来源才显示；结构化旧答引用保留，文本不把它重引成新证据。测试两个子单跨独立 tick、父单新答、无父回复的卡片及查询计划。不是事件逐条交付，同毫秒游标、旧客户端与跨 Host 缺证据的界限见[规格](../specs/cafe-observer-digest-child-closure.md)。#389 只改提示词：编排者不把未核实的差异当事实，成员回执标注版本、快照时间和未核验项。未新增模型回合或强制跑全量；用真实团队同 brief 复测，不当作模型遵循已验收。
- **#376 保持 P0 开放。** [恢复前置证据规格](../specs/cafe-legacy-order-mutation-readiness.md)已独立评审。下一步需操作者提供并授权两份闭库、已 checkpoint 的独立副本，以及能连回历史创建者/所有者的同期证据。现有对账工具不证明同 ID 内容一致、不认证发出者，须记 source snapshot、peer 和 log identity；转交摘要去除本机路径。不改业务库、live ingest 或复制游标，不把仅有计数或空 `skipped` 当修复。
- **后续优先级。** #335 先给不可恢复原因和安全再授权/释放出口；#341 先证实 runtime 会话与 Host/权威 roster 的绑定边界，不猜 cwd。#304/#332 按已有结果规格另审 exact 跨 Host、显式 collect、延期/报告的取消和重启合同；#344 待 Pi/OMP 独立策略。#364 可复用一致备份原语，别把停机复制当在线备份。#319 不新增 B2 实包、迁移失败保库或隔离证据，接续 Round 113。冻结的低收益性能、去重与测试压缩不重开。
- **验证。** 最终源码 `npm test -- --maxWorkers=2`：374 个文件、2,305 通过、2 跳过、exit 0。typecheck、Web 类型检查、离线路由 69/69、`git diff --check` 通过。复审新增父卡水位/缺子单证据回归与假令牌探针；未跑付费模型、发布门禁、真实多机或原生安装故障验收。Node 显式启用环境代理时的回环直连未验证，也不把健康探针的无响应当作空闲证明。
- **台账转交。** #382/#387 只登记 CLI 归属保护；空 Home 配置创建是 README 现有显式行为，不能把没有跨 Home 写等同于零 health 请求/零落盘，端口自救保留。#351/#379/#383/#385 可复测；#356/#374 只登记测试取证；#336/#342/#347/#362/#368/#381/#384 按 Round 114 保留运行版本、实机显示、真实多 Host 与长跑判据。`issuemd check` 为 0 errors、184×W278（本地台账缺配套归档），不要改状态、重建或清空归档标记；由台账维护者恢复权威副本。

### Round 114 — Dogfooding：Home 归属、恢复证据与用户可见状态

- **接手。** 先查 `git status --short --branch` 与 `git log --oneline`，对照本节和 Round 113。协议 7、schema 12。外部 dogfooding 台账保持只读；本节提供复测与更新建议。不要把已合并的源码当作生产运行版本。
- **#382 / #387。** 统一 CLI 的隐式目标 Home 校验；初始化为空、目标外来或缺 `homeId` 时拒绝相应操作。`doctor` 也执行隐式目标校验。保留显式 `CAFE_DAEMON` 及只写本地端口来解决冲突的路径。并行请求共享进行中的校验，不跨请求长期缓存归属。该检查防止误操作，不是服务端管理认证，也不替代 #319 的隔离部署权限边界。
- **用户面。** #351 在启动时一次事务重建缺标记的频道计数；日常写入不新增扫描。#379 用实测最大值约束估计分位数。#381 已完成同步的 Root 链路断开先试原地址，拨号及握手失败仍轮转；未在真实第二台 Host 上量化恢复。#383 建单参数错误缩成一行并保留结构化校验问题；#384 区分单机、预期 Hub 不可达与旧版未知状态，未改变发现或 Root 提升。#368 匿名会话仍可提问，Pi/OMP 标明不能接单。#385 更新升级说明和维护锁规格。
- **结果与排障。** #336 CLI 只显示所跟随 Order 的历史关闭快照，不能把「关闭时还有子单」当作当前还在跑。#347 将模型失败类别而非原始提供商报错写入 Thread，已开始状态仍按原合同；运行时包新鲜度仍待。#342 允许更长的完整回执，超出篇幅在可保留时优先保留开头与完整尾答，未增加结构化裁剪元数据。#362 按 UI 重绘方法采样限量，阻塞对话框、通知和未知帧仍保留；未做现场长期日志测量。#356 旧格式夹具改为在权威 SQLite 库中构造精确证据；#374 直接停在真实 log/prior 分块而不是轮询瞬态标记。
- **#376 / #344 / #304 / #332。** [旧历史规格](../superpowers/specs/2026-12-12-cafe-legacy-history-reconciliation-design.md) 与 [离线证据计划](../superpowers/plans/2026-12-12-cafe-legacy-history-evidence.md) 先在两份关库、无 WAL/SHM/journal 旁文件的副本上运行 `node scripts/legacy-history-evidence.ts <source.db> <receiver.db> <threadId> <orderId> <peer>`。报告只比较指定 Thread/Order、缺行 ID 与源日志位置，不认证历史身份，也不代表可安全补写。 [写 worker 规格](../superpowers/specs/2026-12-12-cafe-headless-worker-extensions-design.md) 独立评审发现 OMP 不支持 Pi 的 `--no-mcp`，且默认隔离会影响内置/项目扩展；未启用新启动策略。 [结果语义规格](../superpowers/specs/2026-12-12-cafe-order-result-lifecycle-design.md) 与 [CLI 显示计划](../superpowers/plans/2026-12-12-cafe-order-closure-annotation.md) 不改变 collect 或持久 defer。下一片要验证 exact 状态跨 Host 的完整性、显式/默认收集的来源及报告的断线、取消、重启语义。
- **仍待。** #335 不能单靠保留 inode 判断跨重启仍为同一目录；优先保证恢复失败与安全重授权可诊断，独立设计稳定身份。#341 用经验证的会话绑定，不能仅凭 roster/cwd 猜成员。#386 必须对 bootstrap/enable 失败后的实际作业与配置做联合恢复。#331 合法弃权与畸形结果要分开，不改显式地址或前门策略。#348 不做基于正文相等的跨语义去重，先验是否影响报告结算/唤醒。其余冻结项沿用 v21，不追写放大细枝末节或文件行数。
- **验证与部署边界。** `npm test -- --maxWorkers=2` 最终 374 文件，2,277 通过、2 跳过、exit 0；初轮仅注释堆叠检查失败，已修。`npm run typecheck`、离线路由评测 67/67、Web 构建及 `git diff --check` 通过。固定三 Host、10,000 历史、120 单写页门禁：21,920 → 21,920 页，182.667 → 182.667 页/单（+0.00%）。不包含真实二 Host 长跑、发行包门禁或生产部署；未重启生产 daemon，未发布 npm。
- **Dogfooding 台账复测建议。** #382/#387：用正确、外来、无归属 ID、显式目标和换端口五类复测；只登记 CLI 前置校验，不登记 B2 权限隔离。#351/#379/#383/#385：可登记代码和关联测试/文档证据，复测升级前后频道汇总、指标单样本、CLI JSON 错误和遗留锁指引。#356/#374：登记修复测试取证方式，不宣称产品复制缺陷已修。#336/#342/#347/#362/#368/#381/#384：登记已交付切片，实机显示、长跑日志、运行时新鲜度和真实多 Host 用例按各条保留。#376 仍开，登记只读证据工具；#304/#332/#344 不标行为完成。
- **#319 台账建议。** 继续进行。systemd 255 原生结构化读回及歧义拒绝可登记，旧发行版未实测；B2 只登记三个控制记录跨进程断点，迁移失败保库、真实包交接未完成。续做顺序维持受控登记、管理隔离、不可变代际及持租约备份，再接一次许可、同实例就绪、激活断线和双平台旧包隔离。现有同 UID 安装不自动迁移。

### Round 113 — #319 v21：Linux 作业读回与 B2 实施边界

- **接手。** 读 [v21 收口总纲](../superpowers/specs/2026-12-11-cafe-architecture-master-plan-v21-design.md)、[B2 实施规格](../superpowers/specs/2026-12-11-cafe-v21-b2-implementation-design.md) 和 [控制记录试验计划](../superpowers/plans/2026-12-11-cafe-v21-b2-control-record.md)。用 `git status --short --branch` 和 `git log --oneline --grep '#319'` 核对现场。协议 7、schema 12。
- **部署范围。** B2 首版只覆盖有实证的隔离部署。既有同 UID 安装沿用受监督维护。Linux 与 macOS 的双平台验收仍用于 #319 总体验收。展示短滞后、Connector 迟到报告、零散去重、压缩测试、按文件大小拆分和低收益写侧优化暂缓。
- **Linux 读回。** `systemctl show` 负责有效状态、单元 ID 和来源；如系标准本地用户 manager、确切单元，`busctl --user --json=short` 读取类型化 `ExecStart` 和 `Environment`。老 busctl 明确不识别选项时尝试完整类型文本。有歧义的路径展开、未识别的定义、缺失状态及漂移拒绝；现有无会话的脱管例外还需相应的 `systemctl` 诊断及磁盘证据。systemd 255 原生临时文件作业运行真实 Cafe 源码 daemon，验证作业 PID 与 health 一致、协议 7/schema 12，带空格路径和 Home 读回精确、实际 JSON 与类型文本一致，空参数漂移拒绝、清理后明确不存在。旧版 busctl 选项错误使用合成夹具，未宣称老发行版实机验收。
- **B2 实施与试验。** 独立评审要求同时验证实际监听和同 boot 快照、写者确证退出与连续持租约、Home 外登记锚点、管理 loopback 隔离、已知 job 的待启动与状态证据，以及可信包的能力声明。补进规格，并新增测试专用跨进程试验。在 rename 前、rename 后目录同步前及同步后 ACK 前分别中止子进程，验证持有时第二个写者被拒、退出后可重取租约、接手者读回完整记录。该试验不证明断电持久性和真实包交接。
- **升级试验未晋级。** `round-113-b2-experiment` 是未发布的本地探索，含 CLI 恢复标记与 PID 检查。直接 `daemon run` 与自动拉起可绕过该 CLI 层，独立快照也没有同 boot 证明，不将这两条写入交付或验收证据。下一片先落实受控登记锚点、认证管理入口、不可变包代际和持租约 SQLite 备份，再联接一次许可、真实候选、激活回执与断线接管。需要取得双 UID 真实旧包及两个原生 manager 的故障验收。
- **验证。** 最终 `npm test` 368 文件，首跑 2,205 通过、2 跳过、1 间歇：`cli.test.ts` 的观察者描述（#296）在临时目录清理报 `ENOTEMPTY`，单文件重跑 78/78；runner exit 0，0 真实失败。typecheck 通过。原生 Linux 另外确认无持久定义的暂态作业判 `unknown`。这些检查不属于真实包 B2 验收。
- **Dogfooding 台账建议。** #319 保持进行中，外部台账只读。新增证据是 Linux 结构化读回和 B2 控制记录的隔离断点试验。B2 一次候选许可、同实例端到端就绪、激活、迁移失败保库及旧包权限隔离仍待实包验收。`log-orphan`、Connector 迟到报告、真实第二台 Host 与低收益写侧优化继续延期。

### Round 112 — #319 v20：启动临界区、macOS 完整参数读回

- **接手。** 本轮代码、测试与文档已合入本地 `main` 并推送 `origin main`，分支 `round-112-start-boundary` 保留同内容。先查 `git status --short --branch` 和 `git log --oneline --grep '#319'` 核对现场，不写死 hash。协议 7、schema 12 不变。建议下一片先用 `superpowers:brainstorming` 收敛 Linux 结构化读回方案，实现用 `superpowers:test-driven-development`，收尾用 `superpowers:verification-before-completion`；台账改动只走 `issuemd`。
- **已实现。** `startOrRunDaemon` 统一普通启动路径，在同一作业锁内读回并执行托管启动或同步调用脱管 spawn；测试在 manager 查询和 spawn 两处都尝试争用同一锁，持锁竞争时不发查询也不 spawn。释放锁后才等健康；从 spawn 到新进程领写者租约的交接不属于此证明。已加载但定义文件缺失直接拒绝脱管；Linux 仅对明确缺无标准用户会话、默认 socket 和定义均不存在的情况保留手动兼容，不给安装、卸载、retarget 或升级授权。
- **读取与实况。** macOS 只接受支持的 `node + cafe.js + daemon run` 完整向量，与磁盘 `ProgramArguments` 逐一比较；保留空参数、空格，不把结构缩进当数据。实际 `launchd` 下用唯一临时标签运行真实 Cafe 源码入口：含空格 Home、作业 PID 与 health 一致、参数漂移拒绝且零脱管回落、卸载读回缺失且租约可重取；未碰固定生产作业。在隔离 Linux 原生 manager，读回从明确缺失转为输运不可达时拒绝手动回落。合成回归覆盖 systemd 旧版及 257 的缺会话诊断；没有在原生 257 跑实包。
- **验证。** 独立评审的参数空白、systemd 257、锁测试假阳性均已处置。最终 typecheck、关联 54 项通过；`npm test` 367 文件，2,184 通过、2 跳过、exit 0；`git diff --check` 通过。原生探针与模拟测试不算 B2 故障演练。
- **下一片。** Linux 有效 `ExecStart` 尚依赖文本拆词。已用唯一暂态 unit 验证 `busctl --user --json=short` 的 D-Bus `ExecStart` 可保留带空格与空参数；先把结构化读取、旧系统支持和不可验证分支做成同一适配器，别继续补正则。然后在确认退出、持有原写者租约和目标实例匹配的基础上做 B2：一次许可、同实例就绪、回执/断线与迁移后保库。旧包隔离和真实接单仍待独立验收。不自动迁普通同 UID 安装；若要求首版必须覆盖这类安装，另定身份迁移和工作目录、凭据、自启动兼容范围。
- **Dogfooding 台账建议。** #319 保持进行中，外部台账只读。沿用 C1、A0、A1、B1a、B1b、C2 原验收。新增 macOS 完整参数归属与启动检查至 spawn 互斥的证据，不标整体作业互斥、B2 或写路径优化完成。列表/快照短滞后仍未上线；`log-orphan`、Connector 迟到报告、真实第二台 Host 和低收益细抠继续延期。

### Round 111 — #319 v20：服务作业边界接线（已随 Round 112 一起推送）

- **接手和 Git。** 本地 `main` 已包含 Round 110 证据、作业接线和评审修复；分支 `round-111-b2-jobs` 保留同内容。用 `git log --oneline main..origin/main` 与 `git status` 核对本地/远端差异，不要写死 hash。代码已推送，但未发布、未启用；协议 7、schema 12 不变。先读[作业边界计划](../superpowers/plans/2026-12-11-cafe-v20-service-job-boundary.md)和本节的未验收项。
- **已实现。** 每 OS 作业一把进程退出即释放的锁，两个 Home 共用同一作业时串行。读回结合磁盘定义与 manager 有效定义：区分缺失、归属本 Home、属于其他 Home、不可验证；核对 Home、加载来源路径、Linux `FragmentPath`/drop-in/`ExecStart`、macOS `path`/`program`。install、uninstall、start、restart、retarget、apply、rollback 接入；普通启动在明确缺失或确认属于其他 Home 时才走手动，manager 错误不冒充缺失。托管启动失败不再脱管回落；手动 restart 等 PID 更换；回退目标未启动时不报已回退。
- **停写与目标绑定。** install/update 在停写后还要求 daemon 写者租约释放，才写配置、备份或换 `current`；HTTP 静默不算停写。更新在 drain/stop/切换前核对端口上的 daemon `homeId` 属于本 Home，并把健康等待绑定同一 Home。原先禁用的 Linux unit 若在更新前正在运行，更新后显式启动但不改启用状态。卸载在 manager 仍持有作业时保留定义文件。
- **实包证据。** 最终代码在隔离 Linux 上：Home A 安装后 manager 为 loaded/active/enabled 且 FragmentPath 指向本 Home；Home B 安装被 foreign 拒绝、A 仍健康；A 卸载后文件删除且 `LoadState=not-found`；无托管作业的隔离 Home 完成首次 apply，候选以 `daemon run` 启动（不再由子进程 `daemon start` 重拿 updater 持有的作业锁），health 为协议 7 / schema 12。macOS 只做了读回单测和上一轮的临时作业探针，没有在真实账号上安装或卸载单元。
- **验证。** 本工作树相关 36 项（service/job/lease/update）、CLI 两项回归、ownership 8 项通过，typecheck 通过。最终全量 `npm test`：367 文件、2,173 通过、2 跳过、0 真实失败、0 间歇，exit 0。修复过程中发现并修掉两个真实回归：确认属于另一 Home 的作业不应阻止本 Home 手动启动；重启后必须验证 PID 更换。
- **剩余阻断／未验收。** macOS 完整参数核对与普通启动的锁隙已在 Round 112 处置；仍缺 Linux 结构化 `ExecStart`。完整 B2 候选许可、同实例就绪、激活回执竞态、迁移后停写保库均未实现；旧同用户包隔离未验证。基于这些，不宣称作业互斥整体完成，也不宣称写路径或 B2 完成；代码已推送，但未发布、未启用。
- **Dogfooding 台账建议。** #319 继续进行。登记本轮为服务作业互斥的分支实现与隔离 Linux 实包证据，不标「跨 Home 作业互斥」整体完成，也不标 B2。C1、A0、A1、B1a、B1b、C2 原验收不变；展示短滞后未上线，`log-orphan` 仍为基线间歇，Connector 迟到报告、真实第二台 Host 与低收益写侧细抠继续延期。

### Round 110 — #319 v20：双平台实包基线与候选启动审计

- **接手。** 先读 [B2 规格 §5–6](../superpowers/specs/2026-12-11-cafe-v20-b2-rollout-design.md#5-round-110-双平台实进程证据仍不是-b2-验收) 与[作业边界计划](../superpowers/plans/2026-12-11-cafe-v20-service-job-boundary.md)。先 `git status` 核对本轮本地文档改动；未提交、未推送。协议 7、schema 12 不变。
- **本轮证据。** 已有隔离 OrbStack Linux 实例能运行真实 `systemd --user`，不再受 Docker socket 阻塞。同一个新构建的 `0.2.0` tarball 在 `launchd` 和 `systemd --user` 的独立临时作业启动，核对了管理 PID、真实 health/snapshot、同 Home 第二个 daemon 被拒、作业确认停止后原租约可再拿。两个平台均观察到运行态与磁盘配置可不一致。macOS `bootout` 成功时作业仍可见；Linux 区分 `not-found`、已装未启用、配置漂移和 bus 连接失败。所有试验作业已回收，未改生产服务。
- **备份与候选。** Node 22.23.4、24.22.3 的模块级 SQLite 备份在有未 checkpoint WAL 的合成库上都可只读重开，对账通过。独立只读审计列出构造期 retention、监听/WS、Supervisor、TLS、Order 恢复效果和 Root 外呼；候选闸门不能只用 `recoveringOrders`，探测与对外接单不能混用。
- **执行顺序。** 作业计划的原生实况采样已取得；先落四状态读回、实际 job 身份锁和 install/uninstall/start/restart/retarget 调用端的整体回归，不等待部署产品范围决定。随后在临时 Home 完成一次性候选交接、激活回执/断线竞态与迁移后停写。实际平台样本和普通租约不能替代跨 Home 互斥、双 OS 身份旧包隔离或迁移故障验收。尚未实现产品代码；本轮不重复跑上轮全量。
- **需要另定／不做。** 专用运行身份如何兼容既有账号、凭据和工作目录只在准备扩大首版支持时裁决；优先只启用已证隔离的部署，不自动迁现有普通安装。A0 已有权威表，不重复写或无候选复测；继续冻结 COMMIT 重调、读 worker、纵拆、窄 JSON、频道 TEMP 和纯拆文件。短滞后仅展示获准、未上线，写向与精确读不改。
- **Dogfooding 台账建议。** #319 继续进行，外部台账只读。沿用 C1、A0、A1、B1a、B1b、C2 已交付证据。本轮只新增双平台实包启动/退出基线与源码审计；整体写优化、作业互斥、旧包隔离、B2 和迁移后失败停写均未完成。`log-orphan` 保留基线间歇记录；Connector 迟到报告、真实第二台 Host 和其他专项继续延期。

### Round 109 — #319 v20：B2 部署边界与实况探针

- **接手。** 先读 [Round 108](#round-108--319-v20home-变更互斥协议契约与升级接管边界)、[v20 §8](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v20-design.md#8-round-108-取舍与完成条件) 与 [B2 上线边界](../superpowers/specs/2026-12-11-cafe-v20-b2-rollout-design.md)。核对当前分支、工作树和 `git rev-list --left-right --count main...origin/main`；交接不是运行版本。协议 7、schema 12 不变。
- **设计取舍。** 保留现有 `launchd` label/`systemd --user` unit，按实际作业身份互斥，同一作业不随 Home 分锁。新版合作服务入口与遗留入口的 OS 权限隔离分别验收。先做受控部署证据和可独立验证的作业边界，不因隔离目录、短期 SQLite 锁或活端口宣布连续停写。候选必须按一次启动许可和同实例就绪交接；不发布简化 B2a。
- **本轮探针。** Node 24.22.3 的模块级 `node:sqlite.backup()` 在合成 WAL 源库生成可只读重开的备份，`quick_check=ok`；保留备份时 schema/已提交行，不含之后的源库写入。macOS 的唯一临时 `launchd` 作业验证了 bootstrap、运行态 PID 和 bootout 后读回不存在；未触及实际 Cafe 作业。Linux 本地 Docker 端点无 socket；未取得真实 `systemd --user` 或双 OS 主体的实包证据。
- **验证与待验收。** service/update/maintenance-lock 19/19，typecheck 通过。全量 `npm test` 首轮 365 文件，2,153 通过、2 跳过、2 失败；`v4-31-cli`（临时目录清理 `ENOTEMPTY`）与 `clarification-restart`（重启后的旧澄清断言）均在单独重跑时通过，runner 最终 exit 0、真实失败 0、间歇 2。此次没有 `log-orphan` 失败，不是修复证据。部署身份隔离、跨 Home 作业互斥、完整 B2 和迁移后失败停写仍未验收。现有生产 Home、服务、库和包未改。
- **下一片。** 作业独立评审发现 install 预先写配置及跨 Home 误关停、普通启动超时后脱管回落、切换后 retarget 失败和 Linux 启用状态等调用方问题。另一次独立核对确认候选闸门、回执置换与目录同步间的中断、手动候选激活前后不同存活契约都需实包证据。已补进规格；按[作业边界计划](../superpowers/plans/2026-12-11-cafe-v20-service-job-boundary.md)先取得 Linux 真实有效定义样本，再成套收敛调用端。没有产品实现，不将半接线的作业锁或代际启动守卫进产品。
- **Dogfooding 台账建议。** #319 保持进行中，外部台账不改。已交付证据仍按 Round 108：C1、A0、A1、B1a、B1b 四入口、C2；整体写路径优化不标完成。列表/快照短滞后获准但未上线；详情、精确 Order、权限、澄清、取消和恢复继续读已提交事实。`log-orphan` 保留基线间歇记录，Connector 迟到报告、真实第二台 Host 和其他专项继续延期。

### Round 108 — #319 v20：Home 变更互斥、协议契约与升级接管边界

- **接手。** 先读 [v20 总纲 §8](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v20-design.md#8-round-108-取舍与完成条件)，核对 `git log --oneline --grep '#319'` 和 `git rev-list --left-right --count main...origin/main`。协议 7、schema 12。C1、A0、A1 和 B1a 的原验收见下节。
- **B1b 首片。** `update apply|rollback` 与 `connector install|remove` 共用每 Home 一个 SQLite sidecar 锁。锁与 daemon 长租约独立，旧 `update.lock` 存在时报路径并保留。目标包准备和版本探针在隔离目录，Discord 自动依赖安装在独立 prefix，持锁父进程才发布。保持发布包和源码入口的正常行为，修复相对 Home 的回退探针问题。[规格](../superpowers/specs/2026-12-11-cafe-v20-b1b-b2a-maintenance-lock-design.md)
- **B2 评审决定。** 简化 B2a 方案撤回。只读健康响应无法证明选中包代际、接单准入和连续停写。若候选与普通启动共用一个简单停写开关，恢复会被自己的守卫挡住。下一片按父规格做一次启动交接和持久恢复，备份可走模块级 `node:sqlite.backup()`，先过隔离演练，再验旧同用户入口与真实 macOS/Linux job。现有 detached launcher、服务 install/uninstall 的跨 Home job 互斥，以及已迁移但未健康后的保库停写仍待交付。
- **C2。** `Methods` 收拢精确 Order 与 Host 就绪的七个既有线值，指派收件、连接关闭与超时复用 RPC 错误常量。内部能力判断用已有 `Feature`，外部未知值兼容。Connector 迟到报告按原计划延期。报告投递需要独立的持久进度和逐块去重方案。[规格](../superpowers/specs/2026-12-11-cafe-v20-c2-wire-contract-design.md)
- **实包验证。** 本轮最终构建的两个同协议包以 0.2.0 → 0.2.1 → 0.2.0 在隔离 Home 完成 apply 和手动 rollback，逐次核对 health、schema 12、订单恢复和 snapshot。另一次故障注入用真实 Connector 安装入口阻塞准备子进程：四入口同 Home 互斥，别名互斥，不同 Home 可同时写。SIGKILL 父进程后子进程继续，只写隔离区，同 inode 可重取，目标 Home 未发布目录或业务库，旧 `update.lock` 原样保留。先前源码关联验证 44 项，配置与缓存修订后相关用例 25 项，最终 typecheck 通过。
- **门禁。** 最终 `npm test`：365 文件，2,155 通过、2 跳过，无失败或重跑；typecheck 通过。`log-orphan` 仍登记为基线间歇问题。不改生产 Home，不重启生产服务，不发布 npm。未改业务写事务或索引，未重跑写页对照。
- **取舍。** 精确 Order、详情、权限、澄清、取消和恢复以已提交事实为准。展示列表/快照的短滞后已批准，仍未启用。频道汇总 TEMP、窄 JSON、读 worker、COMMIT 重调、宽行纵拆和纯文件拆分维持搁置。代码减半和热点 100× 继续按具体负载观察。
- **Dogfooding 台账建议。** #319 保持进行中。登记 C1、A0、A1、B1a 已交付，以及 B1b 四入口互斥和实包验收范围、C2 线值收敛。整体写路径优化、服务 job 互斥、旧入口隔离、B2 迁移后失败停写均未验收。真实第二台 Host 和其它专项仍延期，外部台账保持只读。

### Round 107 — #319 v20：基线合入、任务视图与写者边界

- **基线。** Round 106 的 A0 写侧证据、C1 宽限期收敛已合入并推送。协议 7 / schema 12。用 `git log --oneline --grep '#319'` 和 `git rev-list --left-right --count main...origin/main` 查当前版本关系。请勿把交接提交当作运行版本。
- **A0 / A1。** [读写证据](../superpowers/specs/2026-12-10-cafe-v20-a0-evidence.md)和 `scripts/a0-read-matrix.ts` 覆盖精确事件、替换、引用回复、授权回归、开放与澄清恢复、深页、搜索及扇出。[A1](../superpowers/specs/2026-12-10-cafe-v20-a1-task-child-evidence-design.md)单 loose 父单复用原索引与排序，合格 cap 用 `LIMIT`，其他继续原窗口查询；多父单批查询、旧轮 exact、`partial` 语义不变。正式上限下相同 1,002 行、326,553 JSON 字节，CLI VM 61,168 → 24,044。窄 JSON 的常规负载不提速，暂不采用。
- **写侧取舍。** 同一三 Host 轨迹中待澄清部分索引前后均为 21,917 WAL 帧，且未覆盖澄清密集负载，先不做。频道汇总 TEMP 离线实验少 560 帧（−2.56%），暂不承担启动重建和旧包兼容成本。用户允许几十到一百多毫秒的纯展示滞后，尚未启用。`threads` 恢复、权限、澄清和取消的同步事实不动，没有证据不改 CREATE/CLOSE 时序。未来须跑提交后投影前崩溃、删后重放和旧快照/新 WS 到达次序。
- **B。** [独立规格](../superpowers/specs/2026-12-10-cafe-v20-b-managed-update-design.md)已检查两轮。基线真实包在隔离 Home 持有 daemon 租约时，`daemon run` 被拒，Connector 仍写入授权记录。按包代际、实例和一次许可交接。生产启用须解决旧同用户入口隔离，并过 macOS/Linux 实包故障矩阵。已迁移且不可回退时停写，保留现库和备份。不要应用上一轮原型 stash。
- **B1a 已实现。** [写入口规格](../superpowers/specs/2026-12-11-cafe-v20-b1-writer-entry-design.md)经独立检查，生产 Supervisor 借用 daemon 已持租约的 Store，取消第二个业务 SQLite 连接。独立测试入口仍有自己的连接。关联 90 项通过。隔离真实 npm 包连续两次启动均只打开一个业务连接，恢复同一条已保存 Supervisor 记录并干净关闭。B1b Connector 和 updater 共用变更锁尚未实现。先实证旧 `update.lock` 过渡、包探针目标 Home、npm 等子进程是否会跨锁生命期留写，再进入 B2 托管交接。
- **验证。** 合入前 `npm test`：364 文件、2,148 通过、2 跳过，无重跑。typecheck、A1 关联 59 项、真实 HTTP 快照和详情关联 51 项、提交闸门/恢复/级联取消 28 项通过。正式 `gate:pages` 对照 21,917 → 21,917。三 Host 应力一轮，分支 188/188，基线 187/188；基线 `log-orphan` 的「第二块后断开并续修」5 秒超时，分支同例通过。不是本轮修掉该间歇失败的证据。
- **待审与未做。** 独立审查另指出 `teamRelocationPending` 单写 KV 不更新 Supervisor 缓存 epoch。该 KV 的读写原来在同一个 Supervisor Store 上，故是既有问题；普通迁移路径的后续状态表写入会失效缓存，暂未证明本轮回归。后续可单独做 KV-only 阶段变化的回归。生产没有切换包或重启服务。本轮合入不等同于部署。
- **Dogfooding 台账建议。** #319 继续。登记 C1 已合入、A0 证据、A1 单父单提速、B1a 共用连接和 B 旧 Connector 绕过 daemon 租约的实包复现。仍待：升级从备份到健康之间的旧包隔离，迁移后失败停写和保库，未来展示投影的故障等价。Connector 迟到报告、真实第二台 Host 和其他专项按原优先级延期。

### Round 106 — #319 v20：A0 写路径基线、C1 报告宽限期、B 评审后未合入

- **接手入口。** 读 [v20 总纲](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v20-design.md)、[A0 证据](../superpowers/specs/2026-12-10-cafe-v20-a0-evidence.md)、[A0 / C1 实施计划](../superpowers/plans/2026-12-10-cafe-v20-a0-c1.md)。阶段提交留在 `round-106`，本轮未达到完整交付门槛，未合入 `main`、未推送。用 `git status`、`git log --oneline --grep '#319'` 与 `git rev-list --left-right --count main...origin/main` 核对，不以交接提交的 HEAD 当作产品版本。仍是协议 7、schema 12；未重启正式 daemon、未碰生产数据。
- **用户已定。** 只面向展示的列表/快照能接受新建/关闭后几十到一百多毫秒的声明滞后；精确 Order、详情、权限、澄清、级联取消与恢复不能读滞后状态。升级已迁移、候选未健康，停写，保留当前库、WAL 和旧快照，持久化「待恢复」；禁止自动恢复旧快照或让打不开该 schema 的旧包继续服务。性能 > 技术债少 > 算法好 > 好维护 > 代码量少；100× 和代码减半不设硬门。
- **A0 证据。** 原产品两轮隔离三 Host 基线 182.667 / 182.642 页/单，均 1,400 事件、1,987 COMMIT、原样重放零错误；第二轮按 Host、按事务内容均对上 21,917 WAL 帧。创建/关闭事务分别 24.25 / 19.29 页/次，留一指标不能叠加或作可节省量。恢复仍依赖同步 open Thread 索引；`?parent=` 还用于澄清与是否取消。未改事务、schema 或读可见性。下一步先补可重复的读侧全矩阵，拿真正等价的候选验证读写工作量和「已提交、投影前崩溃」；没有证据不删索引、不重做 COMMIT。
- **C1 已提交到分支。** `stepReportGrace` 共用时钟推进、过期和重置，CLI 保留子单/澄清与取消策略，MCP 仍以任务状态和总预算判断。合同测试红→绿，两位独立代码评审无阻断项。一次 poll 只采一次当前时刻；首次观察不会因旧的两次取时跨越极短窗口而立即过期。Connector 报告仍未做，须另设计超时后报告、持久待发进度、崩溃后分块去重和旧 outbox/回退兼容。
- **B 还缺可实施的独立规格。** 总纲独立评审要求：统一可恢复的维护互斥，实际写入口及旧版能力的停写证明，按包代际/启动实例授权交接，SQLite 一致备份重开对账，同版本保留旧包，健康/恢复判定绑定同一实例。原型先写后评审；试验中的维护标记、候选仅凭版本放行、备份和切换流程不能证明上述条件，升级用例最后一轮仍有 2 个备份断言失败。原型仅留本地 stash（按 `round-106 B exploratory updater: UNSAFE, do not merge` 查），不应用到产品分支。恢复快照不是自动流程；先写 B 的测试矩阵与单独 spec，经独立评审后才开始正式实现。
- **验证与延期。** 关联 75 项、typecheck 通过；`npm test` 首轮 2,145 过、2 跳过、1 失败：`log-orphan.test.ts` 的「第二块后断开并续修」等 5 s 超时；单文件重跑 23/23，runner 最终 exit 0、真实失败 0、间歇失败 1。诊断日志另留本地 stash，未进提交。未跑真实发行包升级演练、第二台 Host 长期收敛或本机 pi/omp 安装态探针。
- **Dogfooding 台账建议。** #319 继续进行。登记 CLI/MCP 宽限期合并和 A0 写页证据，但不标记升级回退、展示投影或 Connector 报告完成。下一轮专项验收：真实包迁移失败后停写与旧快照保留、精确读/恢复不受展示滞后影响、迟到报告至少可持久重驱。真实第二台 Host 和其他 issue 的专项复测仍在架构切片之后。

### Round 105 — #319 v19：视图/Root 查询切片、即时 relay 规则、测试拆分、升级演练

- **接手入口。** 用户选定机制收敛为主，先完成小切片，再靠已证实的边界局部拆分。优先级是性能、技术债、算法、可维护性、代码量。代码减半与热点 100× 是探索目标。读 [v19 总纲](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v19-design.md) 与 [实施计划](../superpowers/plans/2026-12-10-cafe-v19-plan.md)。代码仍是协议 7、schema 12；用 `git log --oneline --grep '#319'` 与 `git rev-list --left-right --count main...origin/main` 查现场。
- **结构。** `services/thread-views.ts` 承接同步详情读、剪裁和批量任务投影，窄 `ViewDeps` 保留按 Order 的精确证据、只读 RPC 的 deadline 和本地兜底。`catchUpReports` 仍把结果绑定到原 `Peer`。在线通路的两种即时 relay 帧共享同角色判定，直连与暂存重放维持各自边界。三个 Host JSON 路由共享相同的读 body 和参数规则。`/api/metrics.ops.relayBacklog` 给出行数和最早暂存时间，health 轮询保留原负担。
- **测试。** Pi 扩展 2,120 行的套件拆成基础、会话/对话框、委派及延迟报告四个文件，共用 FakePi 和目录夹具。100 个标题逐条一致，全部通过。本机前后单次是 30.54 s/13.41 s，后者允许 4 个 worker。独立 roster 文件的发布、确认、重启匹配、owner 释放各有行为断言。
- **三 Host 演练。** 一机三 daemon，在线 Root 中转、离线直连、Root 重连后补齐及恢复中转，3 单全完成。观测到 2 个自然先到的 relay 在日志补齐后重放。最终各链路 `live`，`behind=0`、`stalled={}`，`repairMarks`、`orphanUnresolved`、`repairExpired` 和 relay backlog 均为 0。TLS 与直连另有 `direct-links`、`host-assignment-relay` 等回归。
- **真实包升级。** `cafe update` 现调用包内 `protocol-version`，并保留上一健康托管版本供回退。用 `9531295` 构建真实协议 6/schema 8，生成 5 条含已完成回复的事件。当前 CLI 拒绝不同协议的真实包。停旧 daemon 验证写者租约释放后，用协议 7 CLI 装协议 7 包，备份逐字节一致、SQLite `quick_check` 为 `ok`、原事件和正文完整、health 报 schema 由 8 到 12。另用复制的停机备份及原安装的 `operator.key` 启动旧版，确认原对话可读。两个协议 7、schema 12 真包走托管 apply，drain 后换 PID，手动回退回到旧包且健康。全程用模拟正文与隔离 home。
- **性能。** 固定三 Host、10,000 条历史、50 个 Web 订阅和 480 单。反转顺序的四次无 profiler 对照均零失败：基线 114.4–128.3 单/s、Order p99 150.25–193.52 ms；本轮 122.7–128.2 单/s、p99 149.82–153.40 ms。第一次 profiler 的 COMMIT 时间差是主要波动，不能归因于本轮。快照每臂只有 9 次；不作生产 p99 结论。最终写页归因 `events INSERT` 44.7%、`threads INSERT` 18.8%、FTS insert 9.6%；先核对主要索引的实用性和持久写入数，不凭墙钟波动重做 COMMIT 调度。
- **代码审查收口与升级的下一步。** 终审发现手动回退会漏停机库 schema、同版本重装会覆盖迁移前备份、失败履历能遮住旧状态的上一版本。已补真实 SQLite schema 校验和不覆写备份、仅提示兼容备份、从旧履历跳过失败及同版本记录。自动失败回退仍需用磁盘 schema、目标 home 身份和写者租约证明可启动；重点核对服务管理器可能自动拉起写者、已经迁移但尚未健康，以及两个互斥入口。生产跨协议仍按发布指引协调全部 Host 与客户端。
- **门禁。** 终审修改后 `npm test`：364 个文件、2,145 过、2 跳过、0 失败；typecheck 通过。复制压力测试分支和基线各 3 轮、每轮 33 文件/188 用例，均 0 失败。确定性写页 182.642 → 182.642 页/单（+0.00%）；routing 67/67，authority drill 11/11。`gate:release` 唯一失败仍是本机已安装 pi/omp 的只读探针未生成 `runtime-probe.json`（ENOENT，Round 104 同项）；其余打包冒烟通过，未发布 npm 包。
- **下一切片。** 继续核对 CLI/MCP 报告等待的精确时限和取消规则，再定可提取部分。实时和恢复已经共用 Order reducer，直接重拆会重复工作。复制日志、事件依赖、relay 待证据、指派 witness 各有职责；在决定任何合并前先钉住证据、提交和目标语义。部署后的真实第二台 Host 链路、慢链路和长期积压仍需现场观察；同机演练已经自动完成。
- **Dogfooding 台账建议。** #319 继续进行。登记升级器协议探测和回退目标两处修复，证据是 `tests/update.test.ts` 和真实包演练。回归优先覆盖已托管的同协议升级与回退、两 Host 的 relay backlog 回零。其它 issue 的复测继续排在架构切片之后。

### Round 104 — #319 v18：运维度量 → 写路径性能批（schema v9–v11）→ 协议 7（Root 中转 relay 只带引用 + 按 Host 批量，schema v12）→ 测试 worker 下限；**已合并 main 并推送**

- **状态快照（接手先核对，不要照抄 HEAD）：** 代码到 **协议 7、schema 12**。用 `cafe daemon status` 看 `schema: v12 (migrated from v8 …)`，用 `git log --oneline --grep "v18"` 找本轮提交；handoff 自身提交会改 HEAD。**所有 Host、CLI/Connector、TUI 会话（pi/omp/Claude Code）与 Web 标签页必须一起升级**：协议严格相等，旧客户端会被 `protocol_mismatch` 拒绝。直连（Root 离线）仍用带正文的 `order/relay`，不受影响。
- **用户拍板（本轮）：** ① Root 星型中转继续保留，性能真跟不上再讨论；② 方案 B（度量与热点优先，结构跟着切片走）；③ 协议 7 **本轮就做**；④ 每阶段一笔 commit，全部做完 local merge 到 main 并一次性推送 `origin main`；⑤ 卡住且必须等人的事项记录后继续。
- **阅读顺序：** [v18 总纲](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v18-design.md)（§5 评审处置、§6 as built 与实测）→ 本节。
- **结果（全部在 main）：**
  1. **运维度量（§3.A）**：`ops-metrics.ts`（COMMIT 延迟直方图、RSS/heap、`statfs` 磁盘与 `cafe.db`/WAL 大小、`pending_events` backlog、按路由的 HTTP 延迟）。`/api/health.ops` 是廉价半份，`/api/metrics.ops` 是全量。测试 `ops-metrics.test.ts`。
  2. **删无读者索引 `threads_closed_activity`（schema v9）**：`gate:pages` **−1.65%**。
  3. **`history()` 走单一 partial 索引（schema v10）**：5,000 条回复的 Thread 上 **111.9 ms → 0.29 ms（386×）**。索引谓词覆盖创建/替换/已接受答案/最终答案/最终覆盖，查询逐字重复谓词；等价性由 `history-index.test.ts` 对通用谓词钉住。该提交单独 +2.70% 写页（有意用写页换读），**累积 vs Round 103 为 +0.32%**，在 +1% 门槛内。
  4. **append seq/origin 位置缓存（§3.B.3）**：两次 `MAX` 查找改为按 Thread/(Thread,origin) 缓存并自增；`dropQueued`、`lostWholeTransaction`、`importPage`、`deleteThreads`、`renumberLog` 全部失效；relay 位置会抬高水位。页数不变，纯 CPU。
  5. **contentless FTS（schema v11）**：FTS 表不再存第二份正文，`search_meta` 存 rowid→事件映射，命中文本按 event_id join `events` 取；删除走侧表 rowid。`gate:pages` **−0.67%**。v11 重置两个回填标记并把 `searchRowid` 设到当前末尾，旧 Thread 由既有有界 backfill 重建，第一次搜索不会同步索引全量。
  6. **Web 长对话缓冲上限 2,000（§3.B.4）**：只裁尾部、保留 `loadOlderEvents` 的最旧一端，并显示截断提示。测试 `web-detail-bounded.test.ts`。
  7. **结构小批（§3.B.5/§3.B.6）**：`isOpenStatus` 迁到无 zod 的 `@cafe/protocol/status`（Web/CLI/pi 共用）；`eventColumns` 的 Set 提升；HTTP 视图类型移到 `@cafe/protocol/views`，daemon 的 `snapshotView()`/`thread()` 用同一类型，字段改名会在 typecheck 报错。
  8. **协议 7（§3.F）**：Root 中转 relay 改 `order/relay-ref`，**每 Host 一帧**，只带 creation/assignment 的 event id、目标自己的 `body/history`（仅当 `forTarget` 改过）、以及 owner/host 身份；收端从本地日志行重建证明并 `verifyRelayProof`。**直连保留完整正文**（评审 CRITICAL：直连无日志，正文是唯一载体）。证明未到时进 `pending_relays`（schema v12，上限 20k，fail-closed），证明提交后由 `replayPendingRelays` 重放；Root 重放时重新分发，子侧本地投递。测试 `relay-ref.test.ts`（一 Host 一帧、无正文副本、两端都收到）、`pending-relays.test.ts`。实现中由全量测试抓出两个缺陷并已修（`b047c8b`）：① 重放时的「发送方必须是属主」检查只适用于 Root，子 Host 从 Root 收帧，套用同一检查会把每次 Root→子重放都丢掉（`clarification-direct`/`causal-reorder` 抓到）；② 改用 `notifyBatched` 想把日志帧排在 relay-ref 前面会让帧卡在提交门里（e2e 超时），已回退为 `notify`，由 `pending_relays` 的等待与重放覆盖「relay-ref 抢在日志之前」这一常态。等待中的目标与 `pending_events` 同用 7 天上限过期（`pendingRelays.expire`，保留期扫描时执行）。
  9. **测试基础设施（§3.E.1）**：worker 下限从固定 2 改为随核数缩放（负载高时不至于掉到 2 个 worker），仍按项目上限裁剪；`CAFE_TEST_WORKERS` 为唯一覆盖项。
  10. **续做（同轮）：§3.D 部分**：Root/子两侧 5 对 roster/agent push handler 收敛为 `bindRosterRelay`（`81316e1`）；`Conversation.tsx` 最后一处内联 open-status 谓词改走 `@cafe/protocol/status`（`6e093f9`）。**§3.E 部分**：`unicast-deadline` 三处脚本 sleep 5 s → 0.8/2 s，该文件 15.5 s → 2.4 s。
- **独立评审**（`ecc:architect`，只读对码）：3 CRITICAL、6 IMPORTANT、3 MINOR。三个 CRITICAL 都属实并已处置：① 一律 reference-only 会破坏直连投递；② 每目标 `body/history` 无法从创建事件重算；③ contentless FTS 的 schema 号与 v10 冲突且命中文本需要 `events`。处置见 spec §5.1。
- **门禁：** typecheck（三个 tsconfig）；`npm test` 全量：**0 real failures**（2 条偶发在单跑时通过并记入 `tests/.flaky.jsonl`：`log-orphan` 的 5 s 等待、`pending-relays` 的编辑中竞态）；`routing:eval` 67/67；`gate:pages` 累积 **+0.32%**（门槛 +1%）；`test:stress` 3 轮（`--base f44eca8 --force`，33 文件 / 188 用例）：**两边 0 real failure**；`log-orphan` 一条在分支上 1/3 偶发、单跑 3/3 通过，低于门槛并记入 `.flaky.jsonl`；`npm run check --workspace @cafe/web` + `build:web`；`gate:release`：full suite / stress / page gate / routing eval / authority drill 全部 ok；唯一失败是 release smoke 里「read-only probe against the installed pi/omp」——本机安装环境的 ENOENT（与 Round 102 记录的同一问题，main 上也失败），包本身的其他 smoke（cafe serve、MCP、connector、session-host、codex barista、headless pi）全部通过。
- **本机现场（Round 104）：** daemon 已用新代码重启：第一次启动 `cafe daemon status` 显示 `schema: v12 (migrated from v8 …)`，之后重启显示 `schema: v12`；`/api/health.protocolVersion` = 7，`replication.links` 为空（单 Host）；`/api/metrics.ops` 有 COMMIT 延迟/内存/磁盘。**其他 Host 与 TUI/Web 仍待升级**；旧 TUI 会话会被拒绝，重开即可。
- **等用户/下一轮（需人）：**
  1. **多 Host 协议 7 升级**：所有 Host 与 TUI/Web 一起升级（握手严格相等）；README 有步骤。
  2. **多 Host 现场观察**：`/api/health.replication.links` 的 `stalled`、`repairing`、`orphanUnresolved`、`repairExpired` 长期应为 0/空；协议 7 的 relay-ref 在真实多机上的待重放计数也应长期为 0（`/api/metrics.ops` 没直接给，日志里搜 `pending relay`）。
  3. **`cafe update` 升级演练**：真实停写 + 备份 + 回滚；本轮改了 schema（v8→v12），发布前务必跑一次。
- **下一轮工作（不需要人，按优先级）：**
  1. **§3.D 结构切片（剩余）**：`ViewDeps` 查询/视图整块抽取（V 簇 369 行，先枚举签名）、relay 授权判定 3 份收敛、有界 Root RPC + 本地兜底 4 份收敛、`server.ts` 的 `route({schema, handler})`（−150~250 行，风险中高）。5 对 roster handler 已在 `81316e1` 收敛。
  2. **§3.E 测试（剩余）**：拆 `pi-extension.test.ts`（2,120 行/100 用例/11.9 s 硬 sleep）、roster 单面文件合并、`useCleanup`/`tempDir` 统一；`findLastEvent` 已删除（其测试改用 `readMatchingEvents`）。`unicast-deadline` 已缩到 2.4 s。
  3. **COMMIT 热路径**：seq/origin 缓存后重新 `perf-p99 --profile`，看 `INSERT INTO events`/`INSERT INTO threads`/search 的份额；再决定是否值得动提交方式（历史结论：跨回调合并更慢）。
  4. **relay-ref 的直接链路批量**：直连仍是每目标一帧完整正文；可评估「直连也按 Host 批量」但不做引用（无日志）。
- **行为变化（需知悉）：**
  - 协议 7 / schema 12：旧 CLI、Connector、TUI 会话打不开新库，也不会和新 daemon 握手；
  - 升级后旧 Thread 的搜索由后台回填逐步恢复，期间 `cafe search` 可能只命中新 Thread；
  - `/api/health` 增加 `ops`（commit/memory/disk/backlog），`/api/metrics` 增加 `ops.http`；
  - `history()` 读的是同一批行（含协议 6 的已接受答案引用），行为不变、速度快约两个数量级。
- **Dogfooding 台账建议（纯文本）：** Round 98–103 节的建议仍待转交。本轮新增：
  - 行为变化（Round 104）：协议 7 / schema 12，所有 Host 与客户端要一起升级。复测：升级后 `cafe daemon status` 显示 `schema: v12`，`/api/health.protocolVersion` 为 7，`/api/metrics.ops` 有数值。
  - 新问题（建议登记并标为已修，Round 104）：长对话里每次追问都要重新扫 Thread 历史（5,000 条回复约 112 ms），追问越多越慢。证据：`tests/history-index.test.ts`。复测：在很长的对话里连续追问，回复延迟不应随历史线性增长。
  - 新问题（建议登记并标为已修，Round 104）：Web 打开一个很长的对话后，每个新事件都会重建全部事件 id 集合，页面越开越卡。证据：`tests/web-detail-bounded.test.ts`。复测：打开长对话并持续接收事件，内存与主线程占用应有界。

### Round 103 — #319 v17：删除原因（手动删除是终局）→ 已接受答案只带引用（协议 6）→ 删 `events_totals`（写页 −6.04%）→ 升级前备份与 schema 感知回滚 → 路由一次 TeamView / `isOpenStatus` → 测试夹具收敛（已合并到 main 并推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** 本轮在分支 `r103` 上分多个提交完成，评审后合并到 main 并推送（用户本轮一次性授权推送）。代码到 **协议 6、schema 8**；本机 daemon 已用新代码重启到 v8（见下面「本机现场」），**其他 Host、CLI/Connector、TUI 会话（pi/omp/Claude Code）与 Web 标签页都要一起升级或重启**。`git log --oneline -1` 会显示 handoff 自身的提交，不要用文档里的 sha 判断代码状态；用 `cafe daemon status` 看 `schema: v8`，用 `git log --oneline --grep "v17"` 找本轮提交。
- **用户拍板（本轮）：** ① 产品形态 **C（半自动）**：版本协商、显式迁移状态、可观测性、资源上限、切换前回退按产品化设计；跨代升级允许一次停写 + 人工确认；零接触自动升级不是卖点；② 本轮尽量多做，遇到必须等人的事记录后继续；③ 级联全部完成后再 local merge 到 main，允许本轮推送 origin main。
- **阅读顺序：** [v17 总纲](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v17-design.md)（§3 设计、§9.1 评审处置、§10 as built）→ [v16 合订本](../superpowers/specs/2026-12-09-cafe-log-shipping-v16-design.md)（协议 5 的背景）→ 本节。
- **结果（全部在 main）：**
  1. **手动删除是终局（schema v7）**：`deleted_threads` 增加 `reason`（`retention`/`manual`）与 `orders`。保留期裁剪仍可修复回完整历史（本地省空间）；手动删除对删除时存在的 Order 的行一律拒绝（与到达时间无关），`log/prior` 修复历史也带不回来，保留期扫描永不裁剪手动墓碑。第二次删除不会覆盖（`manual` 粘性、Order 集合并集）。测试 `tests/log-tombstone-reason.test.ts`（8 条）。
  2. **已接受答案只带引用（L10b，协议 6）**：`order.final-accepted` 线上与库里只有 `{agentId, assignmentId, replyEventId}`；`Store.hydrate`/`hydrateAll`（每 200 个 id 一条 `IN`）在所有 events 读取入口与被 daemon 写路径交给视图前填充正文与附件；旧行（带 `text`）原样可读。证据检查 `matchesAcceptedReply` 只在决策声明了 `text`/`attachments` 时才逐字比较，所以带附件的答案不再被误拒。测试 `tests/final-accepted-reference.test.ts`（4 条）、`tests/assignment-evidence.test.ts`（4 条）。
  3. **删除派生表 `events_totals` 及每事件触发器（schema v8）**：确定性写页 **−6.04%**（193.8 → 182.1 pages/Order），只服务 `/api/metrics` 的两个值，改为按需聚合。同批 `listByParticipant` `IN`→`EXISTS`（10k Threads 55.9 → 1.8 ms，`query-plans` 钉住计划）。`gate:pages` 通过。
  4. **产品化缺口（形态 C）**：`cafe update apply` 在停写、旧 schema 仍在盘时复制 `cafe.db`(+WAL/SHM) 到 `backups/<version>-pre-update/` 并记录；`rollback` 在目标发行版撑不住当前 schema 时拒绝并打印备份路径（新命令 `cafe schema-version`）；`/api/health` 增加 `schema {version, from, target, migrated}`，`cafe daemon status` 打印它；README 增加协议 6/schema 8 手册与如实的回滚步骤。测试 `update` 新增一条，`versions` 断言 `health.schema`。
  5. **结构**：`explicitDecision` 一次 `TeamView`（原每请求重建最多 7 次）；`isOpenStatus` 收敛 daemon/mirrors/protocol 的 9 处手写谓词。
  6. **测试夹具**：`direct-links` 改用共享 `restartableRoot`；TLS leaf 读取并入 `tls-helpers` 并删除零引用 `caAgent`；SSE 慢读者突刺 96→8 帧。B2（CLI runner 合并）推迟，理由写在 spec §3.G。
- **独立评审**（`ecc:architect`，只读对码）：2 CRITICAL、1 IMPORTANT、5 MINOR，全部修复（`77bac62`）。两个 CRITICAL 都属实：① 重建后的 Thread 再删会覆盖手动墓碑，旧历史经 `log/prior` 复活；② 带附件的最终答案在证据检查上被误判 `bad_assignment`，回答在对端消失。处置见 spec §9.1。
- **本机现场（Round 103，已做）：** 停机备份 `~/.cafe/backups/round-103-stopped-20261210-010235/`（`cafe.db` + WAL + SHM），daemon 用新代码启动，`cafe daemon status` 显示 `schema: v8 (migrated from v6 on this start)`；`/api/health` 的 `schema {version:8, from:6, migrated:true}`、`protocolVersion: 6`、`replication.links` 为空（单 Host）；`/api/metrics` 按需聚合正常（60 Threads / 520 events）；快照与旧行的最终回答正常显示。
- **门禁：** typecheck；全量 `npm test`（唯一失败是 CLI 命令树快照没有新命令 `schema-version`，已更新）；`routing:eval` 67/67；`gate:pages` **−6.04%**（门槛 +1%）；web check + build；`npm run test:stress` 3 轮（32 文件 × 分支/基线）：**两边都 0 失败**。`test:release` 未跑（本轮没改打包路径，但改了 schema，发布前应补一次）。
- **等用户/下一轮（需人）：**
  1. **真实多 Host 现场观察**（Round 102 遗留）：`/api/health` 的 `replication.links` 中 `stalled`、`repairing`、`orphanUnresolved`、`repairExpired` 长期应为 0/空；异常按 v16 spec §11 排查。本机只有一个 Host，读不到。
  2. **`cafe update` 升级演练**：需要用户在自己的机器上做一次真实停写 + 备份 + 回滚（本轮已把路径与拒绝逻辑写好并单测，但没在真实 Home 上演练）。
  3. **`test:release`**：本轮没改打包路径，但改了 schema；发布前补一次（`npm run gate:release`），不需要人参与。
  4. **多 Host 协议 6 升级**：所有 Host 与 TUI/Web 必须一起升级（握手要求协议严格相等）；README 有步骤。
- **下一轮工作（不需要人）：**
  1. **relay 只带引用**：直连仍是 live-only、无顺序保证，需要「投递等待证据」设计（与 `pending_events` 同机制）；同时消掉广播 relay 证明的 N² 体积。
  2. **`daemon.ts` 切片**：先抽查询/视图（`ViewDeps`），再抽投递/等待表；名册切片顺带消掉路由里剩余的 roster 重建；事件入口（COMMIT 所在）最后。
  3. **运维指标**：磁盘水位、提交延迟直方图、积压年龄、WAL 大小（需要采样器，另立小 spec）。
  4. 实测数据驱动的 COMMIT 优化：确定性门禁显示 `INSERT INTO events` 42%、`INSERT INTO threads` 20%、`search_index` 14%；下一步先量 Thread 行重写（v17 §3.D 已说明不做提交合并放大）。
- **行为变化（需知悉）：**
  - 协议 6 / schema 8：旧 CLI、Connector、TUI 会话都打不开新库，也不会和新 daemon 握手；
  - 手动删除的对话不再被别的 Host 的活动修复回来（这是本轮的用户决定）；删除之后新建的 Order 照常只显示新内容；
  - `cafe update rollback` 在库已被迁移后拒绝启动旧版本，并打印备份路径 —— 这正是「回滚不是随时可做」的如实行为。
- **Dogfooding 台账建议（纯文本）：** Round 98–102 节的建议仍待转交。本轮新增：
  - 新问题（建议登记并标为已修，Round 103）：删除（Web/CLI）一段对话后，别的 Host 上迟到的回复或报告会把它连同删除前的全部历史修复回来。证据：`tests/log-tombstone-reason.test.ts`「a person's delete refuses a row of an Order that existed then however late it arrives」。复测：删掉一段对话，再让另一台机器上的成员对它追问/回复，删除的内容不应回来；之后新建的 Order 只显示新内容。
  - 新问题（建议登记并标为已修，Round 103）：成员用带附件的最终回答完成任务时，在别的 Host 上这条回答曾会消失（证据检查误判）。证据：`tests/assignment-evidence.test.ts`「accepts a protocol-6 decision naming an answer that carries attachments」。复测：让成员用 `cafe reply --attach` 回复，所有 Host 都应看到同一条回答与附件。
  - 行为变化（Round 103）：协议 6 / schema 8，CLI、Connector、TUI 会话要和 daemon 一起升级。复测：升级后 `cafe daemon status` 显示 `schema: v8`，`/api/health` 的 `replication.links` 各计数为 0/空。

### Round 102 — #319：重启后恢复投递改为「路由就绪即投递」（不再等 30 秒）→ deadline/进程存活检查单一权威 → 测试合并 → v16 第二阶段 spec 收敛到 0 CRITICAL（rev.9）并实现完毕、全部门禁通过；**应用户要求已合并到 main 并推送**（早于 spec §9 第 0 步的多 Host 现场观察）

- **状态快照（接手先核对，不要照抄 HEAD）：** round-102 的内容已以 merge 提交并入 main 并推送（用户授权本轮推送）。v16 第二阶段（分支 `v16-stage2`，24 个提交）**应用户要求（「否则 tester 无法测试」）已并入 main 并推送**，现场观察改为上线后进行。daemon 已用 main 代码重启到**协议 5、schema v6**（重启前已停机备份 `~/.cafe`，见 `~/.cafe/backups/round-102-stopped-*`）：所有 Host、CLI/Connector、TUI 会话（pi/omp/Claude Code）与 Web 标签页都要升级/重启。工作树只剩主检出；agent 工作树都已删除（`v16-stage2` 分支保留）。
- **用户拍板（本轮）：** ① 恢复投递按「投递是 reducer 状态 + 事件触发」做，不做「30 秒改 0」；② 不值得做的事不做（清单见下，已转测试者）；③ 授权本轮推送 origin main；④ prompt 库分析写到 `~/code/skills/orca/orca_archived_files/prompt-library-review-20261209.md`（给 Orca 的 agent 看）。
- **阅读顺序：** [恢复投递 spec](../superpowers/specs/2026-12-09-cafe-recovery-delivery-design.md)（rev.3）→ [v16 spec](../superpowers/specs/2026-12-09-cafe-log-shipping-v16-design.md)（rev.9；§19–§21 是第二阶段三轮评审的处置，覆盖正文旧说法）→ [第二阶段计划](../superpowers/plans/2026-12-09-v16-stage2-plan.md) → 本节。
- **结果（已在 main）：**
  1. **恢复投递**（spec 两轮评审 → rev.3 0 CRITICAL，代码评审 0 CRITICAL，4 条跟进已修）：`OrderState.sent`（`dispatch-verified` 或日志里本指派的 `order.delivered` 才算送出，按指派匹配、不按 Host）；`armFromState` 返回 `{dispatch, ack, heartbeat}`，只有已送出的目标有 ack 租约；恢复时未送出的目标进等待表 `awaitingRoute`（无计时器），由注册表 delta（`setImmediate`，在注册应答之后）、`remoteRoutesFresh`（Root 恒真；子 Host 在 Root 快照、Root 不可达、无 Root 可拨时置真）、学到直连 URL 唤醒；有 fallback 候选的未送出目标给一次重连窗口后以 "recipient unavailable after restart" 失败换人，没有候选就等到 deadline；升级回答不再每 30 秒轮询；接收 Host 对同一指派不重复交给非 durable Agent。删掉 `resumeReplacementDispatch`、`needsDispatch`、从未赋值的 `uncertainAssignments`。测试 `tests/recovery-delivery.test.ts`（7 条，修前全失败），`escalate`/`followup-recovery` 两个用例去掉了 `SHORT`。
  2. **客户端既有竞态**：注册应答与 `order/deliver` 在同一次 socket 读里到达时（`ws` 同一 tick 连发两帧，中间不跑微任务），新进程的 durable 客户端还没有 `record`，把 Order 当非 durable，ack 被拒。修法：有队列的客户端在 `record` 未知时按 durable 处理（`client.ts`）。
  3. **单一权威**：`routeDeadlines`（order-core）取代 4 处手抄的 deadline 计算（已经漂移：notice 的硬上限 live 有、重放没有；替换 Order 忽略 idle 与硬上限）；`processAlive`（`@cafe/protocol/local-daemon`）取代 4 份 `kill(pid,0)`。
  4. **测试合并**：TLS 续签/SAN 两个文件并入邻居、两个 backfill 文件合并，−50 行、测试数不变；扫描认为重复的另外 3 组核对后不是重复（各测不同路径），保留。
- **结果（在 `v16-stage2`，未合并）：** v16 第二阶段（协议 5、schema v6）按计划 6 步实现，每步后独立代码评审（0 CRITICAL / 0 HIGH，MEDIUM/LOW 已修）：schema v6（`log_received`、`thread_repairs`、`log_epochs.hi`，删 `origin_seq_max`）；`log/page`、`log/append`、`log/prior`；接收方持有位置、按模式分键、代数 `gen`；孤儿永不越过 + `log/prior` 修复与持久标记；本机起源恢复；发布路径不再发落盘事件；删除拉补路径（`replication.ts` 整个文件等，packages −802 行）；按链路的健康指标；README「Upgrading to protocol 5」。对 main：packages +2344/−891，tests +2992/−706（新增的 `log-*` 测试较多）。
  - 门禁（全部在该分支上跑）：typecheck；全量 354 文件 / 2,113 条，唯一失败是两处叠放的文档注释，已修；**写页门槛 −5.71%**（每 Order 页数 205.5 → 193.7）；多 Host 压测 3 轮：分支只多出 1 次 `replication-cursor`「idempotent」失败，查明是测试竞态（明文子 Host 也转发别的 origin 的行，Root 先从 pc2 拿到全部事件时对 pc1 的位置可能还是 0），已改为等待位置；`routing:eval` 67/67；`authority-drill` 11/11；web build。`test:release` 有 1 项「read-only probe against the installed pi/omp」失败，main 上同样失败，是本机安装环境问题，不是回归。
- **门禁（main 部分）：** typecheck；全量 343 文件 / 2,031 条：1 条文档注释卫生（已修）、1 条 `collect-all` 偶发（300 ms 真实 deadline、负载 75，单独重跑与 4 路并行都通过，记入 `tests/.flaky.jsonl`）。
- **等用户/下一轮：**
  1. **v16 第二阶段的现场观察**（已合并，观察改为上线后做；必须等人）：spec §9 第 0 步要求在运行第一阶段代码的 Root 上、连续 ≥7 天、有真实多 Host 负载（`replication.fanout.registryOnly > 0`）时 `registryAssignedNoRow = 0`。本机只有一个 Host（读到 0/0，不能证明回填没漏）。第二阶段已删掉该计数器，所以观察只能改看第二阶段的按链路健康（`/api/health` 的 `replication.links`：`stalled`、`repairing`、`orphan_unresolved`、`repair_expired` 应长期为 0/空）；发现异常按 spec §11 排查。
  2. **手动删除的对话不应被修复回来（agent 建议，待用户确认后下一轮实现）**：用户问「手动删除的话，是不是不应该修复之前的会话内容？」。建议：**区分删除原因**，墓碑记 `reason`（`retention` | `manual`，schema v7 一级迁移，`deleted_threads` 加一列）。
     - 保留期裁剪（`retention`）：保持现状，别的 Host 有新活动时经 `log/prior` 修复回完整历史（裁剪只是本机省空间，不是不要这段对话）。
     - 手动删除（`manual`）：① 不发 `log/prior`、`prior` 不绕过墓碑；② 属于删除前就存在的 Order 的行一律 `tombstoned` 拒收并计数；③ 删除之后新建的 Order（`order.created` 晚于删除）照常建 Thread，只带删除后的内容，新工作不丢、不用人干预；④ 手动墓碑不随暂存期过期（每个手动删除一行，量小），否则过期后迟到的旧行又会把对话带回来。
     - 理由：手动删除表达的是「这段内容我不要了」（隐私、整洁），修复回来等于违背用户操作；裁剪表达的是「本机不必存」，修复是对的。用默认行为区分两种意图，不加开关。手动删除只允许在创建它的 Host（或 Root、已搁置的副本）上做（`deleteThread`），所以「删除后又有新活动」主要是迟到的旧回复/汇报，按②拒收正是用户想要的；若别的 Host 继续发起新 Order，按③只显示新内容。
     - 现状（未改）：两种删除行为相同，都会修复回完整历史；`log-orphan` 测试中有用例记录这一行为，实现时改为按 `reason` 分两个用例。
  3. **第二阶段的常量**：`N_POS`、每 16 页落盘、`PRIOR_HOOK_BUDGET` 是初值，`perf-p99` 实测 5 ms 一页真实扫描行数后再定。
  4. 下一步（第二阶段之后）：L10b（`final-accepted` 只带引用）与 relay 只带本目标指派；然后按功能切片拆 `daemon.ts`（本轮的等待表就是一个可抽出的投递模块）；写入 COMMIT 成本先做「每单事件数 × 每事件写入」审计再定。
  5. 建议（来自 prompt 库分析，见 Orca 归档文件）：给 cafe 加 `CLAUDE.md` 承载长期规则；本 handoff 已 4000+ 行，建议按 Orca Rule 13 压缩（§5 只留最近 2–3 轮）。
- **不值得做（用户同意不做，已转测试者）：** 合并 `delivered`/`acked`；Identity/Teams 整体服务化；最后 5 个测试文件迁共享夹具；把「全局 100×」当验收线（改为固定负载矩阵里按热路径定目标）；L11 读移出主线程（实测不做）；Thread 行拆分（+2.9% 页，不做）；索引裁剪（−4.6% < 5%，不做）；#261 频道列表按内容更新排序（保持现状）；`taskReported` 同毫秒误判（Round 97 已修，可关）。
- **行为变化（需知悉）：**
  - 重启后，未送出的 Order 在收件人重新注册时立即投递（毫秒级），不再等 30 秒；收件人不回来时：有候选则一个 ack 窗口后换人，没有候选则等到 deadline（以前是 30 秒后「no ack」失败）。
  - 升级回答在收件人离线期间不再每 30 秒重试，收件人上线即重投。
- **Dogfooding 台账建议（纯文本）：** Round 98–101 节的建议仍待转交。本轮新增：
  - 新问题（建议登记并标为已修，Round 102）：daemon 重启后，正在投递中的 Order（含替换后的 Order、已记录的升级回答）要等约 30 秒才重新投递；某些从未送出的 Order 会在 30 秒后以 "no ack" 失败。证据：`tests/recovery-delivery.test.ts`、`tests/followup-recovery.test.ts`「delivers a committed replacement after a restart before dispatch」。复测：给成员派单后立刻 `cafe daemon stop && cafe daemon start`，成员重连后 1 秒内收到。
  - 新问题（建议登记并标为已修，Round 102）：新启动的 pi/omp 会话（带持久队列）注册后立刻收到的 Order，偶尔 ack 被拒、Order 失败。证据：`tests/recovery-delivery.test.ts`「a fresh durable client … queues and acks the recovered Order on a Root」（修前稳定失败）。复测：重启 daemon 后立刻重开一个持有待办 Order 的 TUI 成员，Order 正常完成。
  - 建议关闭（已修，Round 97）：`taskReported` 同毫秒把已结束的委派误判为「等待汇报」。证据：`packages/protocol/src/index.ts` 的 `taskReported` 按 `closedChildren`/`finalReplyChildren` 事件顺序判断。

### Round 101 — #319 v16：第一阶段（存储层，schema v5，协议 4）落地 → Agent ID 绑定签发 Host → 拉取翻页死循环修复 → 附件下载期间的确认计时修复 → 测试基础设施（分级运行、确定性写页门槛、默认时序放宽、重任务锁、按负载定并发、偶发失败记录、压测对比基线）（已合并到 main 并推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** 本轮内容都已合并进 main 并推送，`main...origin/main` 应为 `0 0`；用户授权本轮推送。daemon 已重启到 **schema v5**，`/api/health` 有新的 `replication` 对象（各计数应为 0）。协议仍是 4，TUI 不用重启。有两个 agent 工作树被已结束的进程锁着（`worktree-agent-a07e…`、`worktree-agent-ab45…`），内容已合并，可以删除。
- **用户拍板（本轮）：** ① L10 第一阶段先快速复核再实现；② Agent 换 Host 不做迁移事件：用户问「这操作人会做吗？」，查代码后结论是没有这个功能，正确做法是把 Agent ID 绑定到签发它的 Host；③ 频道列表排序不改；④ 授权推送；⑤ 测试基础设施方案（见下），并要求考虑资源占用、少跑全量。
- **阅读顺序：** [测试基础设施方案](../superpowers/specs/2026-12-09-cafe-test-infra-plan.md) → [v16 spec](../superpowers/specs/2026-12-09-cafe-log-shipping-v16-design.md)（rev.6；§18 是实现说明）→ 本节。
- **测试规矩（以后每轮照做）：**
  - 开发中：`npm run test:changed`（只跑与 diff 相关的测试）；
  - 合并进 main 前：`npm test` 一次，只由主会话跑，subagent 不跑全量；失败的文件会自动单独重跑，偶发失败记入 `tests/.flaky.jsonl`；
  - 动了复制或存储层时：`npm run test:stress`（和基线交错，只报分支多出的失败）与 `npm run gate:pages`（确定性，单次约 5 秒）；
  - 发布前：`npm run gate:release`。
  - 重任务自动排队（`scripts/heavy-lock.mjs`），worker 数按负载自动定。
- **结果：**
  1. **v16 第一阶段**：spec 又经三次专项评审（rev.4 → rev.6，最后一次 0 CRITICAL），然后按 §9 分 6 步实现：纪元化的 rowid 与 `log_epochs`、提交日志、Root 写 `thread_hosts`（含回填和 `threadHostsComplete`）、类型化的应用结果（`orphanEvents` 删除，孤儿不再进 `seen`）、按时间门控的墓碑与 `rejectedWhileAbsent`、只有 daemon 迁到 v5。
     - 门槛：确定性写页 **+0.94%**（1% 以内）；`thread_hosts_host_since` 索引第一阶段没人读，已挪到 v6。
     - 压测：与第一阶段之前的 main 交错 2 轮，没有多出的失败。
  2. **Agent ID 绑定签发 Host**：只有本 Host 存了 proof 的 ID 才能续用；否则发新 ID，并返回 `resumeRefused: "not_issued_here"`，客户端立即采用新 ID，不再重试一分钟。所以第二阶段不需要 Agent 迁移机制。
  3. **拉取翻页死循环（既有缺陷）**：同一 origin 落后超过一页（500 条）时，`pullThread` 永远重取第一页。已修，测试 `tests/replication-paging.test.ts`。
  4. **附件下载期间确认超时（既有产品缺陷）**：Root 的确认计时在目标 Host 下载附件时照样走，大文件或慢链路超过 30 秒就以 "no ack" 失败。现在每个远端附件给 30 秒余量。
  5. **测试基础设施 T1–T6**：
     - T1：`scripts/pages-gate.ts`，单进程、计数完全可复现，CPU 2 秒，原来是 47 秒乘十来次；
     - T2：`FAST` 默认 ack 8 秒、心跳 2 秒，`SHORT` 只给测计时器的测试用；跨 Host 测试在负载 95–158 下 100% 通过（原 98.81%）；撤掉了十几处逐文件放宽；
     - T3–T6：见上面的测试规矩；
     - 另外：`restartableRoot` 重启时丢弃旧的连接池（修复同端口 ECONNRESET），最后 5 个重启测试已迁过去。
- **门禁：** typecheck；全量（新 runner）345 个文件 / 2,020 条全部通过（负载 98，271 秒；本轮只在合并进 main 前跑）；`routing:eval` 67/67；`authority-drill` 11/11；web build；写页门槛与压测见结果 1。
- **等用户/下一轮：**
  1. **v16 第二阶段**（协议 5，schema v6）：spec 还需一次 0 CRITICAL 的评审才能动手。第一阶段的 `fanout.registryOnly` / `registryAssignedNoRow` 计数可以用来确认回填有没有漏。
  2. **重启后的恢复要等 30 秒（T2 查出）：** `resumeReplacementDispatch`（daemon.ts ~4975）和重启后恢复的升级回答，只在确认计时到期才重新投递。建议改成恢复时立即投递；属于产品行为，下一轮实现。
  3. 旧项：Identity/Teams 服务化。
- **行为变化（需知悉）：**
  - schema v5：旧版 cafe（含 CLI、Connector）打不开，需和 daemon 一起升级；
  - 从未在本 Host 签发过的 Agent ID 不再被接受，会换成新 ID；
  - 附件较多或较大的跨 Host Order 不再因下载慢而 "no ack"。
- **Dogfooding 台账建议（纯文本）：** Round 98–100 节的建议仍待转交。本轮新增：
  - 新问题（建议登记并标为已修，Round 101）：跨 Host 的 Order 附件较大或链路较慢时，Order 以 "no ack" 失败，而对方其实已经收到。证据：`tests/attachments.test.ts` 中 "the owner's ack lease waits for the target Host to pull the attachment"。复测：从另一台机器给成员发带大附件的消息，应正常完成。
  - 新问题（建议登记并标为已修，Round 101）：一台 Host 长时间离线后，如果某个对话落后超过 500 条事件，补齐会卡死并持续占 CPU。证据：`tests/replication-paging.test.ts`。复测：子 Host 离线期间在同一对话里产生上千条事件，重连后应在几秒内补齐。
  - 备注（行为变化，Round 101）：schema v5，CLI 和 Connector 要和 daemon 一起升级。复测：升级后 `cafe daemon status` 正常，`/api/health` 的 `replication` 各计数为 0。

### Round 100 — #319 v16：L10 spec 四次评审（第一阶段仍差 1 个 CRITICAL，已写进 rev.4 处置）→ schema 4（一次性启动修复进迁移阶梯）→ 孤儿事件重投修复 → 活动时间只前进 → 测试改用共享 harness → Thread 行拆分与索引裁剪实测不做（已合并到 main 并推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** 本轮以一个 merge 提交并入 main，之后只有 spec rev.4 与本 handoff 的文档提交；用户授权本轮推送，`git rev-list --left-right --count main...origin/main` 应为 `0 0`。已合并的分支 round-97/98/99/100 与所有 agent 工作树已删除（用户同意「删已合并分支」，以后每轮合并后照此清理）。daemon 已用新代码重启：协议仍是 4（TUI 不必重启），`PRAGMA user_version` = 4，kv `startupRepairs` 已删，`/api/health` 的 `upgradeRepairFailed` = 0；重启前先停 daemon 再备份到 `~/.cafe/backups/round-100-stopped-<时间>/`。
- **用户拍板（本轮）：** ① 授权本轮推送；② L10 由我按「整体最优」定：并处置 + 再评审，评审同时比较其它复制模型；③ COMMIT 下一步先写设计 + 离线量页；④ 删除已合并分支。
- **阅读顺序：** [v16 spec](../superpowers/specs/2026-12-09-cafe-log-shipping-v16-design.md)（rev.4；§13–§15 是第三、四次评审与第一阶段增量评审的处置）→ [Thread 行拆分](../superpowers/specs/2026-12-09-cafe-thread-row-split-design.md) → [索引裁剪](../superpowers/specs/2026-12-09-cafe-index-pruning.md) → 本节。
- **结果：**
  1. **L10（v16）**：把 v15 §9/§9.2 并进正文并加「备选模型」比较（A 日志传送 / B 按 Thread 版本向量 / C L10-lite 加补丁），推荐 A。评审轨迹：第三次 2 CRITICAL（墓碑误拒删除后的新事件；`log/page` 不带日志身份）→ rev.2；第四次：第一阶段 0、第二阶段 2 CRITICAL（纪元无历史；发送端视界过滤丢行）→ rev.3（`log_epochs` 表、去掉发送端过滤、按时间门控的墓碑、惰性开纪元、EPOCH=2^32、只有持租约的 daemon 迁到 v5、pending 过期）；对 rev.3 的第一阶段增量评审又出 **1 CRITICAL**（删除后重建的 Thread 永远「落后」，协议 4 每 2 秒重拉）→ rev.4 已写处置（用墓碑给 `origin_seq_max` 播种、`advance` 条件改为「Thread 本地存在」）。**没有写任何 L10 代码**；第一阶段 = schema v5、协议 4；第二阶段 = schema v6、协议 5。
  2. **schema 4**：`finalReplyAt`/`finalReport` 两个一次性修复从 `recover()` 搬进迁移阶梯（`Store.schemaV4`），旧 kv 标记已完成的不再跑、标记随之删除。单行修不了只跳过并计数（`/api/health` 的 `upgradeRepairFailed`），只有 SQL 语句失败才回滚整个阶梯、版本留在 3。daemon.ts −107 行。
  3. **孤儿事件重投（既有缺陷，v16 作者发现）**：在 Thread 建立前到达的事件被记成「已见」，Thread 建立后重投被当重复丢弃（明文链路必现）。修法：标成孤儿的 id 在 Thread 出现后放行（`orphanEvents`，上限 10k）。这是过渡补丁，v16 第一阶段用「不进 seen」替换。测试 `tests/orphan-event-redelivery.test.ts`。未修：拉取时多 origin 按事件时间排序，时钟偏差可让回复排在创建前，游标越过后不再重投——只有 v16 能根治。
  4. **活动时间只前进（既有缺陷，第四次评审 I7）**：迟到的旧事件把 `lastActivityAt`/`contentActivityAt` 拉回旧时间，可能让 Thread 被提前清理。改为取最大值。测试 `tests/activity-monotonic.test.ts`（修前在断言处失败）。
  5. **测试 harness**：`tests/harness/pair.ts` 从「无人使用」变成在同一 home 上重启 Root 的标准做法；25 个测试文件改用 `rootChild()`/`restartableRoot()`，tests 净 −49 行，测试数不变。5 个重启测试没迁：同端口重启后 Node 连接池会复用死连接（ECONNRESET），见 pair.ts 注释。
  6. **删掉无调用者的 `listOpen`**（全表扫创建索引；恢复走 `openPage`）。
  7. **COMMIT 写页（不做）**：Thread 行拆分实测 **+2.9%** 页（页数跟 Thread 触碰的 b-tree 数走，不跟行宽；WITHOUT ROWID 大行溢出），列表读约慢 2.3 倍。索引裁剪：不伤热读路径的最佳组合 −4.6%，低于 5% 门槛。唯一较大的一项（合并两个频道活动索引，−2.9%）要把频道列表改按「内容更新时间」排序，属于产品决定，见「等用户」。新脚本 `scripts/pages-scenarios.ts`（`--plans`、`--indexes`），录制在 scratchpad `rec/`（会被清理）。
- **门禁：** typecheck（三个 tsconfig）；全量 334 文件 / 1,973 条：第一次（负载 ~60）1,970 过、2 跳过；合并 activity 修复后再跑一次，2 条失败（`v4-31-cli`、`replication-cursor` 的 idle 用例），当时负载冲到 80，两个文件单独连跑 3 次全过，判为负载偶发；`routing:eval` 67/67；`authority-drill` 11/11；web build；**多 Host 压测**（负载 ~20）：7 个复制/多 Host 文件 × 4 并发 × 3 轮 = 12/12 通过。注意 zsh 不按空格拆未加引号的变量，压测脚本要用数组 `"${F[@]}"`。
- **等用户/下一轮：**
  1. **L10 第一阶段**：rev.4 处置未经独立复核。建议下一轮先派一次只看 §15 改动的快速评审，0 CRITICAL 就实现第一阶段（schema v5，协议 4），并按 +1% 页门槛实测。
  2. **第二阶段的 Agent 迁移**（rev.3 开放点）：第二阶段的帧和分页用不到 `registry`。倾向加一个持久的 `agent.relocated` 事件；需在第二阶段评审前定。
  3. **频道列表排序**（产品决定）：改按「最后内容更新」排序可省 2.9% 写页（合并两个索引），但心跳等只续租的活动不再把对话顶到前面（#261 的决定）。默认不改。
  4. 旧项：Identity/Teams 服务化；5 个同端口重启测试的 ECONNRESET（可让 harness 的 fetch 关 keep-alive）。
- **行为变化（需知悉）：** 库升到 schema 4 后 Round 99 的 cafe 会拒绝打开；单行修复失败不再阻止启动。活动时间不再因迟到的旧事件回退。
- **Dogfooding 台账建议（纯文本）：** Round 98、99 节的建议仍待转交。本轮新增：
  - 新问题（建议登记并标为已修，Round 100）：明文多 Host 下，先于 Thread 创建到达的回复在 Thread 建立后重投会被当成重复丢弃，Root 上永久缺这条回复。证据：`tests/orphan-event-redelivery.test.ts`（修前 5 条事件只到 4 条）。复测：子 Host 与 Root 断开期间完成一单，重连后 Root 上该对话的回复完整。
  - 新问题（建议登记并标为已修，Round 100）：迟到的旧事件会把对话的「最后活动时间」拉回过去，列表排序跳动，开了保留期时可能被提前清理。证据：`tests/activity-monotonic.test.ts`。复测：重连补齐旧事件后，对话在列表中的位置与时间不倒退。
  - 备注（行为变化，Round 100）：schema 4；旧版 cafe 打不开升级后的库。复测：升级后 `cafe daemon status` 正常、`/api/health` 中 `upgradeRepairFailed` 为 0。

### Round 99 — #319 v15：L10 完整版两轮评审未收敛（停在 spec）→ Web 渲染测试 → 共享信封夹具 → schema 3（状态索引改为部分索引，写页 −4%）（已合并到 main；Round 100 开头推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** 本轮以一个 merge 提交并入本地 main，之后只有本 handoff 的文档提交；**本轮没有推送授权**，`main` 领先 `origin/main`（推送等用户决定）。分支 `round-99` 与两个 agent 工作树分支（`worktree-agent-*`，内容已并入）保留，可删。daemon 已用新代码重启：**协议仍是 4**（本轮没有断代，TUI 不必为本轮重启），`PRAGMA user_version` = 3；重启前先停 daemon 再备份 `~/.cafe/cafe.db` 到 `~/.cafe/backups/round-99-stopped-<时间>/`。
- **用户拍板（本轮）：** ① L10 完整版本轮做、允许协议 5，**前提是 spec 评审收敛**；② 多 Host 压测等负载 < 40 再跑；③ Web 测试加 `@testing-library/react` + `happy-dom`（仅开发依赖）改成渲染测试。
- **阅读顺序：** [v15 spec](../superpowers/specs/2026-12-09-cafe-log-shipping-v15-design.md)（§2 设计，**§9 与 §9.2 评审处置优先于 §2**）→ 本节。
- **结果：**
  1. **L10 完整版停在 spec（按 ①）。** 第一轮独立评审 4 CRITICAL / 10 IMPORTANT / 7 MINOR（实时帧按发布而非按日志组帧会越过未发出的行；明文 Root 失去跨 origin 因果序；发送方断电重用 rowid；引导时间窗丢数据）。处置写入 §9 后同一评审者复审：C4、I2–I6、I8–I10 收敛，但**处置本身又带出 4 个 CRITICAL**（缓存与组帧时机冲突；明文暂存做不到；全量扫描会挤爆暂存表；关停标记在 NORMAL 下不持久），处置已写进 §9.2。没有写任何 L10 代码，协议仍是 4。
  2. **Web 渲染测试**：9 个按源码正则断言的测试改成 `tests/web-*.test.tsx` 渲染测试（每文件 `// @vitest-environment happy-dom`，共享 `tests/web-dom.tsx`；`vitest.config.ts` 收 `.tsx` 并设 `jsx: automatic`；新 `tsconfig.web-tests.json` 并入 `npm run typecheck`）。66 条通过，9 处变异检查都失败。顺带修了侧栏成员行「链接里嵌链接」的非法 HTML（菜单里的「查看对话」改为按钮）。
  3. **共享信封夹具**：`tests/fixtures/envelopes.ts`（`order`/`envelope`/`threadMeta`/常用事件体），25 个测试文件改用它，tests 净 −74 行，测试数前后相同。
  4. **schema 3**：`threads_status_created_id` 在每次状态迁移时移动、占全部写页 4.3%；换成 `threads_failed_created`、`threads_cancelled_created` 两个部分索引（SQLite 只在查询含有索引自身的 WHERE 项时用部分索引，所以是每状态一个、查询里写字面量）；开放状态加 `terminal = 0` 走 `threads_open_created`；`done` 走创建索引。离线回放（480 单录制）：19.93 → 19.13 页/提交（−4.0%）。`tests/query-plans.test.ts` 用不匹配的绑定值看计划（SQLite 可能按绑定值选计划，会掩盖只对某个值成立的写法）。
  5. **COMMIT 成本的测绘**（同一录制）：`INSERT INTO events` 40% 的帧、`INSERT INTO threads` 30%、`UPDATE threads … meta` 13.5%、`thread_participants` 7.3%、`search_index` 6.8%；threads 表其余索引合计约 15%（两个 channel 活动索引各 3.1%、`threads_open_created` 2.7%、两个创建索引各 2.1%、`threads_closed_activity` 2.0%）。剩下的都是读路径在用的索引，再减要改读模型（例如 Thread 行拆成不可变头 + 小的可变状态行），需要设计。
- **门禁：** typecheck（三个 tsconfig）；全量 332 文件 / 1,968 条：1 条稳定失败，是 Round 98 新加的 `roster-publish-ack` 测试本身的问题（它在测试辅助函数已删掉的 home 上重启 Root），已改为测试自己持有 home，单独重跑 2/2 通过；其余 1,965 通过、2 跳过（外部负载约 100）；`routing:eval` 67/67；`authority-drill` 11/11；web build。本轮没有改复制与多 Host 路径，所以没跑多 Host 压测（外部负载整轮 80–150）。
- **等用户/下一轮：**
  1. **L10 完整版**：先把 v15 §9/§9.2 的处置并进 §2 正文（明文改为子 Host 送全部行、`deleted_threads` 墓碑、启动时 FULL 同步写干净标记与 rowid 跳跃、缓存待加入列表、日志帧排在闸门队尾、行表随 savepoint 截断、`lag()` 部分索引改谓词），再派**第三次**独立评审；0 CRITICAL 才实现，先做存储层并单独评审。仍需协议 5。
  2. **COMMIT 成本下一步**：Thread 行拆分（不可变头 + 可变状态）的设计与离线页数对比；或把写者移出主线程。
  3. 旧项照旧：一次性启动修复收进迁移阶梯；`tests/harness/pair.ts` 去留；Identity/Teams 服务化。
  4. 未迁到共享夹具的测试（各有原因，见 Round 99 提交 `test: shared envelope fixtures` 的说明）：order-wait-contract、journal-mirror、search-catchup、startup-scan、store-activity，以及内联写信封的 discord-connector 等。
- **行为变化（需知悉）：** 库升到 schema 3 后，Round 98 的 cafe 打开它会被拒绝（「newer than this cafe」）；协议不变。
- **Dogfooding 台账建议（纯文本）：** Round 98 节里的建议仍待转交（5 条待登记为已修、4 条备注）。本轮新增：
  - 新问题（建议登记并标为已修，Round 99）：Web 侧栏成员行的「⋯」菜单里，「查看对话」是嵌在成员行链接里的另一个链接（非法 HTML，浏览器可能把点击算到外层）。证据：`tests/web-nav-agent-link.test.tsx`。复测：侧栏点成员行的 ⋯ → 查看对话，应跳到该成员的对话列表，菜单关闭。
  - 备注（行为变化，Round 99）：数据库升到 schema 3，回退到 Round 98 的 cafe 会拒绝打开 cafe.db。复测：升级后 `cafe daemon status` 正常；`cafe threads --status failed` 与升级前结果相同。

### Round 98 — #319 v14：删严格 relay 与 roster CAS → 迁移阶梯 → 初次指派随创建/路由事件 → 协议 4（Host 一提交一帧）→ 游标并入 applied（已合并到 main 并推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** 本轮以一个 merge 提交并入 main，之后只有本 handoff 的文档提交；`git rev-list --left-right --count main...origin/main` 应为 `0 0`。分支 `round-98` 保留（内容已在 main，可删）。A/B 用的基线工作树在 scratchpad，已移除；没有其它工作树。daemon 已用新代码重启：health ok、**协议 4**、`PRAGMA user_version` = 2、`replication_cursor` 已删；重启前**先停 daemon** 再把 `~/.cafe/cafe.db` 备份到 `~/.cafe/backups/round-98-stopped-<时间>/`。headless 成员 dev、mon、orch、rev 已重新注册；**TUI 会话 cafe#1、issuemd#1、orca#1 不在线：协议 4 要求每个 pi/omp/Claude Code 会话重启一次**；Web 标签页也要刷新。
- **阅读顺序：** [v14 总纲](../superpowers/specs/2026-12-09-cafe-architecture-master-plan-v14-design.md)（§1 测绘，§9 评审处置（优先于 §3），§3.C′/§3.C″ L10 的本轮范围与下一轮设计，§10 as built 与实测）→ [Round 98 账本](../superpowers/plans/2026-12-09-round-98-execution.md)。路线总纲「当前状态」已更新到 Round 98。
- **用户拍板（本轮）：** 严格 relay 与 roster CAS 按建议删除（把唯一有价值的保证并进默认路径）；允许协议 4 断代；spec 独立评审通过后直接实现；做完合并并推送；台账只给建议。
- **新的不变量（改动前必读）：**
  1. **路由与初次指派的载体**：同步可知的路由（escalation、follow-up、`to:`、广播、团队前门、`needsHuman`、澄清回答）只写一条带 `decision`/`deadlineAt`/`assignments` 的 `order.created`；要等路由器的先写 `order.created`（保留「路由中」窗口、`thread_busy`、取消），路由后写带 `assignments` 的 `order.routed`。之后的指派仍是 `order.assigned`。读者一律用 `@cafe/protocol` 的 `eventRoute(event)` / `eventAssignments(event)`，不要再各自枚举事件类型；旧日志的三条事件照常可读。
  2. **创建顺序**：tracking 先建，再写创建事件（reducer 从事件取路由，暂存事件的重放也作用在它上面）；创建写失败要撤销 tracking、恢复内存里的 Thread、`ownerDelivery.remove` 掉为它写的私有记录（`carryRoute().discard`）。
  3. **恢复**：`armFromState` 只对 `order.replaced` 走 `needsDispatch`；带指派的 created/routed 与旧的 created + assigned 一样走 `armAck`（不要按日志形状改恢复语义）。
  4. **Host 推送**：`Peer.notifyBatched(Methods.threadEvents, json)`，同一事件循环轮次内的条目合成一帧 `thread/events{events}`；任何其它帧先冲掉批；出站闸门照常拦。接收方 `onHostEvents` 逐个应用，单个失败只记日志。Customer/UI/SSE 帧不变。
  5. **复制位置**：`origin_seq_max.applied` 是唯一位置（已到达：无空洞持有，或消费后合法跳过；只有跳过的 origin 是 `max_seq = 0` 的行）。`advance` 一条语句、只在前进时写；`position()`/`reachedOf()` 读它。不要再加独立的游标表。
  6. **schema 阶梯**：`store.ts` 的 `SCHEMA_VERSION`（当前 2）与 `schemaV1/V2`；新变化加一级函数，不改旧级；各级与版本号同一 `BEGIN IMMEDIATE`、拿锁后重读；库版本高于程序时拒绝打开。测试里模拟旧库要 `PRAGMA user_version = 0`（或对应版本）。
  7. **roster 发布**：子 Host `request(team/upsert)`，Root 回答它持有的 revision；只有 ≥ 发出的 revision 才算已发布；Root 断开时清空确认表；`team sync`/`start`/`relocate` 的回答先有界等待在途发布。
  8. Round 93–97 的不变量照旧。
- **结果：**
  - **写入**（`perf-p99 --pages`，480 单 / 3 Host，与 main 交错 2 对）：写语句 −19%，COMMIT −19%，事件行 −26%，Thread 行 UPDATE −22%，写页 −3% / −7%（剩下的页主要是每事件的索引与 Thread 行）。
  - **吞吐/延迟**：负载约 35 的一对：吞吐 77.2 对 58.0 单/秒（+33%），往返 p50 125 对 184 ms（−32%）；负载 85–118 的一对噪声过大，不下结论。
  - **L11 量过、不做**：读只占主线程忙碌时间约 2%；`commitGroup` 37%、SQLite `run`（以 COMMIT 为主）自身 43%。读延迟是排在 COMMIT 后面，worker 消不掉。下一个杠杆是 COMMIT 本身。
  - **删除**：严格 relay（`assignment/preflight`、`assignment/relay`、`relayMode`、`assignmentRelayFixture`、保留功能名）、roster CAS（`RosterCas`、`team/rosterAck`、`team/rosterState`、`planRosterAck`、`rosterCursor`、`TeamRecord.roster*`、kv `teamRosterCas`/`rosterRootIds`）、`replication_cursor` 表、`rootSupports`、4 个测试文件。
  - **代码量**（对上一轮 main）：packages +480/−821（净 −341），tests +298/−712（净 −414）。第一次两边都净减少。
  - **门禁**：typecheck；全量 332 文件 / 约 1,965 条，每次 2–5 条随负载变化的偶发（单独重跑及与 main 同条件交错均通过）；`routing:eval` 67/67；`authority-drill` 11/11；web check + build；`test:release` 19/19。多 Host 压测在外部负载 60–100 下分支 7/12、main 6/12，失败用例和失败方式两边相同；负载 70–80 时单文件交错 5/5 对 5/5。
  - **评审**：spec 独立评审 4 CRITICAL / 10 IMPORTANT / 4 MINOR 全采纳（L10 因此收窄为 L10-lite）；代码评审 0 CRITICAL / 0 IMPORTANT / 5 MINOR，#1–#4 已修，#5 随下一轮。
- **等用户/下一轮：**
  1. **重启 TUI 会话**：cafe#1、issuemd#1、orca#1（协议 4），并刷新 Web 标签页。
  2. **L10 完整版**（v14 §3.C″）：接收方持有位置并与事件同组提交、单调日志位置（rowid 地板）、持久的 `thread_hosts` 相关性、go-back-N、永久失败越过并计数、live 事件无位置、直连 live-only、首帧带 origins 摘要、空洞跨周期才拉。**先按 §9 #1–#11、#17 写设计、派独立评审再实现**；做完才能删 dirty/askAhead/hint/位置交换，并做 L10b（`final-accepted` 只带引用）与 relay 只带引用（顺带消掉广播 relay 证明的 N² 体积）。
  3. **COMMIT 成本**：每提交约 20 页；先用 `perf-p99 --pages-save` + `scripts/sql-pages.ts compare` 离线比较 Thread 行（`meta` 整行重写）与事件索引的方案，再考虑把写者整个移出主线程。
  4. 一次性启动修复（`backfillFinalReport(s)` 等）：可以收进迁移阶梯的一级，按版本跑一次而不是每次启动判断 kv。
  5. 测试整理：31 个测试文件手写信封构造器 → 一个 `tests/fixtures/envelopes.ts`；`tests/harness/pair.ts` 去留；9 个按源码正则断言的 Web 测试改渲染测试。
  6. Identity/Teams 服务化：依赖数仍超标，未动。
- **行为变化（需知悉）：**
  - 协议 4：所有 Host、pi/omp/Claude Code 会话、Web 标签页要一起升级/重启；README「Upgrading to protocol 4」。
  - 同步可知路由的 Order 不再有单独的 `order.routed`/`order.assigned`，路由信息在 `order.created` 里。`cafe tail --type order.routed` 看不到这类 Order 的路由，要看 `order.created`（帮助文字已改）。
  - 子 Host 的 `team sync`/`team start`/`team relocate` 现在在 Root 确认后报告 published；以前在生产上总是报 publication pending。
  - 库升到 schema 2 后，旧版本 cafe 打开它会被拒绝（「newer than this cafe」）。
- **建议技能：** 改复制先跑 `tests/replication-lost-push.test.ts`；写入对比用 `perf-p99 --pages` 与 main 交错、全量 480 单（`--quick` 只有 60 单，页数不稳）；判断读/写热点用 `perf-p99 --profile=<file>` 后按函数名算包含时间（本轮的脚本思路见 spec §10.2）；多 Host 压测前看 `uptime`，外部负载 > 60 时结论只能是「两边同样失败」。A/B 基线工作树要自己 `npm install`。
- **Dogfooding 台账建议（纯文本，便于转给测试者）：**
  - 新问题（建议登记并标为已修，Round 96 修）：给两个及以上成员广播并等齐回答后，不带 `to:` 追问，本该提示选择回答者，实际只发给先回答的人（最后一个回答与关单同毫秒被漏掉）。证据：`tests/turn-responders.test.ts`；`team-sessions`「routes to: <team>」压测 2/18 失败 → 18/18。复测：广播给两个成员、两人都答完后不带 `to:` 追问，应收到 ambiguous_address 并列出两人。
  - 新问题（建议登记并标为已修，Round 97）：Discord Connector 会把尚待 owner 接受或已被 operator 覆盖的回复发到频道，并漏掉 operator 的覆盖答复。证据：`tests/discord-connector.test.ts`「posts the accepted and overridden answers」。复测：TLS 跨 Host 提问并在 Web 上覆盖答复，Discord 只出现被接受的终答与覆盖答复。
  - 新问题（建议登记并标为已修，Round 97）：`cafe ask` 等待期间 daemon 重启，命令以「unknown」退出 1。证据：`tests/cli-follow.test.ts`「resumes with after=」。复测：`cafe ask` 等待时 `cafe daemon restart`，命令应继续并打印最终回答。
  - 新问题（建议登记并标为已修，Round 97）：pi/omp 会话提问后与 daemon 断线重连，普通提问（非 collect all）收不到回答，`wait:true` 一直等到超时。证据：`tests/pi-extension.test.ts`「recovers a plain ask's answer after reconnecting」。复测：提问后重启 daemon，回答应仍送达会话且只出现一次。
  - 备注（Round 96 行为变化）：`~/.cafe` 下的 baristas/teams/team-sync 等状态文件已并入 `cafe.db`，原文件改名 `*.migrated`，手工编辑不再生效。复测：`ls ~/.cafe/*.migrated` 能看到；重启 daemon 后团队成员与 barista 列表不变。
  - 备注（Round 96 待观察，Round 97 已修）：委派了子任务的单，前门在子任务结束的同一毫秒作答时显示「等待汇报」——已改为按事件顺序判断（`tests/task-reported-order.test.ts`）。复测：委派后前门立即作答，任务状态应为「完成」。
  - 备注（行为变化）：协议已升到 4（Round 97 为 3）。所有 Host、pi/omp/Claude Code 会话、Web 标签页需升级/重启；旧会话会被拒绝（protocol_mismatch）。复测：未重启的旧会话连接时看到 protocol_mismatch 与升级步骤；重启后正常。
  - 新问题（建议登记并标为已修，Round 98）：子 Host 上 `cafe team sync` / `team start` / `team relocate` 在 Root 在线时也总是报「Root publication pending」。证据：`tests/roster-publish-ack.test.ts`。复测：子 Host 连着 Root 时 `cafe team sync`，输出不再带 publication pending；断开 Root 时带，重连后 Root 的团队列表出现新成员。
  - 备注（行为变化，Round 98）：路由在创建时就能确定的单（`to:`、追问、广播、团队前门、澄清回答）不再有单独的 routed/assigned 事件，`cafe tail --type order.routed` 看不到它们的路由，改看 `order.created`。复测：`cafe tail --type order.created` 后 `cafe ask --to <成员>`，应看到带路由说明的一行。
  - 本轮未处理既有台账条目。

### Round 97 — #319 v13：复制空闲 + 丢推送补回 + 拉取鉴权 → 协议 3 → 心跳不写盘 → 客户端共用一个 Order 跟随器（已合并到 main 并推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** 本轮以一个 merge 提交并入 main，之后只有本 handoff 的文档提交；`git rev-list --left-right --count main...origin/main` 应为 `0 0`。分支 `round-97` 保留（内容已在 main，可删）。没有其它工作树（A/B 用的基线工作树在 scratchpad，已移除）。daemon 已用新代码重启：health ok、**协议 3**，迁移标记 `originAppliedBuilt`、`participantsPruned` 都已写入，`origin_seq_max` 46 行，无滞后。重启前停 daemon 后把 `~/.cafe/cafe.db*` 备份到 `~/.cafe/backups/round-97-stopped-<时间>/`。headless 成员 dev、mon、orch、rev 已重新注册；**TUI 会话 cafe#1、issuemd#1、orca#1 不在线：它们还在说协议 2，需要用户各自重启一次会话**（pi/omp/Claude Code）；Web 标签页也要刷新。
- **阅读顺序：** [v13 总纲](../superpowers/specs/2026-12-09-cafe-architecture-master-plan-v13-design.md)（§1 四路审计与实测，§2 杠杆表，§9 评审处置（优先于 §3），§10 as built 与实测，§4 下一轮）→ [Round 97 账本](../superpowers/plans/2026-12-09-round-97-execution.md)。路线总纲「当前状态」已更新到 Round 97。
- **用户拍板（本轮）：** 允许协议 3 断代；台账只给建议、由用户转发；做完合并并推送。
- **新的不变量（改动前必读）：**
  1. **复制位置**：`origin_seq_max.applied` 是本 Host 对某 `(thread, origin)` 无空洞持有到的位置，由 `events` 插入触发器维护（同一行，不多写页），补上空洞时会**向前追**过已持有的行。`lag()` = `max_seq − MAX(applied, cursor)`。已追平的 Host 必须空闲（`replication-cursor`「goes idle」钉住）。
  2. **拉取**：从 `MAX(applied, cursor)` 开始；已持有的行（按 `event_id` 主键）只算位置、**不再应用**；对方给完仍补不上的空洞结算到本机最大位置；位置比较双方报「已到达」（行或游标），不是只报行。
  3. **丢推送补回**：接收方看不到丢失的**最后一个**事件。每个重试周期，子 Host 把本周期触及过的 Thread 的位置发给 Root（`thread/replication-state`），Root 回答它多持有的、并拉取子 Host 多持有的**子 Host 自己 origin**；Root 每周期给每个子 Host 发 `thread/replication-hint`（推给它的 Thread）。重试周期只拉**跨过一个周期仍在**的空洞（`Replication.persistentLag`），重连时全量。以前「`lag()` 永不空闲」意外地承担了这件事，代价随历史增长——不要退回去。
  4. **拉取鉴权**：TLS 链路上 Root 拉取时带上该子 Host 的 `peer`、只要它自己的 origin（`childPullSource`），页里别的 origin 丢弃。**明文链路不限制**（没有因果暂存，限制会丢事件，`direct-links` 会失败）。
  5. **拉来的事件**若属于本 Host 正在跟踪的 Order，照常喂给 tracking（`skipTrack: !tracking.has(orderId)`）；以前一律 `skipTrack: true`，owner 经拉取拿到终答时 Order 永不关单。
  6. **心跳**只续租约：不开事务、不移动存储的 `lastActivityAt`；内存 `liveActivity` 只在出站视图合并。重启后长单显示最后一次有内容的时间，直到下一个心跳。
  7. **一次编码**：`Store.appendEvent` 存的字符串就是发布用的字符串（`wire.rememberEncoding`），仅新追加时写缓存。
  8. **协议 3**：删掉了对 `teams`/`channels`/`team-child-view`/`human-clarifications`/`ordered-replication-v1` 的判断与 registry 发布分级；**保留** `host-auth-v1`（TLS 对端不声明即拒绝，`tls-peer-pin`）、夹具门控的两个功能、`caller-auth-v1`、客户端 `team-sessions` 门。子 Host 和直连也检查对端协议号。HTTP `/result` 仍不带 `declines`（`observer-read` 钉住）；WS `order/result` 增加 `taskStatus`、`finalReplyAt`。Thread SSE 每个入库事件带 `id:`（`after=` 续连游标），心跳和合成的替换关闭不带。
  9. **客户端跟随**：`@cafe/protocol/order-wait` 的 `followOrder`（#258 停止竞争、断流后 `after=` 续连、60 s 无进展放弃、格式错误的帧抛错）与 `awaitingReport`/`workFinished`（唯一的「关了但报告还在路上」规则）。CLI、MCP、Connector 用它；Connector `reconnectForMs: 0`（outbox 恢复负责重试）。Pi 走 WS，重连后对**所有**未结束的等待 `order/resume-results`（按 eventId 去重）。
  10. **owner payload**：与 Order 相同的指派不存 `owner_delivery_data`，派单时从 Order 重建并以 body hash 校验。`deleteThreads` 同时删 `thread_participants`。
  11. **`taskReported`**：父 Thread 记录了子任务的 `subthread.closed` 时按事件顺序判断（`closedChildren`/`finalReplyChildren`）；没有时按时间，平局算已汇报。不要再用 `closedAt < finalReplyAt`。
  12. Round 93–96 的不变量照旧。
- **结果：**
  - **写入**（`perf-p99 --pages`，与 main 交错）：写页 64,173 对 68,387（−6%），COMMIT 持平（3,099 对 3,062）。心跳的收益（长单每 30 s 每副本少一次空提交 + 3–8 页）在压测外，压测的回复是瞬时的。
  - **吞吐/延迟**（交错 3 对，外部负载 57–78，噪声大）：吞吐 main 68.7/38.8/56.1 → 分支 71.5/59.1/61.1 单/秒；往返 p99 384/572/472 → 301/385/419 ms。方向一致更好，**不足以给倍数**。
  - **测试墙钟**：`cli-command-tree` 22.5 s → 约 1.5 s。
  - **修复**：
    - D1 复制重试永不空闲（每 2 s 把所有收过推送的 Thread 拉一遍空页，开销随历史增长）；
    - D2 TLS 下 Root 的周期拉取找不到子 Host；
    - D3 Root 拉来的事件未鉴权；
    - D4 Connector 把待 owner 接受/被覆盖的回复发到 Discord、漏掉 override 与 `final-accepted`；
    - D5 `cafe ask` 途中 daemon 重启 → 结果 unknown、退出 1；
    - D6 Pi 重连后普通等待收不到回复；
    - `taskReported` 同毫秒误判「等待汇报」；
    - 压测与计页发现的 5 个复制问题（见 v13 §10.1）；
    - participants 随 Thread 删除（旧 home 启动时一次清理）。
  - **删除**：registry 发布分级（`publishableTo`/`publicationClass`/`deltaFor` 与其测试）、约 10 处功能门、`teamLocalLogged`、两个重复的 TLS 续期测试文件、三份 `spkiOf`。
  - **代码量**：对上一轮 main，packages +779/−300，tests +835/−203。本轮重心仍是正确性与性能。
  - **门禁**：typecheck；全量 333 文件 / 1,981 通过 / 2 跳过；`routing:eval` 67/67；`authority-drill` 11/11；web check+build；`test:release` 19/19；7 个多 Host 文件 × 4 路 × 3 轮：修复后分支 12/12 ×4 轮、main 12/12 ×3 轮（修复前分支 11/12、4/12、8/12）。新增的启动迁移都有「带旧数据的 home 上启动 daemon」测试，且变异验证过。
- **量过、不做 / 推迟：** §3.5（`final-accepted` 只带引用）推迟到 L10（Host 线格式与客户端视图分开那一轮）；participants 改键推迟（会让每次 meta 写按 thread 的读变全表扫描）；去掉 `events_totals`/`origin_seq_max` 触发器（−10% 页）与「不加内存副本」冲突，不做。
- **等用户/下一轮：**
  1. **重启 TUI 会话**：cafe#1、issuemd#1、orca#1（协议 3），并刷新 Web 标签页。
  2. **严格 assignment relay 与 roster CAS/ack**：生产关闭、只在夹具中打开（约 450 行产品 + 934 行测试），发布还是删除？
  3. 一次性启动修复（`backfillFinalReport(s)` 等约 85 行）：默认保留，删除意味着从很旧版本直接升级的 home 不再被修。
  4. 下一轮（v13 §4）：L9 合并 `created+routed+assigned` 为一个创建事件（约 −12% 页、每单少一次提交）；L10 统一复制流（每提交一帧、连接时交换摘要，删 dirty/askAhead/pullLagged，约 −400~500 行）；L11 读移出主线程（负载下 snapshot/列表 p50 约 200 ms 是在排队）。
  5. Identity/Teams 服务化：重测依赖数 Identity 31、Teams 25，仍不满足 ≤15，不拆；可拆小片：团队路径/隔离/搬迁（12）、团队视图（11）、证据检查（4）。
  6. 测试整理剩余：共享信封/Meta 夹具（25 个文件手写构造器）、`tests/harness/pair.ts` 去留、9 个按源码正则断言的 Web 测试改成渲染测试。
- **行为变化（需知悉）：**
  - 协议 3：所有 Host、pi/omp 会话、Web 标签页要一起升级/重启；README「Upgrading to protocol 3」。
  - `cafe ask`/`cafe wait`/MCP `cafe_wait` 遇到 daemon 重启会等它回来（最多 60 s 无进展）再继续，而不是报 unknown。
  - Discord Connector 只发 owner 已接受的终答和 operator override。
  - 长时间工作的单，重启后到下一个心跳前显示最后一次有内容的时间。
- **建议技能：** 改复制时先跑 `tests/replication-lost-push.test.ts`（丢推送双向、TLS、D3、旧库迁移、已持有行、拉取喂 tracking）；量写入用 `perf-p99 --pages` 与 main **交错**多跑几次（组提交合并度随负载变，单次数字不可信），并用 `node --import <追踪 preload>` 统计 `advance`/`pullThreads` 调用来源。多 Host 压测脚本写法：7 个文件 × 4 个并发 `node scripts/test.mjs <files>` × 3 轮，分支和 main 同条件交错。
- **Dogfooding 台账建议（纯文本，便于转给测试者）：**
  - 新问题（建议登记并标为已修，Round 96 修）：给两个及以上成员广播并等齐回答后，不带 `to:` 追问，本该提示选择回答者，实际只发给先回答的人（最后一个回答与关单同毫秒被漏掉）。证据：`tests/turn-responders.test.ts`；`team-sessions`「routes to: <team>」压测 2/18 失败 → 18/18。复测：广播给两个成员、两人都答完后不带 `to:` 追问，应收到 ambiguous_address 并列出两人。
  - 备注（Round 96 行为变化）：`~/.cafe` 下的 baristas/teams/team-sync 等状态文件已并入 `cafe.db`，原文件改名 `*.migrated`，手工编辑不再生效。复测：`ls ~/.cafe/*.migrated` 能看到；重启 daemon 后团队成员与 barista 列表不变。
  - 备注（Round 96 待观察，本轮已修）：委派了子任务的单，前门在子任务结束的同一毫秒作答时显示「等待汇报」——Round 97 改为按事件顺序判断（`tests/task-reported-order.test.ts`）。复测：委派后前门立即作答，任务状态应为「完成」。
  - 新问题（建议登记并标为已修，Round 97）：Discord Connector 会把尚待 owner 接受或已被 operator 覆盖的回复发到频道，并漏掉 operator 的覆盖答复。证据：`tests/discord-connector.test.ts`「posts the accepted and overridden answers」。复测：TLS 跨 Host 提问并在 Web 上覆盖答复，Discord 只出现被接受的终答与覆盖答复。
  - 新问题（建议登记并标为已修，Round 97）：`cafe ask` 等待期间 daemon 重启，命令以「unknown」退出 1。证据：`tests/cli-follow.test.ts`「resumes with after=」。复测：`cafe ask` 等待时 `cafe daemon restart`，命令应继续并打印最终回答。
  - 新问题（建议登记并标为已修，Round 97）：pi/omp 会话在提问后与 daemon 断线重连，普通提问（非 collect all）收不到回答，`wait:true` 一直等到超时。证据：`tests/pi-extension.test.ts`「recovers a plain ask's answer after reconnecting」。复测：提问后重启 daemon，回答应仍送达会话且只出现一次。
  - 行为变化（建议在台账备注）：协议升级到 3，所有 Host、pi/omp/Claude Code 会话、Web 标签页需升级/重启；旧会话会被拒绝（protocol_mismatch）。
  - 本轮未处理既有台账条目。

### Round 96 — #319 v12：逐语句计页 → 写放大 −36% → daemon 状态并入 cafe.db → 追问回答者缺陷（已合并到 main 并推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** 本轮以一个 merge 提交并入 main，之后有一个热修复（`fix(daemon): migrate the state files after the logger exists`）和本 handoff 的文档提交；`git rev-list --left-right --count main...origin/main` 应为 `0 0`。本轮分支 `round-96`、`round-96-hotfix`、上一轮遗留的 3 个 `.claude/worktrees/agent-*`（内容已在 main）以及被否决的 `round-65-event-index`、`round-70-child-facts-experiment` 都已按用户要求删除，提交 id 在 `.git/worktree-backups-2026-12-08/deleted-branches-round96.txt`。现在只有 `main`，没有其它工作树。daemon 已用新代码重启：health ok、协议 2、6 个 agent 在线（orca#1 不在线）；重启前把 `~/.cafe/cafe.db*` 与全部状态文件备份到 `~/.cafe/backups/round-96-<时间>/`。
- **⚠ 重启事故（已修，需知悉）：** 合并后第一次重启失败 4 次，报「this.log is not a function」。原因：Daemon 构造函数在 `this.log` 赋值前调用状态文件迁移；测试里 daemon 启动时 home 没有旧状态文件，迁移不打日志，所以没暴露。每次失败的启动都把一个文件完整迁移完（写表、标记、改名都在打日志之前）才崩，数据一致。热修复把迁移挪到日志之后，并加了「daemon 在带旧文件的 home 上启动」的测试（修前失败）。重启后逐项与备份比对：baristas、write-scopes、team-sync 完全一致；teams 内容一致（只是键序不同）；8 个 kv 迁移标记齐全；4 个 headless 成员按迁移后的 team sync 状态恢复。
- **阅读顺序：** [v12 总纲](../superpowers/specs/2026-12-08-cafe-architecture-master-plan-v12-design.md)（§1 计页方法与结果，§2.9 阶段 A as built，§3.8 第二轮评审与处置，§3.9 阶段 B as built，§9 第一轮评审，§10 实测）→ [Round 96 账本](../superpowers/plans/2026-12-09-round-96-execution.md)。路线总纲开头新增「当前状态（Round 96）」一节（原文写于 JSONL 还是权威的时候）。
- **用户拍板（本轮）：** 断电安全暂不考虑（保持 NORMAL）；先逐条测每次提交写多少页再定杠杆；状态文件并入 SQLite，按「每种状态一张表、内存不留副本」做；删除 round-65/70；做完合并并推送。
- **新的不变量（改动前必读）：**
  1. daemon 的持久状态全部在 `cafe.db`。Supervisor 的 specs、进程组、写权限、搬迁、team sync 及其归档，team rosters，成员路径授权，都在 `state_*` 表里（`store/daemon-state.ts`）。旧文件只在 daemon 启动时迁移一次（`state-files.ts`），迁移后改名 `*.migrated` 保留。不迁的有 `config.yml`、`operator.key`、TLS 文件和 `runtime-probes.json`（缓存）。
  2. 状态写一律走 `Store.durably(fn)`：返回时已提交。在组的两个单元之间，它会先提交组；组提交失败就抛错；在事务体内调用也抛错。spawn/kill 只能放在它返回之后。
  3. 状态读缓存只认两样：`DaemonState.epoch`（任何状态写、`durably` 回滚时加一）和 `PRAGMA data_version`（其它连接的提交）。`durably` 的函数体内不用缓存；Store 关闭后返回最后读到的值。不要另加内存副本。
  4. 坏的状态文件保持今天的行为。specs、runtime、teams 视为空，文件另存 `.corrupt-<时间>`。write-scopes 与 relocations 让 Supervisor 在构造时失败。team-sync、它的归档和 grants 在读到时报原来的错。这些都要**修好文件并重启**才生效。
  5. 服务层（`services/`）只能依赖窄接口（RosterBook 用 `RosterStore`），不能引入 `store.ts`（`architecture-boundaries` 测试）。
  6. 计划审计规则：改索引或查询时，等值前缀变短，或计划只剩 `sqlite_autoindex_events_2 (thread_id=?)`，都算回归。「本 Order 最后一个 X」类查询的 `ORDER BY seq` 已改成 `+seq`，不要改回去（`query-plans.test.ts` 钉住）。
  7. follow-up 结果只在当前 Order 以 failed 关单时，从 `events` 当场算出；行离开该 failed Order 就清掉。`followup_projection_progress` 表和每秒补扫已删除，不要恢复。
  8. Root 不持久化 registry；子 Host 每 2 秒和停止时写一份完整快照。
  9. 追问的「上一轮回答者」按事件顺序判断：关单后的回答标 `late`，由 `turnResponders` 计算。不要再用毫秒时间戳比较先后。
  10. Round 93–95 的不变量照旧。
- **结果：**
  - **性能**（交错 `perf-p99` 全量 3 对，外部负载 13–15）：吞吐 98.6/95.1/96.0 → 105.5/105.8/110.1 单/秒；往返 p50 108/109/108 → 99/98/98 ms；p99 在噪声内；snapshot 与列表 p50 −5~−11%；RSS −4%。只做阶段 A 时（负载 4–6）吞吐 +8–9%、p99 −6~−12%。
  - **写放大**（`perf-p99 --pages`）：写语句 −35%，COMMIT 次数 −34%，写页 −36%（每单 212 → 135 页）。剩下的页几乎都是功能必需的：事件行和它的去重/查询索引（45%），新 Thread 与关单（38%）。
  - **逐项来源**：
    - follow-up 改为关单时算出（−8%）；
    - `events` 两个 Order 索引合并（−12% 的索引页）；
    - `threads` 用部分索引（新 Thread 少写 2 棵树）；
    - 10 张小表改 WITHOUT ROWID；
    - Root 不写 registry（−4%）；
    - 追加路径不写 `journal_export`（−2%）。
  - **修复**：
    - `team-sessions`「routes to: <team>」偶发的真因是**产品缺陷**：最后一个回答与关单同毫秒，被排除在「上一轮回答者」之外；两人广播时，追问只会发给先回答的人。
    - 镜像在「事件先于 Thread 行提交、其间崩溃」时找不到文件。
    - 子 Host 连接后的 publish 在 daemon 停止后读已关闭的库（4 路并行压测里出现过一次）。
    - 三条 Order 查询原本走 Thread 全段。
  - **删除**：
    - `threadHealth`（产品无调用方）；
    - follow-up 进度表、补扫定时器、`recoverFollowupBatch`、`appendRange`；
    - registry 增量写接口；
    - `persistRosterFile`；
    - Supervisor 的 8 套文件读写和 stat 签名缓存。
  - **代码量**：对上一轮 main，packages +850/−496，tests +597/−184。这一轮主要是性能和一个权威，代码量没有下降。
  - **门禁**：
    - typecheck（含 scripts）；
    - 全量 331 文件 / 1,940 通过 / 2 跳过，无未处理错误；
    - `routing:eval` 67/67；`authority-drill` 11/11；web check+build；`test:release` 19/19；
    - 7 个多 Host 文件 4 路并行 × 3 轮：12/12。
- **量过、不做：** WAL 自动检查点阈值（差异在噪声内）；UI WebSocket 帧合并（已有）；`threads` 改 WITHOUT ROWID（行大会溢出）；`kv`/`registry`/`owner_delivery_data` 改 WITHOUT ROWID（值可能是整份 JSON）；去掉 `threads_channel_content_activity`（观察者摘要会变成区间扫描加排序）。
- **等用户/下一轮：**
  1. **既有缺陷（同类，未修）：** `taskReported` 用 `child.closedAt < parent.finalReplyAt`（毫秒）判断前门是否在子任务结束后作答（`protocol/src/index.ts`）。同毫秒时会误判成 `awaiting_report`。本轮全量测试里 `cli.test.ts`「shows exact historical replies and task status」出现过一次；单独压测分支和 main 各 18/18、整文件 8 路并行各 16/16，都复现不了，所以不算本轮回归。建议下一轮改成按父 Thread 里 `subthread.closed` 与终答的 seq 先后判断，与本轮修的回答者问题同一思路。
  2. Identity/Teams 服务化：本轮没有重测依赖数（v9 实测 33 个，规则要求 ≤15）。
  3. 下一个性能杠杆：写页里剩下的基本是功能必需的。剖析里 SQLite `run` 约 25%（COMMIT 为主），socket 写约 13%，压测进程自身约 15%。要再有数量级的提升，得改架构（例如把读查询移出主线程、减少每单的事件数）；建议先做一次「每单事件数与每事件写入」的功能审计再定。
  4. TUI 会话 orca#1 仍需重启一次 pi/omp（协议 2）。
- **行为变化（需知悉）：**
  - 非持久的 roster 写入失败时，不再保留在内存里、也不再广播（以前会通知一个没存下的记录）。
  - 状态写的持久等级从文件 fsync 变为 NORMAL，与事件同级；Root 给 Host 的 roster CAS 确认也随之降级。
  - 运行中修好坏的状态文件，要重启 daemon 才生效。
- **建议技能：** 改 schema 或查询时，先用 `perf-p99 --pages-save` 录一份，再用 `scripts/sql-pages.ts` 的 `compare` 离线比较候选方案；计划审计用 `NODE_OPTIONS=--import <preload>` 跑全量收集 SQL，再逐条 `EXPLAIN`（v12 附录 A）。新杠杆仍然先写 spec，派独立评审（`superpowers:requesting-code-review`）。交错 A/B 的基线工作树要自己 `npm install`。
- **Dogfooding 台账建议（纯文本，便于转给测试者）：**
  - 新问题（建议登记并标为已修）：给两个及以上成员广播并等齐回答（collect all）后，不带 `to:` 追问，本该提示「请选择回答者」，实际只发给了先回答的那个人。原因是最后一个回答与关单在同一毫秒，被排除了。证据：`tests/turn-responders.test.ts`，以及 `team-sessions`「routes to: <team>」压测从 2/18 失败变为 18/18 通过。待测试者复测：广播给两个成员、等两人都回答后不带 `to:` 追问，应收到 ambiguous_address 并列出两人。
  - 行为变化（建议在台账备注）：`~/.cafe` 下的 `baristas.json`、`baristas.runtime.json`、`team-sync.json`、`team-write-scopes.json`、`teams.json`（以及存在时的 `team-sync.dropped.json`、`team-relocations.json`、`team-path-grants.json`）已并入 `cafe.db`，原文件改名为 `*.migrated`。手工编辑这些文件不再生效。待测试者复测：升级后 `ls ~/.cafe/*.migrated` 能看到这些文件；重启 daemon 后，团队成员、`cafe team` 与 barista 列表与升级前一致。
  - 待观察（不登记为新缺陷，附注即可）：委派了子任务的 Order，如果前门在子任务结束的同一毫秒作答，可能显示「等待汇报」而不是「完成」。属既有的时间戳判断，下一轮计划修。
  - 本轮未处理既有台账条目。

### Round 95 — #319 v11：JSONL 单向异步镜像 → 删死表与重复索引 → `team-sessions` 偶发根因（已合并到 main 并推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** `round-95` 以一个 merge 提交并入 main 并推送，其后只有本 handoff 的文档提交；`git rev-list --left-right --count main...origin/main` 应为 `0 0`。`round-95` 与上一轮的 `round-94a/b/c`、B 段工作树都已按用户要求删除，被删分支的提交 id 记在 `.git/worktree-backups-2026-12-08/deleted-branches-round95.txt`。剩下 3 个 `.claude/worktrees/agent-*` 和 `round-65-event-index`、`round-70-child-facts-experiment` **未合并**，没动。daemon 已用新代码重启：health ok、协议 2；重启前把 `~/.cafe/cafe.db*` 备份到 `~/.cafe/backups/round-95-<时间>/`；一次性迁移日志「imported 46 changed legacy file(s), 46 Thread(s) to catch up, 85 ms」；之后逐 Thread 核对 60/60 个文件与数据库逐条一致、`exportLagSeq` 0、失败 0、冲突 0。
- **阅读顺序：** [v11 总纲](../superpowers/specs/2026-12-08-cafe-architecture-master-plan-v11-design.md)（§0 拍板、§9 独立评审 3 CRITICAL / 12 IMPORTANT 全采纳且优先于 §3–§5、§3.7 as built、§10 实测与决定）→ [Round 95 账本](../superpowers/plans/2026-12-08-round-95-execution.md)。ADR-0003 加了「修订」节；ADR-0008 加了「worker token 不做」节。
- **用户拍板（本轮）：** 「都按建议」：① JSONL 改为单向、异步镜像，手工改文件不回流；② daemon 状态文件并入 SQLite；③ 跨回调分组提交 + 单一写路径，COMMIT 前的进程启停可接受；④ worker 限定范围 token 不做。②③ 实测后**未做**（见下），需要用户知悉。
- **新的不变量（改动前必读）：**
  1. `cafe.db` 是唯一权威。`sessions/*.jsonl` 只由 `journal-mirror.ts` 写，运行时从不读回；`Store.importJournal(file)` 是唯一显式入口（迁移与测试夹具）。测试里写了 JSONL 夹具就要调它；断言文件内容前先 `await store.drainJournal()`。
  2. 镜像只在连接上**没有开着的事务**时读（否则会读到组里未提交的行），由下一次 COMMIT 的 `mirror.committed()` 唤醒；fd 只在进行中的 I/O 结束后关闭；删除 Thread 的游标下限在删除事务内取。
  3. 一次性迁移只在 daemon 构造时 `store.startJournal()` 跑（持写者租约）；普通 `new Store()`（connector CLI、测试）从不导入。旧 `journal_export` 列保留不用。
  4. **停止时不 drain 镜像**：未写的行由下次启动按持久游标 + 文件尾部续写。别在 `runDaemon` 清理里加 `await drainJournal()`（试过：改变停止时序，暴露测试里 undici 复用旧 daemon 的 keep-alive 连接）；也别把关 server 提前到 `daemon.stop()` 之前（daemon 会把断开的 agent 当离线处理，在途 Order 被改状态）。
  5. Round 93/94 的不变量照旧：出站字节过闸门、闸门在 COMMIT 之后开、事务内不发布、提交后的工作走 `store.afterCommit`、追加路径用 `appendEvent` 返回的 seq。
- **结果：**
  - 性能（交错 `perf-p99` 全量，main ↔ P1，3 对，方向一致）：吞吐 79.5/74.5/80.2 → 92.5/97.6/92.8 单/秒；往返 p50 130/139/133 → 114/108/114 ms；p99 242/305/225 → 190/171/198 ms。来源：主线程不再做 JSONL 同步文件 I/O，读路径不再每次 `stat`，追加不再每事件写 `journal_export`。
  - 删除：6 张自 Round 85 起无人读写的投影表；与 `UNIQUE(thread_id, seq)` 完全重复的 `events_thread_seq` 索引（每次追加白写一份 B 树）；`journal-append.ts`、导出水位/积压/签名/前缀哈希/重导入整套；`export-lag`/`append-fds`/`append-io-cost` 三个测试文件。`threadFile` 改为每个日期目录每进程一次 `mkdirSync`。
  - 修复：`Store.logMessage` 之前从未接线（导出失败一直无日志）；迁移遇到坏文件（目录、不可读）跳过并记日志，不阻止启动。
  - **`team-sessions`「routes to: <team>」负载偶发的根因已查清并修复**：测试用 `graceMs: 60`，负载下广播在第一个最终回答后就关闭，后续追问正确地只路由给那一个回答者。改为该次广播 `collect: "all"`。修前分支 4 路并行 3/4 失败，修后 12/12 通过。
  - 门禁：typecheck（含 scripts）；全量 326 文件 / 1,928 通过 / 2 跳过；`routing:eval` 67/67；`authority-drill` 11/11；web check+build；`test:release` 19/19；六个多 Host 文件 × 4 路并行：修复后分支 12/12。
- **实测后没做（详见 v11 §10）：**
  - **P3 跨回调分组提交**：在 P1 上只把提交点改成 `setImmediate`，交错 3 对吞吐全部更低（74/84/82 对 98/89/92）、p50 全部更高。组持有更久 → 闸门扣住出站字节更久，省下的 COMMIT 抵不过排队。
  - **P2 状态文件并入 SQLite**：它的主要理由是给 P3 扫清前提；P3 不做后现状正确，按评审 I8/I9 正确实现还要写穿透 + savepoint 撤销日志，没有性能收益、技术债大致持平。
  - **`synchronous=FULL`**：中位吞吐 −14%（−4/−14/−24%），超过 5% 门槛，保持 NORMAL（进程崩溃不丢已提交数据；断电/内核崩溃可能丢最后若干组）。macOS 上 FULL 也不刷盘缓存。
  - 关闭 WAL 自动检查点：无收益（WAL 变长后读变慢）。
  - P4（Identity/Teams 服务化）：按 v9 实测 Identity 依赖 33 个 Daemon 成员，超过「≤15」规则，推迟。
- **等用户拍板（下一轮入口）：**
  1. `synchronous`：接受 NORMAL 的持久性陈述，还是为断电安全付约 14%（以及是否要 `fullfsync`）。
  2. P2「一个权威」本身是否仍要做（无性能收益，主要是把 7 个 daemon 状态文件 + `team-path-grants.json` 并入 `cafe.db`）。
  3. 下一个性能杠杆（剖析：COMMIT 仍占窗口 16.5%）：每次 COMMIT 写的页数，主要是 `threads` 的 10 个索引与每事件的 meta/跟进投影写入；需要先做逐语句计页再定。
- **仍待用户的事（上一轮遗留）：** 三个 TUI 会话 cafe#1、orca#1、issuemd#1 重启一次 pi/omp（协议 2）；用户说会陆续重启。
- **建议技能：** 新杠杆先 spec → 独立评审（`superpowers:requesting-code-review`）→ 实现（`superpowers:test-driven-development`）；性能对比用交错 A/B（基线工作树需自己 `npm install`，**不能**软链主仓库的 `node_modules`，否则 `@cafe/*` 指回主仓库的 `packages`）。
- **Dogfooding 台账建议（纯文本，便于转给测试者）：**
  - 行为变化（建议在台账备注）：`~/.cafe/sessions/<日期>/<threadId>.jsonl` 现在是数据库的只读镜像，通常落后几十毫秒；手工编辑或追加这些文件不会再改动 cafe 的数据。待测试者复测：发一个 Order 后 `grep` 该 Thread 的 JSONL 能看到全部事件；手工往文件末尾追加一行后，Web/CLI 里看不到这一行。
  - 新问题（建议登记并标为已修）：daemon 的存储诊断日志（JSONL 导出失败等）以前从未写进 `daemon.log`。证据：`Store.logMessage` 在 `daemon.ts` 里接线，迁移日志已出现在本机 `daemon.log`。
  - 本轮未处理既有台账条目；`team-sessions` 负载偶发已在测试侧修复（不是产品缺陷）。

### Round 94 — #319 v10：每事件热点 → 协议 2 断代与删除 → 去重 → 测试脚手架（已合并到 main 并推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** `round-94a`（A 段）→ `round-94c`（C/D 段，已合入 B 段的 `round-94b`）以一个 merge 提交并入 main 并推送；merge 之后只有 handoff 文档提交。用 `git rev-list --left-right --count main...origin/main` 确认为 `0 0`。本地保留 `round-94a/b/c` 三个已合并分支和 B 段子代理的工作树 `.claude/worktrees/agent-acf35924215b9bda3`（上一轮已合并的分支与工作树已按用户要求删除，未提交改动的补丁与被删分支的提交 id 备份在 `.git/worktree-backups-2026-12-08/`）。daemon 已用新代码重启：health ok，`protocolVersion` 2，导出积压 0，无 `fatal: group commit failed`。
- **⚠ 需要用户做的一件事：** 协议 2 会拒绝所有加载旧扩展的 Agent 客户端。重启后 headless 成员（mon/dev/rev/orch）已由 supervisor 用新代码拉起；**三个 TUI 会话 cafe#1、orca#1、issuemd#1 需要用户重启一次 pi/omp**（它们内存里的扩展还是协议 1）。其他机器上的 Host 下次连接前须先 `npm i -g @blrbiran/cafe@latest` 并重启（README「Upgrading to protocol 2」）；本次重启时只有本机 Root 在线。
- **阅读顺序：** [v10 总纲](../superpowers/specs/2026-12-08-cafe-architecture-master-plan-v10-design.md)（§0 拍板、§9 独立评审 3 CRITICAL / 7 IMPORTANT 全采纳，§9 优先于 §3–§6）→ [Round 94 账本](../superpowers/plans/2026-12-08-round-94-execution.md)（逐段做了什么、没做什么及原因、门禁、交错 A/B）。
- **用户拍板（本轮）：** ① 协议断代，删协议兼容，磁盘迁移保留；② 删除叶子证书 TOFU pin 并改文档；③ 删除 7 个零引用一次性脚本（`authority-drill` 保留）。记在 v10 §0。
- **结果：**
  - 性能（交错 `perf-p99` 全量规模，3 对有效）：吞吐 69/71/62 → 86/89/85 单/秒，往返 p50 156/147/169 → 126/117/124 ms，p99 248/235/309 → 213/186/188 ms。来源：每事件 `MAX(seq)` 5 → 1（`appendEvent` 返回 seq）、同 Thread 每次提交只导出一次、`pending_events` 已知为空快路径、daemon socket 一次同步运行内的帧合并成一次写（20 帧 → 1 次写）、注册时 `teams(only)` 不再扫全部 Thread、`emitDaemons` 编码一次、缓存淘汰冷却、supervisor 状态按文件签名缓存。
  - 修复：分组事务被 SQLite 整体回滚（FULL/IOERR）时改为 fail-stop（以前会让下一组提交新事务并放出已丢失事件的帧，评审 I1）；pi/omp 扩展与 connector SDK 读 `config.yml` 的端口（以前写死 4777）；`cafe doctor` 对协议不符直接 fail 并给升级步骤；pi 在 `::1` 也会自动拉起 daemon。
  - 代码：对 main `+1,673 / −3,247`（packages +670/−850，tests +834/−1,297，scripts −1,090；加号里含 spec、账本和新测试）。`daemon.ts` 7,802 → 7,785（本轮主要是去重，不是搬移）。
  - 门禁：typecheck；全量 328 文件 / 1,936 通过 / 2 跳过；`routing:eval` 67/67；web check+build；`test:release` 19/19；六个多 Host 文件 × 4 路并行交错压测：分支 16/16，main 15/16（已知 `team-sessions` 负载偶发）。
- **刻意没做（见账本）：** A2 跨回调分组提交（评审 C3：不经闸门的副作用与 fail-stop 前提冲突）；C1 `hostRoute`（各处带不同的失败/strict/广播逻辑，抽象没有收益）；C5/C7（各省几行）；C9 S4/S5 服务化；D3 TLS 续期测试合并（三个不同入口）；Web 的回环判断（多认 `.localhost`）；`dictFor`/`getState`（测试读 React hook 状态的唯一入口）。
- **等用户拍板（下一轮入口，按建议顺序）：**
  1. **JSONL 是否继续持续镜像（ADR-0003）。** 剖析：导出在事件循环上做同步文件 I/O，新 Thread 文件的 `open` ≈0.3 s、写 ≈0.32 s、LRU `close` ≈0.08 s，约占 CPU 10%。选项：(a) 保持持续镜像，改为异步/后台线程写；(b) 定时合并写、关闭与按需时刷盘；(c) 改为按需导出（`cafe thread --export`），保留对旧文件的导入——删除量最大（导出水位、签名、`AppendFds`、导入路径的大部分）。建议 (c)，前提是用户确认没人依赖 `~/.cafe/sessions/*.jsonl` 实时可读。
  2. **跨回调分组提交（A2）。** COMMIT 仍占 SQL 的 43%（约 CPU 13%），合并约省一半。需要先定「不经闸门的副作用（team-sync.json、spawn/kill）在组提交前发生」是否可接受，或给这些副作用也加闸门。
  3. worker 限定范围 token（v9 拍板 b，仍未讨论）。
- **建议技能：** 新杠杆先 spec → 独立评审（`superpowers:requesting-code-review`）→ 实现（`superpowers:test-driven-development`）；排查 `team-sessions` 偶发用 `superpowers:systematic-debugging` 并保留完整输出；性能对比用交错 A/B（基线工作树需 `npm install`，`@cafe/*` 才指向该工作树的 `packages`）。
- **Dogfooding 台账建议（纯文本，便于转给测试者）：**
  - 新问题（建议登记并标为已修）：pi/omp TUI 与手动启动的 connector 在改过 `port` 的机器上连不上 daemon（写死 4777）。证据：`tests/local-daemon-addr.test.ts`。待测试者复测：改 `port` 后在终端起 pi，确认 `cafe agents` 能看到它。
  - 行为变化（建议在台账备注）：协议 2 断代，旧客户端/旧 Host 连接会收到 `protocol_mismatch` 与升级步骤；`cafe host pin` 命令已删除。
  - 本轮未处理既有台账条目；`team-sessions`「routes to: <team>」负载偶发仍在（main 同样出现）。

### Round 93 — #319 写路径：每事件一次提交 → 搜索追赶投影 → 分组提交 + 出站闸门 + fail-stop → 索引审计（四批，均已合并并推送）

- **状态快照（接手先核对，不要照抄 HEAD）：** 四批都已合并到本地 main 并推送到 origin/main（用 `git rev-list --left-right --count main...origin/main` 确认为 `0 0`）；最新合并提交的标题是 “merge: Round 93 batch four …”，其后只有 handoff 文档提交。本地仍保留已合并的 `round-93a`…`round-93d` 分支和若干 `.claude/worktrees/agent-*` 旧工作树，未经用户同意不要删除。daemon 已用第四批代码重启（health ok，`/api/metrics` 导出积压 0、`exportFailures` 0）。**没有待用户拍板的事项。**
- **阅读顺序：** [events/journal 核心 spec](../superpowers/specs/2026-12-08-events-journal-core-design.md)（§2 崩溃顺序契约）→ [写放大 spec](../superpowers/specs/2026-12-08-write-amplification-design.md)（搜索追赶投影，§5 评审与实测）→ [分组提交 spec](../superpowers/specs/2026-12-08-group-commit-design.md)（§7 as built 是现状，§3 是未采用的更激进版本）→ [本轮执行账本](../superpowers/plans/2026-12-08-round-93-execution.md)；ADR-0008/0009 是本轮两项拍板。
- **新代码的不变量（改动前必读）：** ① 任何带事件 id 的出站字节都必须经过 daemon 的 `outboundGate`（`Peer.send` 是唯一帧出口，HTTP/SSE 由 `server.ts` 的 `gateResponse` 包住），闸门在 COMMIT 之后、提交后回调（JSONL 导出）之前打开——别把开闸挪到导出之后（第三批的负载回退就是这个原因）。② 事务内不得发布：`consumeRecordedEvent` 在“处于事务但不在分组”时抛错。③ 提交后回调（导出、导出积压、搜索调度、Thread 文件删除）都走 `store.afterCommit`，ROLLBACK 时丢弃；调用方不能假设返回时文件已导出。④ 搜索只由带 `searchAddressOf` 的 Store（daemon）按 `searchRowid` 水位追赶；Connector CLI 的 Store 从不索引。⑤ 分组 COMMIT 失败 → `RunOptions.onFatal`（默认退出码 70），测试里注入 `onFatal`。
- **第一批：** 详见 [events/journal 核心 spec](../superpowers/specs/2026-12-08-events-journal-core-design.md)（§6 是评审逐条采纳）。
- **做了什么：** `Store.transaction` 嵌套改为 SAVEPOINT（去掉了「tx 体内不得吞嵌套写异常」这条隐患）；`Store.afterCommit` 让导出在最外层 COMMIT 之后执行、ROLLBACK 时丢弃；导出水位不再单独 UPDATE，而是留在内存、由下一个事务顺带写入（关闭时也会写；没有空闲定时器），热路径读穿内存值；`writeRecordedEvent` 的持久部分（追加、搜索索引、附件行、跟进投影、创建/关闭时的 `putThread`）合成一个事务，`order.replaced` 除外（它的 `finishTracking` 可能先发布）。发布仍在提交之后，`consumeRecordedEvent` 在事务内被调用会直接抛错（守卫）。
- **实测（计数门禁，不计时）：** 一次本地 Order 往返 7 个事件，提交 27 → **11** 次（每事件 3.86 → 1.57；事件路径正好 1 次，其余 4 次是注册表保存和发布阶段的结果行）。`tests/commits-per-event.test.ts` 按语句断言形状。
- **语义变化（有意、更严格）：** 追加之后的步骤失败时，事件与其投影一起回滚，不再出现「已提交但调用失败」。以前靠「追加后抛异常」模拟崩溃的 4 个测试改为在提交之后（`consumeRecordedEvent`）模拟；`host-assignment-relay` 的 `complete` 分支现在与 `unwritten` 相同（回滚、换新 id 重试）。崩溃恢复代码不变，仍有用例覆盖。
- **崩溃窗口：** 内存水位在崩溃中丢失，等同于原有的「文件领先于行」窗口：签名不符 → 幂等重导入 → `export_seq` 提到文件末 seq，不写重复行（`tests/journal-core.test.ts` 覆盖：重开、第二个 Store 同时写、删除后重建、回滚不导出、savepoint 回滚）。
- **性能 A/B：** `perf-p99 --quick` 交错 4 对（外部负载 10–25，来自其他项目的测试；第 1 对两臂负载差 25 对 14，不计）：负载相近的 3 对吞吐 68.9 → 70.9 单/秒、往返 p50 77.6 → 74.5 ms，在噪声内；**无回退，端到端收益在 quick 规模下不可分辨**。测量窗口剖析：起初 `exec` 占比反而 17 → 21%（新增的 SAVEPOINT/RELEASE 每次 `exec` 都要解析 SQL），把事务控制改走语句缓存（`Store.control`）后，SQLite 控制+写合计 32.0 → 29.3%，窗口样本 613 → 577（约 -6%），单次 A/B 66.7 → 72.7 单/秒。如实：省掉的是提交次数和 CPU，不是并发下的排队主因；下一个杠杆要重新剖析（`get`/`all` 读、`writev` 写帧）。
- **第二批（同一 session，按用户三项拍板）：**
  - **拍板：本机 loopback 即同一系统用户边界**（[ADR-0008](../adr/0008-loopback-is-the-same-user-boundary.md)）：Web 照旧显示 token、生成可运行的加入命令；operator 凭据管操作不管读 token；不做 worker 隔离。**拍板：`pending_events` 保留为正式因果缓冲**（[ADR-0009](../adr/0009-pending-events-is-the-causal-buffer.md)），撤销“退役”计划，`causal-reorder` 是它的门禁。
  - **拍板：先重新剖析再定杠杆。** 全量 `perf-p99` 窗口：事务控制（主要是 COMMIT）占 20%，socket `writev` 自身 14%。WAL 探针：**每个事件写 22.3 页（≈90 KB）**——`events` 与 `threads` 各 13 个索引；单次追加独立事务 12.5 页，5 次追加同一事务共 16.6 页；一次 FTS 索引 7.9 页，20 次同一事务共 12.2 页。结论：COMMIT 的成本是它写的页数，页可以被同一事务内的多次写共享。
  - **杠杆 a 已做：搜索索引改为批量追赶投影**（[spec](../superpowers/specs/2026-12-08-write-amplification-design.md)，独立评审 2 CRITICAL / 4 IMPORTANT 全采纳）：事件事务不再写 FTS；daemon 的 Store 按 `events.rowid` 水位分批索引（水位与索引行同一事务，崩溃不丢），提交后 100 ms 一批、每次搜索读之前先追平，结果不会陈旧；没有地址解析器的 Store（Connector CLI）从不索引。**交错 A/B 3 对、同负载、方向一致：77.8 → 83.7 单/秒（+7.6%），往返 p50 70.6 → 67.1 ms**（基线是已合并的“每事件一次提交”，所以这是追赶投影单独的收益）。
  - **冗余索引删除：** `threads_created`、`threads_channel_created` 分别是 `threads_created_id`、`threads_channel_created_id` 同序的严格前缀，删除后每次 `putThread` 少写两个索引；查询计划核对：列表/频道/状态/时间范围查询都直接走长索引，无临时排序。
  - **杠杆 b 只出设计：分组提交**（[spec](../superpowers/specs/2026-12-08-group-commit-design.md)，独立评审 3 CRITICAL / 3 IMPORTANT 已写入 spec §6：排空时的再入、跟踪输入与发布要拆开、出站闸门放在 `socket.send`/SSE/`send`；先做按宏任务的边界）：一个事件循环轮次内的多个事件共用一次 COMMIT，所有出站帧/HTTP/SSE 在 COMMIT 后放行，COMMIT 失败即退出由 launchd 重启（fail-stop）。
  - **门禁（第二批后）：** 全量 325 文件 / 1,938 通过 / 2 跳过；typecheck（含 scripts）；`routing:eval` 67/67；`authority-drill` 11/11；`test:release` 19/19。
- **第三批（同一 session，用户拍板：接受 fail-stop，先做按回调的小粒度分组）：分组提交已合并。**（[spec §7 as built](../superpowers/specs/2026-12-08-group-commit-design.md)）
  - **做法（比 spec 更保守）：** 发布与跟踪逻辑仍同步执行（内存顺序不变，评审 C1/C2 不再成立），只有出站字节等待：每个 daemon 一道闸门挡住 Peer 帧（`Peer.send` 是唯一出口）、HTTP 响应体与 SSE（`handleRequest` 包住 `res.write/end`）；同一回调内的事件共用一次 COMMIT（`queueMicrotask`）；COMMIT 失败走 `RunOptions.onFatal`（默认退出码 70，由 launchd 重启）；删除 Thread 的文件移到提交后；导出积压按 Thread 重算。
  - **第一版的负载回退及根因（下一个 session 查清并修复）：** 闸门原先在提交后回调（JSONL 导出）全部跑完才打开，一组的第一帧要等组内所有导出——负载下导出排空最多 50 ms、COMMIT 最多 27 ms，触发测试里 300 ms 的确认超时（`replication-cursor` Root→child：pc1 在确认到达前判 Order 失败）。改为 COMMIT 后立刻开闸（导出不是权威）。该用例负载下 1/6 → 6/6；六个多 Host 测试文件 × 4 路并行跑两遍 7/8 全绿（唯一失败是已知的 `team-sessions` 负载偶发，main 同负载 1/4）。
  - **实测：** 顺序往返 7 事件 → 4 次提交（本轮开始 27）；12 个并发 Order 84 事件 → 4 次提交。`perf-p99 --quick` 6 对交错（外部负载 25–44，噪声大）：吞吐 6/6 不低于 main（中位 45 → 66 单/秒），往返 p99 6/6 更低（中位 247 → 162 ms）。门禁：每一帧发出时第二个只读连接能读到帧里的事件；强制 COMMIT 失败时 fail-stop 且无帧外泄；两项都做了变异验证。全量 326 文件 / 1,940 通过；`routing:eval` 67/67；`authority-drill` 11/11；`test:release` 19/19。
- **第四批（同一 session，无待决事项）：**
  - **`events` 索引审计：** 临时在语句缓存里记录全量测试实际 prepare 过的全部 SQL（293 条不同语句），在 store 上逐条 `EXPLAIN QUERY PLAN`：`events_at`、`events_assignment`、`events_child`、`events_text` 没有任何计划使用（这些列的读者先命中 `events_type_order_seq` / `events_thread_seq`；代码不跑 ANALYZE，计划只由 schema 决定），已删除并在 `query-plans` 里钉住读者仍走索引查找。`threads` 的索引在上一批去掉两个前缀冗余后都有查询在用。**每事件 WAL 页：本轮开始 22.3 → 现在 12.2**（顺序往返探针，含分组提交）。
  - **`order.replaced` 的持久部分并入分组：** 替换事件的追加仍独立成单元（`finishTracking` 会发布嵌套事件，被发布事件所在的 savepoint 必须先释放，否则之后回滚会留下指向已不存在行的帧），其后的 meta/投影/`putThread` 在组内执行，不再逐条自动提交。
  - **门禁（第四批后）：** 全量 326 文件 / 1,940 通过（1 次 `team-sessions`「routes to: <team>」在全量负载下失败，单独连跑 5/5 通过、4 路并行压测 4/4 通过，记为已知负载偶发家族）；六个多 Host 测试文件 × 4 路并行 4/4 全绿；`routing:eval` 67/67；`authority-drill` 11/11；`test:release` 19/19。
  - **外部写入者的边界（记录）：** 分组之后本进程只导出已提交的行；若外部写入者在 daemon 已重试之后补上一整行被回滚事件，导入会把它当作第二条分配（导入行为未变，只是该夹具的时序变了；`host-assignment-relay` 的 `no-newline` 分支并入 `complete`）。
- **门禁（第一批后，历史记录；最新见第四批）：** 全量 324 文件 / 1,934 通过 / 2 跳过；typecheck（含 scripts）；`routing:eval` 67/67；`authority-drill` 11/11；`test:release` 19/19。
- **下一轮入口：** ① 观察生产 daemon 上分组提交（`fatal: group commit failed` 日志、`/api/metrics` 导出积压）；② `team-sessions` 负载偶发家族（Round 92 起多次出现，先保留失败输出再查）；③ teams G3（supervisor 接管）；④ 命名（ADR-0007 已定 `displayName/aliases` 归属，剩代码收口）；⑤ Supervisor 类；⑥ 重新跑 `perf-p99 --profile` 找下一个杠杆（写页已降到 12.2/事件）。
- **建议技能：** 排查 ①② 先用 `superpowers:systematic-debugging`（`team-sessions` 失败时先保留完整输出）；新杠杆/新功能按惯例 spec → 独立评审（`superpowers:requesting-code-review`）→ 实现（`superpowers:test-driven-development`），收尾前 `superpowers:verification-before-completion`；性能对比用交错 A/B（基线工作树需自带 `node_modules`，`@cafe/*` 链接指向该工作树的 `packages`）。

### Round 92 — #319 v9（启动/读/扇出热点 + 统一出站视图 + store 十个领域 + 路由表 + daemon.ts 四个服务 + cli/supervisor 拆分 + 债务门禁，含两次独立评审）

- **Resume here.** 先看 [v9 总纲](../superpowers/specs/2026-12-08-cafe-architecture-master-plan-v9-design.md)（§9 是独立评审与逐条采纳，§4 是 `daemon.ts` 切分规则）、[本轮执行账本](../superpowers/plans/2026-12-08-round-92-execution.md)。接手时现查 `git log --oneline -10`、`git status --short --branch` 与 `cafe daemon status`；不要按文档抄 HEAD。
- **用户拍板（2026-12-08 第三轮）。** 优先级 性能 > 技术债少 > 算法好 > 好维护 > 代码量少；worker **默认继承用户完整开发环境**（拍板 a）；限定范围 worker token **暂不改**（拍板 b，下个 session 讨论）；spec 过独立评审再实现；每阶段一笔 commit；最后 local merge 到 `main` 并 push。
- **实测兑现（`scripts/perf-read.ts`，种子 meta ≈10 KB/行，生产平均 1.6 KB）：** 重启 @20k Thread 4,387 → **936 ms**（启动分页走 `threads_terminal_created`，两项一次性修复按 home 记完成）；snapshot 35.6 → 23.1 ms；1 事件 → 100 标签 + 100 订阅者 0.89 → **0.04–0.05 ms**（发布时编码一次）；`putThread` 稳态 ≈290 → **77 µs**（一个事务、只 SET 变了的列——SQLite 会改写每个引用被赋值列的索引，`threads` 有 11 个）；点读 2–2.5×（语句缓存）。不宣称全仓 100×。
- **修掉的真实缺陷：** `full=1` 频道页的结果报告被任务投影重新裁剪到 600 字；`importPage` 提交后出错会被「无事务可回滚」掩盖。
- **结构：**
  - `Daemon.threadView(meta, clip)` 是唯一出站视图，档位 `live/list/detail/full` 必填；`list` 幂等，每行只投影一次。
  - `store/` 现有 hosts、artifacts、agents、threads、replication、principals、inbox、search 八个领域，调用点是 `store.<domain>.*`，**不留转发**；Store 只开事务（`tx()` 唯一原语，可重入、无 SAVEPOINT——**tx 体内不许吞嵌套写的异常**）。`store.ts` 2,857 → 1,765 行。剩下的是 events/journal 核心（v8 提醒的跨域环在这里）与跨域 `deleteThreads`。
  - `server.ts` 的 `api()` 是 20 行调度器 + `ROUTES` 表；`tests/api-routes.test.ts` 持有从旧 if 链解析出的路由清单。
  - `services/routing-hints.ts`（`daemon.hints`）与 `services/observer-digest.ts`（`daemon.digests`）。**服务依赖必须是调用时求值的闭包**（评审 C1：`supervisor` 在构造后才赋值，捕获它会让生产摘要里的对话框取消无声消失）；`services/` 不得 import daemon/server/store（architecture-boundaries）。
  - `proc/worker-env.ts`：worker env 的唯一构造处，是拍板 b 的接缝。
- **第二批（同一 session，用户要求「不需要判断的都做完」）：**
  - **S2 `daemon.retention`**：搜索、搜索/参与者回填、每日 prune 计时器；回填的批次计时器由 `stop()` 清理，`stop()` 后触发的批次不碰 Store（评审 M1）。删除的组合逻辑留在 Daemon，`deleteThread`/`prune` 两份已漂移的删除序列合成 `removeThreads()`。
  - **store 再拆两域**：`store.ownerDelivery`、`store.pending`（`pending_events` 单文件化，退役时删一个文件）；**perf**：每个 created/assigned/delivered/replied 事件都会查「它解锁了哪些暂存事件」，原来是对全部暂存行做 `json_extract`，现在走表达式索引。`store.ts` → 1,720 行。
  - **S4 不搬，重新划分**：「Identity」段实测依赖 33 种外部成员（上限 15），且写全局的 `hostAliases/displayName`。按职责拆成 registry 发布 / 主机网络操作 / 命名三块，见 v9 §4.2。
  - **CLI 冷启动**：CLI 不再导入 `@cafe/daemon` 整包（源码运行时它占启动的 70%），重模块在命令里懒加载；`defaultExtensionPath/defaultCliBin` 移到轻量 `paths.ts`。`cafe --version`（源码运行）0.25 → 0.16 s——测试里每条 CLI 用例都起子进程，开发时每次敲命令也一样。
  - **E2 cli 拆分（第二次独立评审，2 CRITICAL，见 v9 §9.1）**：先建 `tests/cli-command-tree.test.ts`（119 个命令的 `--help` 全文快照，注册顺序即帮助与未知命令建议的顺序），再就位搬移，再抽 `cli/context.ts`（`MAIN` 由入口 `initEntry` 注入——在别的模块里算会在源码运行时指错文件，`daemon start` 静默失败），最后拆 13 个 `cli/groups/*.ts`。`cli/main.ts` 3,173 → 124 行。
- **第三批（同一 session，用户再次要求「多做不需判断的」）：**
  - **S4a 不做成服务**：registry 发布没有自己的状态（规则：服务拥有状态），诚实的切法是纯函数 `publishableTo/deltaFor/publicationClass` 进 `registry.ts`。**perf**：`broadcastDelta` 原来每个子 Host 过滤并编码一次；过滤只读 2 个特性，子 Host 最多 4 个发布类，现在每类一次（属性测试保证同类同结果）。
  - **S5a `daemon.rosterCas`**（`services/roster-cas.ts`）：子侧 roster CAS 的状态（kv `teamRosterCas`、在途集合）与 prepare/sync/syncAll/rootIdFor/relocated/publishPending，4 个闭包依赖。Teams 段实测 33 个外部依赖，按状态归属逐片拆。
  - **S5b `teams/resolution.ts`**：team 名解析（front door、duty、scope、did-you-mean）是纯函数，作用于 Daemon 每次解析构造一次的 `TeamView`；`resolveDuty` 原来重建 live rosters 最多 3 次。**修缺陷**：`liveRosters` 是视图，却把在线成员写进了已存的 loose roster 对象，离开的成员一直留着。
  - **supervisor 拆三块纯模块**：`proc/runtime-probe.ts`、`teams/write-scope.ts`、`proc/process-group.ts`；`defaultProbeScript` 进 `paths.ts`（按自身文件定位路径，必须与原文件同目录）。`supervisor.ts` 2,099 → 1,781。
  - **`store.search.*`**：去掉 7 个转发方法；inbox 两个 getter 保留（inbox 私有，写只在 Store 事务里）。`store.ts` → 1,693。
  - **债务门禁**：删光全仓 166 处未用 import/局部变量（`cli/context.ts` 继承的 58 个未用 import 有的在每次 CLI 启动时加载），`noUnusedLocals` 写进 `tsconfig.base.json`；`scripts/` 以前从不类型检查，5 个脚本早已跑不起来（`migrate-events.ts` 从 Round 85 起导入不存在的函数；3 个用本轮改名前的 Store 方法；`perf-query-recovery` 测已退役的 journal index）——全部修好并逐个跑通，`npm run typecheck` 现在也查 `tsconfig.scripts.json`。删 3 个无引用导出。
- **第四批（同一 session，用户第三次要求「多做不需判断的」）：**
  - **team-sessions 偶发失败：定根因并修**（先抓输出再修）。12 路并行 + 6 个 CPU 占满进程复现 3/12，断言都是 `expected 'done' to be 'working'`。插桩后看到 `done` 是从一条**新的、在线的** uplink 到达的：`setRoot("127.0.0.1:1")` 拨号失败一次后，Host 按 v4-10 的 `rootCandidates()`（配置地址 + `lastRootAddr` + 学到的地址）回落到上次可用的 Root 地址，一个重连间隔（FAST 50–200 ms）内就连回去了。不忙时 child 先关闭，忙时重连先完成——产品行为正确，是测试的「断线」不持久。修法：断线期间把 `rootCandidates` 钉在死地址上，并断言检查时 `rootOnline` 仍为 false。修后两轮共 24/24 通过（6 和 8 个占满进程）。
  - **顺带修的真实缺陷（第一个假设，不是 flake 根因）**：`setRoot` 关了旧 uplink 的 socket 却没关它的 Peer，`ws` 在关闭握手期间仍派发帧，离开 Root 的 Host 还会应用旧 Root 的 `thread/event`/registry/roster 推送。现在不再是 `uplinkSocket` 的 socket 收到帧时关闭其 Peer、不派发；`tests/uplink-superseded.test.ts` 在旧 socket 上注入一帧，确定性复现。提交 `4ff0acb` 的说明误称它是 flake 根因，`4bd0cec` 的说明做了更正。
  - **Teams 下一片：roster 记录持久化**。`services/roster-book.ts`（`daemon.rosterBook`）拥有记录 Map、`teams.json` 与「启动时读到过存档」标记；写只走 `put`（supersede 规则；durable 时先落盘再改内存）、`replace`（CAS 整组提交）、`delete`+`save`。Root 侧 CAS 判定抽成纯函数 `planRosterAck`（`teams/roster-store.ts`，6 个单测：重放 ack、旧 base、目标被占、改名墓碑、游标盖章、越权墓碑），Daemon 只做对端认证、落盘、通知。
  - **S6 的无状态部分**：`net/addresses.ts` 加 `pinnedDialAddress/verifiedDialAddress/endpointKeys/releasablePins`（#75/#92/v4-8 有单测）；`testHost`/`reconnectHost` 里复制粘贴的四段地址表达式合成 `dialAddress()`。`verifyRelay` 不读任何实例状态 → `orders/relay-proof.ts`（含 `assignmentHash`；它会 hash、抛 `RpcError`，按架构门禁不能进 `domain/`）。
  - **文档注释卫生**：拆分留下 17 处孤立的单行 JSDoc 和 16 处脱离声明的多行块（TS 只认紧挨声明的最后一条；其中包括 `Daemon` 类本身的说明、`startServer`、`prune` 的说明）。单行的删除，多行的挂回原声明（2 处对象已不存在，删除）；`tests/doc-comment-hygiene.test.ts` 门禁：注释块结束后紧跟另一个 `/**` 即失败，文件头后要空一行。删无引用的 `HostAgent` 类型。`daemon.ts` 7,976 → 7,806。
- **第五批（同一 session，用户第四次要求「多做不需判断的」）：S6 peers 的有状态部分。**
  - 先写依赖清单与切片（v9 §4.4），独立评审 0 CRITICAL / 6 IMPORTANT / 4 MINOR，全部采纳后实现。结论：`uplink`/`children`/`daemonRecords` 几乎被每段读，**不搬**，留作组合根的连接表；能按状态归属切出的是两块。
  - **S6a `services/root-addresses.ts`（`daemon.rootAddresses`）**：子 Host 找 Root 的地址簿——学到的地址（kv `rootAddresses`）、上次可用地址（kv `lastRoot`）、#104 轮转、mDNS 重新发现的退避。拨号留 Daemon。`Daemon.rootCandidates()` 仍是唯一列表来源（测试打桩靠它）；`rememberRootAddresses` 去掉，调用改 `daemon.rootAddresses.remember`。
  - **S6b `services/link-table.ts`（`daemon.linkTable`）**：直连（ADR-0004）的状态——打开的链接、在途拨号（每 Host 一个）、每个 Thread 的参与链接、其它 Host 的地址（kv `peerUrls`）、空闲清扫。建链（WebSocket、TLS 身份、处理器）留 Daemon。删除是「比较后删除」，旧 socket 关闭不会删掉替换它的新链接（有用例）。5 个测试文件从私有字段改到服务 API。
  - `daemon.ts` 7,806 → 7,728。
  - **记录未改（评审 M2）**：Root 握手成功段在 `await` 之后不再查 `stopped`；`stop()` 恰在握手中途时，Store 写入抛错被已有 `catch` 吸收，后果是一行多余日志和一次轮转，无错误状态。属潜在隐患，未构造出失败用例，没改。
- **第六批（同一 session，按用户四项拍板执行）：**
  - **拍板 4：先测 p99。** `scripts/perf-p99.ts`：进程内 Root + 2 个子 Host、长历史、Web 标签、两边各 4 个 Barista、每台 Host 并发 Customer；报 订单往返/snapshot/列表/标签事件延迟 的 p50/p95/p99；`--profile=<file>` 只录测量窗口（整进程剖析被灌历史主导，曾误导）。**实测结论**：单单往返本地 4.6 ms、跨 Host 7.7 ms；并发下的 p50 ≈65 ms 是排队（三个 daemon 共用一个事件循环，CPU 饱和）。窗口剖析：`recordEvent` 占 55%，`appendEvent` 的事务 26%，SQLite `exec`（BEGIN/COMMIT）是最大自身项——**下一个杠杆是每个事件的提交次数**（追加事务、导出水位 UPDATE、`putThread`、进度/搜索写各自提交），合并它们会动 SQLite 事件表与 JSONL 导出的崩溃顺序契约，属 events/journal 核心，先写 spec。首轮在负载 24 的机器上测得 12.8 单/秒、p50 420 ms，那是机器负载，不是代码——同负载交错 A/B 才算数。
  - **日志追加句柄缓存**（`journal-append.ts`）：每个事件的导出原来是 mkdir + 开/读尾/关 + appendFileSync（开/写/关）+ 两次 stat；macOS 上「写后关闭」≈200 µs。改为有界的打开句柄，写前 stat 比对 (dev, ino)，被删除/原子替换的文件重开（持有期间 inode 不会被复用）；尾字节只在大小不等于本句柄上次写完的位置时读。微基准 40 个活跃 Thread 2.5–2.8 → ≈1.5 ms/事件；**端到端基准交错 A/B 无可测差异**（瓶颈不在这里），如实记录。确定性门禁：50 次追加只打开 1 次。
  - **拍板 2：手动 `setRoot` 走完整断开流程。** 原来旧 socket 的 close 处理在被取代后提前返回，新 Root 连不上时：Root 记录仍显示在线、无直连路由的远端 agent 仍在线、摘要不接管。现在 close 处理与 `setRoot` 共用 `uplinkLost()`；确定性用例在无修复时失败。
  - **拍板 1：worker 凭据（spec + 独立安全评审，1 CRITICAL 采纳）。** worker 一律走 loopback、loopback 不查 token，所以环境里的 `CAFE_TOKEN` 毫无用处、只是网络凭据的副本：已去掉，并且 worker 不再继承 daemon 自己的 `CAFE_TEAM_*`/`CAFE_VIA`/`CAFE_CONNECTOR_*` 等身份变量（`WORKER_IDENTITY_VARS`，分类用例保证新身份变量不会无声泄漏）。**评审 CRITICAL：这只是卫生，不是隔离**——worker 仍可经 loopback `GET /api/settings` 或同用户的配置文件读到 token，worker 之间也不隔离。真正的隔离需要你另做决定（见文末）。按评审结论，**Barista 专属 token 不做**：在 loopback 不查 token 的前提下它不增加任何安全性，只增加签发/吊销/持久化的债。
  - **拍板 3：先建测试。** `tests/causal-reorder.test.ts`：TLS 网络（暂存只对已认证的 Host 链路生效）上 Root 先收到 Order 的后续事件、后收到创建；断言暂存路径被走到、三台 Host 收敛到同一事件集、无残留暂存——`pending_events` 的任何替代都必须保持它绿。**G2 已完成**：`agentsByMember` 一次索引替换 `teams()`/`rosterEntries()` 里每 roster×每成员的 filter+find，`teams()` 的 Thread 统计按频道一次分组；500 组随机注册表的性质测试证明与旧语义（首个匹配）等价。`pending_events` 退役本身仍需游标复制保证因果顺序（下一轮，带 spec）；G3（supervisor 接管）未做。
  - **未定根因（如实）**：一次全量里 `team-sessions`「disconnect before closure: true」在负载 24 下以 10.8 s 失败，只被预算报告器记下、无失败输出；随后 12 路并行重跑全绿。下次复现先保留输出。
- **全量（第六批后）：** 322 文件 / 1,926 通过 / 2 跳过，零失败；typecheck（含 scripts）干净；`test:release` 19/19（真实 pi/omp worker 在环境里没有 token 时正常）。
- **全量（第五批后）：** 319 文件 / 1,918 通过 / 2 跳过，零失败；typecheck（含 scripts）干净；routing:eval、authority-drill、Web build、`test:release` 见执行账本。
- **全量（第四批后）：** 317 文件 / 1,909 通过 / 2 跳过，零失败；typecheck（含 scripts）干净；routing:eval 67/67；Web build；authority-drill 11/11；`test:release` 19/19。
- **全量（第三批后）：** 313 文件 / 1,898 通过 / 2 跳过，零失败、零 unhandled；typecheck（含 scripts）干净；routing:eval 67/67；Web check+build；authority-drill 11/11；`test:release` 19/19；源码运行的 `cafe daemon start`（空 CAFE_HOME）正常。
- **已修（第四批）：** `team-sessions`「disconnect before closure: true」偶发失败——不是超时，是测试的断线会被 Root 地址回落悄悄恢复（见上）。复现法留作范例：`yes >/dev/null` ×6 占满 CPU，同时 12 路并行跑该文件，日志写 scratchpad；插桩 `recordEvent` 记录 `opts.from` 是否为当前 uplink。教训：第一个看起来对的根因（旧 uplink 派发）即使有确定性测试，也不等于就是这个失败的根因——修后必须在同样的负载下复测。
- **陷阱（新）：** ①语句缓存挂在 `DatabaseSync` 实例的 `prepare` 上，测试的语句录制器替换实例方法仍能看到每次调用；不要改成代理/包装层，否则「稳态 0 次扫描」类门禁会假通过。②调度器在处理器没写响应时回落 404（`/api/baristas` 接受任意方法）。③`startupRepairs` kv：在这个 home 上运行过 Round 92 之前的构建后，要删掉该键让修复重跑。④本环境的 `rm` 是交互式的，脚本里会卡住；用 `mv` 到 scratchpad。⑤改 CLI 命令或注册顺序会让 `tests/fixtures/cli-command-tree.txt` 变化：确认是有意的再用 `npx vitest run tests/cli-command-tree.test.ts -u` 更新。⑥领域对象在 `Store.initialize()` 建表之前构造——DDL（建索引）放在建表处，不要放领域构造函数里。⑦`noUnusedLocals` 已开：拆文件后用 `tsc --noUnusedLocals` 的报错剔除多余 import；脚本也在 typecheck 里，改 Store API 会让它们报错（这是有意的）。⑧本环境的 `cp` 也是交互式别名，脚本里用 `/bin/cp -f`。
- **用户拍板（2026-12-08 第五批之后，原则：整体最优、技术债最小、尽量不要人干预）：**
  1. **拍板 b = 限定范围 token + 环境清理。** 每个 worker 一个只能以该 Barista 身份注册/回复/提问的 token，worker 停即吊销；pi-extension 读到后从 `process.env` 删除；非 team worker 不再继承 daemon 的 `CAFE_TEAM_*`。先写 spec 送独立评审再实现。
  2. **手动 `setRoot` 走完整的断开流程**（`setRootOnline(false)`：摘要接管、状态广播等），再重连。先从代码与 git 历史确认原意，再用确定性用例修。
  3. **先建测试再做两件阻塞项**：三 Host 因果乱序用例 → 退役 `pending_events`；teams 等价性用例 → G2/G3。
  4. **下一轮方向：先测 p99 再重构。** 先做可重复的生产形态负载基准（多 Host、多标签、长历史的 p50/p99）并接入回归门禁，再按数据排序推进 命名 → events/journal 核心 → Supervisor 类（各自先 spec 送审）。
- **必须等人 / 下一轮入口（按顺序）：**
  - **用户拍板（2026-12-08 第六批之后）：** ① worker 隔离 = **收口 `/api/settings`**：token 只在请求带 operator 凭据时返回（Web 已有 operator 凭据机制），同用户读配置文件是写明的边界，不做 OS 用户/沙箱隔离。② 下一轮第一优先 = **events/journal 核心**（spec → 独立评审 → 合并每事件的多次提交，先定 SQLite 与 JSONL 的崩溃顺序；用 `perf-p99` 同负载 A/B 验收）。③ **保留** `journal-append.ts` 句柄缓存（提交合并后文件 I/O 占比上升再复测）。
  0. **第六批之后的入口**：① events/journal 核心 spec（数据：每事件提交次数是 CPU 饱和下的最大项，见第六批；先定 SQLite 事件表与 JSONL 导出的崩溃顺序契约，再合并提交）；② `pending_events` 退役 = 游标复制保证因果顺序 + 保持 `causal-reorder` 绿；③ teams G3；④ 命名（spec 先定 `hostAliases/displayName` 归属）；⑤ Supervisor 类。worker 隔离等你在文末的决定。
  1. **（已拍板并按评审落地为卫生，见第六批）拍板 b：限定范围 worker token。** 分析：`CAFE_TOKEN` 是 worker 自己连 daemon 的凭据（pi-extension、cafe CLI/MCP 都读它），删不掉；真正的债是它是 daemon 的全权 token 且 LLM 的 shell 能读到。建议：每个 worker 一个只能以该 Barista 身份注册/回复/提问的 token，worker 停即吊销；pi-extension 读到后从 `process.env` 删除。另：非 team worker 也会继承 daemon 进程环境里的 `CAFE_TEAM_*` 等变量（评审 M2）。
  2. **按状态继续拆**：roster 持久化（`daemon.rosterBook`）、S6a/S6b（`daemon.rootAddresses`、`daemon.linkTable`）已完成；`uplink`/`children`/`daemonRecords` 按 v9 §4.4 结论留在 Daemon。下一片是命名（先写 spec 定 `hostAliases/displayName` 归属，再送审）。规则见 v9 §4.1。观察（未改）：`setRoot` 主动换 Root 时不走 `setRootOnline(false)`（旧 socket 的 close 处理因 `uplinkSocket !== ws` 提前返回），摘要接管等副作用不触发——是否应触发需要先看设计意图。
  3. **store events/journal 核心**（约 800 行：`appendEvent`/导出/导入/`ensureImported`/各种 read*，v8 提醒的跨域环）——先写 spec 送评审。
  4. **supervisor 类本身**（1,781 行：spawn/guard/日志/team sync）——先写 spec。
  5. 仍等人：`pending_events` 退役（三 Host 因果乱序用例）；teams G2/G3。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录 v9（第四批与第五批另加：S6 peers 两个服务（Root 地址簿、直连表），修换 Root 后旧 uplink 仍派发帧的缺陷、定位并修掉 team-sessions 负载下偶发失败（测试断线不持久）、roster 持久化成服务、Root CAS 判定纯函数化、主机地址规则纯函数化）：启动 4.3 s → 0.94 s @20k、扇出 12×+、写路径 3.8×、CLI 冷启动 0.25 → 0.16 s、registry 增量按发布类编码一次、统一出站视图（修 full=1 报告截断）、修 loose roster 别名缺陷、store 十个领域与路由表、daemon.ts 四个服务 + 两个纯模块、cli/main.ts 3,173 → 124 行、supervisor 2,099 → 1,781、noUnusedLocals 与 scripts 类型检查门禁（修 5 个早已坏掉的脚本）、两次独立评审共 3 个 CRITICAL 的处置。仍无全仓减半、无生产 p99。
  - #321/#323/#325/#327–#330 → 无新结案证据。

### Round 91 — #319 v8 第一批（写路径/复制/传输热点 + 首个领域切片，含独立评审返工）

- **Resume here.** 先看 [v8 总纲](../superpowers/specs/2026-12-08-cafe-architecture-master-plan-v8-design.md)（§9 是独立评审记录与逐条采纳）、[本轮执行账本](../superpowers/plans/2026-12-08-round-91-execution.md)。接手时现查 `git log --oneline -10`、`git status --short --branch` 与运行进程；不要按文档抄 HEAD 或部署状态。
- **用户拍板（2026-12-08 第二轮）。** 优先级 性能 > 技术债少 > 算法好 > 好维护 > 代码量少；遇到必须等人的事就跳过继续做别的；spec 过独立 subagent 评审再实现；每阶段一笔 commit；全部完成后 local merge 到 `main` 并 push 一次。
- **本轮实测兑现（都是「不随历史变坏」，不是全仓 100×）：**
  - `putThread`（2,000 Thread / 52 参与者）**4.44 ms → 0.18 ms**：频道活动时间改成写时盖章（只在删除/换频道/时间回退时重算），参与者集合先比对、差量用 `json_each` 一条 SQL。
  - 复制 tick：`recentThreadsForReplication` 用 `threads.terminal` 生成列+覆盖索引（0.71 → 0.15 ms）；500 次 `originsOf` 合并成一条 `IN`（5.87 → 0.53 ms）。
  - `fullLatestReply` 从「解码整条 Order」改成索引点读（0.67 → 0.03 ms @500 事件）。
  - `exportLagSeq` @10,000 Thread 4.24 ms → ~0.002 ms（写时计数，四条路径各有 oracle 用例）。
  - `/api/*` JSON 压缩：线上 `/api/snapshot` 90,834 B → 17,804 B；CJK 200 Thread 摘要 143×。
  - `snapshot` 的子 Thread N+1 改成一次批量（`childrenForParents`，保留 threadScoped 的 `parent_order_id` 分裂）。
- **结构：** 第一个 `store/inbox.ts` 领域切片 + 收紧的 `architecture-boundaries`（store 领域不许 import 组合根/daemon/server）；`server.ts` 的请求原语搬到 `api/http.ts`；supervisor 的原子写搬到 `proc/atomic.ts`；删两个零调用包装与一个重复类型成员。
- **独立评审的三个 CRITICAL 与处置（务必先读 v8 §9）：**
  1. **A6 排序语义**：`facts.finalReply` 是「最后追加」，不是「时间最晚」。已新增 `latestFinalReplyByTime`（`at DESC, seq DESC`）给读者，`finalReply` 保持原契约给 `recover`。乱序 backfill 用例在 `tests/latest-final-answer.test.ts`。
  2. **B3 删除**：`events` 无正文索引列，「短查询走索引且命中集合不变」不可兼得；保留「全扫 + budget + 如实 truncated」。
  3. **D 鉴权拆两层**：`api()` 只做 transport/loopback/token；operator/isRoot/body 前置在 handler。静态策略表达不了 `/api/metrics` 的 loopback **OR** token 等 8 处例外。
- **全量：** 305 文件 / 1,873 通过 / 2 跳过，零失败、零 unhandled error；`typecheck` 干净；墙钟 248.6 s → **120.9 s**。
- **shutdown 竞态已定位并修完（不要再当成已知遗留）。** 症状是全量里偶发 1–2 个 unhandled `database is not open`，`it()` 全绿所以容易忽略。根因：`flushBackfill` 的三个 `await`（`pullThreads`/`pullLagged`/`askAhead`）期间 `stop()` 关掉了 Store，醒来后仍 `saveBackfill()` 写 kv。修法是**每个 await 之后重新检查 `this.stopped`**，不是只在方法入口检查一次；同一形状在 `pullFromChildren` 的 per-host 循环和 `flushBackfillLegacy` 也有，一并加了。复现方式：把 `replication-cursor`/`direct-links`/`e2e` 连跑 6 次，修前 4 次触发；修后 8 次 + 另一组 5 次全干净。**下一轮若再加「await 之后写 Store」的路径，照这个模式加守卫。**
- **必须等人 / 下一轮入口（按顺序）：**
  1. **B3 worker 环境白名单**（v7 遗留）：真实 runtime 依赖哪些变量仍未确认；worker 仍继承 daemon 全量 env（含 `CAFE_TOKEN`）。安全债。
  2. **C 其余领域**：`events`/`threads`/`journal`/`hosts`/`artifacts`/`stats`/`replication` 未拆；**只有组合根开事务**这条已写进 spec 与 `store/inbox.ts` 的注释，下一片照做。跨域环（`replicationLag` 用 events 与 journal 两域）要先想清楚再拆。
  3. **D 路由表**：`api()` 仍是 1,459 行的一串 `if`。拆成 `routes.ts` 时必须同时做两层鉴权，并逐条列出 8 个例外。
  4. **D supervise/cli 其余**：`proc/` 余下（spawn/guard/probe/log）、`team/write-scope.ts`、cli 命令组未拆。
  5. **F2/F3**：本轮核实了 e2e/routing-rules、sse-envelopes/sse-framing、store-order-markers/order-facts 都是**分层互补**，没有可证明的删除对象；F2 实际没删。F3 的 9 个源码子串测试未动。
  6. **E1 teams G2/G3**：证明不了就停在 G1。**E2 `pending_events` 退役**：需三 Host 因果乱序用例。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录 v8 第一批：putThread 24×、复制 tick、传输压缩、`store/inbox.ts` 切片、独立评审的三个 CRITICAL 与处置。仍无全仓减半、无生产 p99、C/D 只做了首片。
  - #321/#323/#325/#327–#330 → 无新结案证据。

### Round 90 — #319 v7 第一批（性能归零 + 稳定性/CLI 缺陷 + 共享队列 + routing/离场切片）

- **Resume here.** 先看 [v7 总纲](../superpowers/specs/2026-12-08-cafe-architecture-master-plan-v7-design.md)（含 §9 独立评审记录）、[本轮执行账本](../superpowers/plans/2026-12-08-round-90-execution.md)。接手时现查 `git log --oneline -10`、`git status --short --branch` 与运行进程；不要按文档抄 HEAD 或部署状态。
- **用户拍板（2026-12-08）。** 优先级：**性能 > 技术债少 > 算法好 > 好维护 > 代码量少**；不关心删多少行，「减半 / 100×」是方向不是硬指标。按 A→E 做；spec 过独立评审；每阶段一笔 commit；完成后 local merge 到 `main`（有冲突要修）并 push 一次；必须等人的事项记入本 handoff。
- **A · 性能归零（3 笔）。**
  - A4 `store.ts` PRAGMA：`synchronous=NORMAL`、`cache_size=-64000`、`mmap_size=256MiB`、`temp_store=MEMORY`。**注意**：NORMAL 只保证进程崩溃一致，断电可能丢最后一次 commit（权威是 JSONL，可重导入）——必须等人确认。
  - A1 `GET /api/metrics`：只把昂贵的 `eventAuthorityMetrics()` 移出 `/api/health`；廉价 metrics 留 health。**整移会断端口**（评审 C1，CLI `status --json`、订阅/存活测试）。鉴权 = loopback 或 daemon token。
  - A2/A3 `events_totals` + `origin_seq_max` 两张派生表，由 **SQLite 触发器**在 append / import-upsert / delete 三种变更上精确维护；`chars` 沿用 `LENGTH()` 字符语义（CJK 不变）；`eventsTotalsBuilt` kv 标记让空 home 不被误判「未建表」；`deleteThreads` 清两张表。`originsOf`/`replicationLag`/`quarantined` 全部 O(1)。
  - **实测**：`eventsMetrics()` @100k 175 ms → **~1 ms**；`replicationLag()` 18.3 → **0.44 ms**。`tests/event-totals.test.ts` 用全表 oracle 钉住七种变更序列。
- **B · 稳定性与 CLI（4 笔）。**
  - B5 `GET /api/artifacts/orphans` 曾被 `:id` 正则抢先拦截（`cafe artifacts report`/`gc` 404）；两条 orphans 路由移到 `:id` 之前。`/api/events` 改为**先 subscribe 后 replay** 并按 id 去重（旧的先 replay 会丢 drain 期间到达的 live 事件）。
  - B6 `team prune` 删除子命令 `--json`（曾被根命令吞掉、JSON 后追加人读行），改读全局 `JSON_OUT`；`barista run`/`session-host` 的 scheme 剥离统一为 `/^https?:\/\//`；`wait` 帮助文案写明「完成才 exit 0」。
  - B4 `deleteThreads` 的 `rmSync` 移到 COMMIT 之后（旧的在事务内，回滚会留「行在、文件没了」）。
  - B1/B2 supervisor：探针改为 `detached:true`，超时 SIGTERM 其组（探针新 SIGTERM handler 走 `finish()->killGroup`）再 SIGKILL；`killVerifiedGroup` 只在持有活 child 且 `readProcessGroup(pid)===pid` 时允许无 `startedAt` 的兜底，`reapStale` 仍严格。
- **C · 算法与公共方法（2 笔）。** C2 `packages/cli/src/queue.ts` 的 `OrderQueue`（存储 + ack + cancel + drain + stopBeat）收敛 serve/bridge/session-host 三份骨架，调度策略留调用方；先加 `serve` 并发用例（1.2 s×2 / concurrency 2 < 2 s）。C1 `orders/routing.ts` 的 `frontDoorDecision`/`broadcastDecision`/`channelFailure`/`escalationDecision` 纯函数，失败码与文案逐字保持；`routing:eval` 67/67。
- **D · 离场切片（2 笔）。** D5 删零调用的 `readNewestEvents`/`debugIndexedCount` 与死字段 `commitAuthority`/`authorityScans`（`findLastEvent`/`openThreads` 仍被测试用，保留）。D1 首个 store 领域切片 `store/search.ts` + `store/core.ts`（Store 保留同名委托，零调用方改动）。
- **必须等人（本 session 未做）。**
  1. **B3 worker 环境白名单**：worker 仍继承 daemon 全量 env（含 `CAFE_TOKEN` 与云凭据）。real runtime 可能依赖 `HOME`/`XDG_*`/模型 key，需先确认可丢集合。安全债，已记录。
  2. **A4 断电语义**：确认 `synchronous=NORMAL` 可接受，或改 `FULL`。
  3. **D1 其余领域拆分 / D2–D4**：store 的 journal/threads/hosts/recipient 需先列全 `core.ts` 接口；server/supervisor/cli 拆文件本轮未做。
  4. **E1 teams G2/G3**：证明不了就停在 G1（v6 规则）。
  5. **E2 `pending_events` 退役**：留到下一轮（用户已定），需三 Host 因果乱序用例。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录 v7 第一批：性能归零（eventsMetrics 175→1 ms）、A/B/C/D 切片；仍无全仓减半、无生产 p99、无 D2–D4/E1。
  - #321/#323/#325/#327–#330 → 无新结案证据。

### Round 89 — #319 v6 第二批（P1.4/P1.5 落地，P2 游标复制上线，P3 G1）

- **Resume here.** 先看 [v6 总纲](../superpowers/specs/2026-12-07-cafe-architecture-master-plan-v6-design.md)（§9 评审记录）、[本轮执行账本](../superpowers/plans/2026-12-07-round-89-execution.md)。接手时现查 `git log --oneline -10`、`git status --short --branch` 与运行进程；不要按文档抄 HEAD 或部署状态。
- **用户拍板（2026-12-07）。** 按 A→F 顺序：先补断言，再搬 P1.4/P1.5，再做 P2 三链路，再做 P3 G1；每段一笔 commit；全部做完后 local merge 到 `main` 并 push 一次（本轮授权已用）；必须等人的事项记录在此。
- **A：先补断言（控制臂）。** `tests/doctor-write-effects.test.ts`（4 条）钉住 `doctor()` 的三处写副作用顺序：`daemons()` 刷新自身记录、`refusals()` 只忘掉超时那条及其独占记录、`mirrorOf()` 只在副本关闭时丢 set-aside 标记。`tests/order-shell-timers.test.ts`（3 条）钉住 `stop()` 清空全部 Order 计时器、`recover()` 不重装 grace。两条都在搬移前的实现上先绿，搬移后作为回归门禁。
- **B：P1.4 `src/health.ts`。** `doctor()` 从 140 行字符串拼接改为「先收集快照、再交给纯视图」：`machineChecks(snapshot)` / `tlsCheck(snapshot)` 不读 Store、不读时钟、不碰网络。三处写副作用留在 `Daemon` 且留在快照之前。`tests/health-view.test.ts`（6 条）不启 Daemon 就能钉住检查顺序与文案。`daemon.ts` 净 −110 行。
- **C：P1.5 `src/orders/shell.ts`。** `OrderShell` 拥有 `Tracking.timers`/`.deadline`/`.grace`，`input()` 是唯一入口（reduce → runEffects → syncTimers），`armFromState` 只按折叠后的状态装 ack/heartbeat/deadline、永不重装 grace。Daemon 只保留「effect 的含义」（emit/dispatch/probe/close/replacement 重试）经 `OrderShellDeps` 注入；`stop()`/`finishTracking` 统一走 `clearAll`。`host-assignment-relay` 观察的接缝从 `daemon.armAck` 移到 `daemon.orders.armAck`（断言不变）。
- **D：P2 游标复制（本轮重头）。** `thread/events-since` 在 Root↔子两端都实现；`thread/replication-state` 让子端知道 Root 比自己多（丢掉的实时 push 不会在本地留痕，只有对端能说）。接收端按 origin 分页拉取后**按事件时间 k 路归并**再应用——owner 的 `order.closed` 写在它得知 recipient 回复之后，逐个 origin 排空会让 close 先落地而被 close-order 规则丢弃。游标对**每个被消费的 envelope** 前进（合法跳过的事件仍占位置，否则永远重试）。补了 2 秒重试循环覆盖「重连时对端尚未就绪」。`ordered-replication-v1` 移回广播；不广告它的旧 peer 走 push 降级，那条路径的去重也从「回读窗口」改成主键点查。
- **D 的验证。** `tests/replication-cursor.test.ts`（4 条）覆盖 Root→子、子→Root、幂等重放、游标只前进到已应用位置；判据是 `(origin_host, origin_seq)` **位置集合相等 且 跨过事件数 > 0**（不是 `replicationLag()==0`，空历史也返回 0）。`direct-links` 的 #31 用例改写为位置契约，`protocol-auth` 的能力位断言随之更新。
- **E：P3 G1 `src/teams/roster-store.ts`。** `teamContentHash`、`persistRosterFile`（文件 fsync + 目录 fsync 的原子写）、`rosterSupersedes`、`rosterCursor`、`releaseRosterPins`、`tombstoneOf` 从 daemon 抽出为纯函数，`team/upsert` 与 durable CAS 两条写路径共用一份。**故意停在 G1**：G2/G3（liveRosters/teams/rosterEntries 三处 join 等价、supervisor 接管）现有测试给不出等价证明，v6 计划规定证明不了就停。
- **验证。** 全量 **298 文件 / 1,843 通过 / 2 跳过**，零失败；`typecheck` 干净；`routing:eval` 67/67；Web build 通过；`authority-drill` 11/11；`sim-hosts.sh` 六步全过（step 4 补齐后 Root 2 条 Thread）；`perf:matrix` 复测 append @100k 0.335 ms、`readOrderClose` @100k 0.031 ms、`channelStats` @20k 0.013 ms。
- **生产 home。** 已用新代码重启本机 Root：`/api/health` ok，14 Thread / 77 事件，`exportLagSeq 0`、`importSkipped 0`、`importConflicts 0`、`quarantined 0`、`replicationLag []`；`cafe doctor` 无失败（1 条既有 warning）。无破坏性 schema：`replication_cursor` 表 P2.1 已有。
- **账本（如实）。** `daemon.ts` 从 8,542 降到 **8,483**；新增 `health.ts` 227、`orders/shell.ts` 202、`replication.ts` 164、`teams/roster-store.ts` 93；产品总行约 44.0k（搬移为主，净减很小）。本轮买的是结构、一份实现和可证明的复制语义，不是行数。真正的减量仍要等 P4/P5。
- **必须等人 / 下一轮入口（按顺序）。** ① P4 routing 抽取（`decide(order, ctx)` 纯函数；失败码与 reason 字符串逐字保持；`hasOrderRoute` 的五个调用点 guard 逐个具名化，不合并）。② P5 runtime 队列共享骨架（先补 `serve` 多并发用例；调度策略、取消机制、idle gate、`markDispatched` 时机全部留调用方）。③ P3 G2/G3：要先把三处 join 的等价写成用例，否则不动。④ `pending_events` 的退役：游标复制已上线，因果乱序仍需三 Host 专项用例后才能删。⑤ v7 总纲候选：`server.ts`(1,587)/`supervisor.ts`(2,123)/`store.ts`(2,629)/`cli/main.ts`(3,168) 的职责切分，是「删一半」唯一还剩的真实空间。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录 P1.4/P1.5/P2.2/P3-G1 落地、游标复制的三条完成判据、k 路归并与「游标随消费前进」两个非显然决定。仍无全仓减半、无生产 p99、P4/P5 未动。
  - #321 → keep open. 无新的持久提交链证据。
  - #323 → keep open. 启动仍按需导入；`recover()` 全量契约未在大库复测。
  - #325、#327–#330 → 无新结案证据。

### Round 88 — #319 v6 总纲（第一批：承诺的复杂度变成真的）

- **Resume here.** 先看 [v6 总纲（含 §9 独立评审记录）](../superpowers/specs/2026-12-07-cafe-architecture-master-plan-v6-design.md)、[本轮执行记录](../superpowers/plans/2026-12-07-round-88-execution.md)。接手时现查 `git log --oneline -10`、`git status --short --branch` 与运行进程；不要按文档抄 HEAD 或部署状态。
- **用户拍板（2026-12-07）。** 路线 B：先写 v6 总纲，按骨架重排阶段；**runtime 适配层合并在范围内**；spec 过独立 subagent 评审后再写 plan 并实现；每阶段一笔 commit；全部完成后 local merge 到 `main` 并 push 一次。遇到必须等人的事项记录在此。
- **发现两处真实的"承诺未兑现"（不是优化）。** ①`nextOriginSeq` 的 `MAX(origin_seq)` 没重复 partial index 的谓词，SQLite 全 Thread 扫索引：append 10k 事件 0.81 ms、50k 事件 4.12 ms，随历史线性增长。补上谓词后 0.38 ms 且 10k/50k 相同。**Round 86 记录的"append 已平坦"是错的**——那次测量没覆盖这条路径。②`readOrderClose`/`readOrderEvents` 用 OR 跨 `order_id` 与 `previous_order_id`，planner 退回全 Thread 扫（10k 事件 3.13 ms）；拆成两个 `UNION ALL` 半查询后各走自己的索引（0.03 ms）。
- **点读不再解码整条 Thread。** `thread()` 的 `openingBody`（#291）改为一条索引行（`openingOrderBody`）；`history()` 的候选行改为 200 行分页、命中即停（`readMatchingEvents`）；澄清补齐的成员判断改主键点查（`existingEventIds`）。
- **两个按事件计费的热点。** meta 缓存淘汰改 1.25×/0.5× 迟滞（旧实现缓存一超限就每个事件排序全部 meta）；registry delta 只写 `upsert`/`remove` 里的行（旧实现每次重读并序列化全 registry）。
- **无界内存两处。** Thread SSE 流的 id 去重集封顶 4096（旧实现随连接寿命无限增长；`sse-backpressure.test.ts` 证明不能用 seq 代替 id 集，因为它用假 daemon 驱动 handler，事件不在 store 里）；跟进投影扫描只选无进度行或 `complete = 0`（旧实现每分钟从头扫全部 Thread）。
- **列表聚合改增量。** `channelStats`/`channelOutcomes` 由全表 GROUP BY 改为每频道计数行，`putThread`/`deleteThreads` 维护；时间列在删除或换频道时用索引 MAX 重算，所以是精确值而不是"只增不减"的戳。20k Thread 实测 9.0 ms → **0.012 ms**。`channelStatsFromTable`/`channelOutcomesFromTable` 保留为一次性重建与测试 oracle。
- **确定性门禁（替代计时断言）。** `tests/query-plans.test.ts` 用 `EXPLAIN QUERY PLAN` 断言 5 条热路径走索引；`tests/channel-stats.test.ts` 在七种变更序列下比对增量计数与全表答案；`scripts/perf-matrix.ts`（`npm run perf:matrix`）是固定负载矩阵，只报告不作门禁。
- **P1 前三是搬移，不是减量。** `src/net/addresses.ts`、`src/artifacts.ts`、`src/mirrors.ts` 从 `daemon.ts` 原样搬出（−824 行），但新模块 +548 行，**净 −276**。评审指出 v6 初稿把搬移算成减量（写成 −1,030），已改为"只有删除/去重计入"，总量下修到 −1,180~−1,970。
- **没做，以及为什么。** ①`src/health.ts` 与 `src/orders/shell.ts`：评审核实 `doctor()` 会改写 Host 记录、清理过期 refusal、可能持久化 `dropMarks`，shell 拥有 `Tracking` 计时器且只在 `stop()` 清理、由 `recover()` 重建——都不是机械搬移，搬运前要补"计时器不泄漏""记录清理时序"的断言。②P2 游标复制：单元测试证明不了"断线→写入→重连→集合相等"，要在 `sim-hosts.sh` 三 Host 跑；`ordered-replication-v1` 仍在 `UNIMPLEMENTED_FEATURES`。③P3–P5 依赖上述两项。
- **验证。** 全量 **294 文件 / 1,826 通过 / 2 跳过**，零失败；`typecheck` 干净；`routing:eval` 67/67；Web check + build 通过；`authority-drill` 11/11；`cafe doctor` 1 条既有 warning、无失败。新增的 5 条查询计划断言与 3 条计数等价断言是本轮的回归门禁。首次全量曾红过 `sse-backpressure.test.ts` 5 条——该文件用假 daemon 驱动 handler，事件不在 store 里，证明"用 seq 代替 id 集"不成立；改为保留 id 集并封顶 4096 后全绿。
- **生产 home。** 已用新代码重启本机 Root：`/api/health` ok，14 Thread / 77 事件，`exportLagSeq 0`、`importSkipped 0`、`importConflicts 0`、`quarantined 0`、`replicationLag []`、`recoveredOpenOrders 0`；`cafe doctor` 无失败（1 条既有 warning）。无 schema 破坏性变化：`channel_stats` 是新建表，旧 home 首次读时回退到全表并可由 `rebuildChannelStats()` 补建。
- **已 push。** `main` 已推送到 `origin/main`。本轮从 `c7c8413` 起共 16 笔 commit：1 笔地址助手、1 笔 attachments、1 笔 mirrors、1 笔测试清理、6 笔性能/缺陷修复、6 笔文档。
- **账本（如实）。** 本批**不是减量批次**：产品行数净增约 +180（计数器 + 测试辅助），删了两个真冗余测试块（−169）并新增 247 行门禁。买的是"承诺的复杂度真的成立"，减量要等 P1.4/P1.5、P3、P5。
- **必须等人 / 下一轮入口（按顺序）。** ①P1.4/P1.5 先用断言钉住 `doctor()` 的写副作用与 shell 的计时器所有权，再搬。②P2 在 `sim-hosts.sh` 三 Host 上做游标复制三链路（Root→子、子→Root、离线直连）× 明文/TLS，完成判据是 `(origin_host, origin_seq)` 集合相等**且跨过事件数 > 0**（`replicationLag()==0` 在空历史上也成立）。③P3 teams G1（机械）→ G2/G3（语义，证明不了就停在 G1）。④P4 routing 抽取是搬移，减量只来自删除重复 helper。⑤P5 runtime 队列：只合存储/ack/cancel/drain/stopBeat，调度策略、取消机制、idle gate、看门狗、`markDispatched` 时机留在调用方；先补 `serve` 多并发用例。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录 v6 总纲、独立评审的 2 个 CRITICAL 与 6 处措辞修正、两处查询计划缺陷的实测读数、P1 前三块的净行数（−276，不是 −1,030）。仍无跨 Host 复测、无全仓减半、无生产 p99。
  - #321 → keep open. 无新持久提交链证据。
  - #323 → keep open. 启动仍按页导入；`recover()` 全量契约未在大库复测。
  - #325、#327–#330 → 无新结案证据；P3–P5 未动。

### Round 87 — #319 Phase 3：OrderCore（一份状态转移，实时与重放共用）

- **Resume here.** 先看 [Phase 3 设计（rev.3，含两轮独立评审）](../superpowers/specs/2026-12-07-cafe-order-core-phase3-design.md)、[执行记录](../superpowers/plans/2026-12-07-round-87-execution.md)、[实施计划](../superpowers/plans/2026-12-07-phase3-ordercore.md)。接手时分别现查本地 `main`、远端 `main` 与运行进程；不要按文档抄 HEAD 或部署状态。
- **用户拍板（2026-12-07）。** 改序：先 Phase 3 再收尾 Phase 2。理由是独立评审提出并经对码核实——`reduce` 只依赖本地 `seq`、与跨 Host 复制正交，减量全在 Phase 3。本轮授权：做完、local merge 到 `main`、push 一次。
- **能力广播缺陷已修（`d8c766c`）。** `ordered-replication-v1` 曾通过 `CURRENT_FEATURES` 广播，但 `thread/events-since` 没有 handler。现由 `UNIMPLEMENTED_FEATURES` 排除，wire 名保留；P2.2 落地时移出。当前没有代码读该 flag，故障是前瞻性的。
- **控制臂先于实现（`95c0822`）。** `scripts/capture-order-recovery-answers.ts` 从**改前** `recover()` 录制 11 个对抗 journal 的答案到 `tests/fixtures/order-recovery-answers.json`；`tests/order-recovery-answers.test.ts` 重放。三处「旧恢复语义 → 实时语义」的差异以 `INTENDED_CHANGES` 显式声明（declined 非 target、failed-after-replied、clarification host 过滤、已结算不再留 deadline 计时器）。**fixture 不重录**；未声明的差异即回归。
- **纯 reducer（`5a5ebfe`）。** `packages/daemon/src/domain/order-core.ts`：`reduceOrder(state, input, ctx) → { state, effects }`。输入 = event / timer / command（dispatch-start、dispatch-verified、fail-target、ensure-target、cancel、finish）/ resume；效果 = emit、close、dispatch、probe、arm-ack、arm-heartbeat、retry-ack、clear。无 Store/Peer/时钟/计时器；`armDeadline` 的算术整体搬入。23 条单测覆盖行为清单。
- **实时与重放共用（`ca2eb42`）。** `track`/`targetFailed`/`finishGrace`/`finishOnDeadline`/`maybeClose`/`close` 删除；所有事件、计时器与命令走 `orderInput`。重放是纯 fold（不执行 dispatch/emit），`resume` 保留「仍有 acked 才注入 now」，`finalizeReplay` 补 needsHuman→done、无 decision→failed+restart reason、已结算→close，`armFromState` 只装 pending 的 ack/acked 的 heartbeat/replacement 重试，**不装 grace**。
- **ThreadMeta 创建收敛（`2f38d22`）。** `domain/thread-state.ts` 的 `newThreadMeta` 成为唯一创建处；`updateMeta` 不再内联字面量。
- **验证。** 全量 **293 文件 / 1,832 通过 / 2 跳过**，零失败；typecheck 干净；`routing:eval` 67/67；Web check + build 通过；`authority-drill` 11/11。process 组 `cli.test.ts` 的 #120 一例在并发全量中超时一次，隔离通过——既有的资源竞争现象。
- **生产 home。** 已重启本机 Root（新代码）：`/api/health` ok，14 Thread / 77 事件，`exportLagSeq 0`、`importSkipped 0`、`importConflicts 0`、`quarantined 0`、`replicationLag` 空，`recoveredOpenOrders 0`；`cafe doctor` 无失败（1 条既有 warning）。无 schema/协议变化，无需迁移窗口。
- **账本（实测）。** 产品 42,885 → **43,247（+362）**、测试 36,693 → 36,998（+305）、`daemon.ts` 9,021 → **8,956（−65）**、`order-core.ts` +396、`thread-state.ts` +36。**如实说明：本轮净增。** 增量是 reducer 的显式类型/效果分类与单测；买的是单一实现与可证明的重放等价，不是行数。
- **刻意的取舍。** 不合并 ThreadMeta（持久投影 vs 内存投递状态）；重放统一取实时语义（旧 `recover()` 有 5 处真实分叉）；P2.2 仍未做。
- **下一轮入口（按顺序）。** ① P2.2 游标复制（三个缺口；同时把 `ordered-replication-v1` 移回广播）。② P2.3：`stagePendingEvent` 包 `BEGIN IMMEDIATE`；`pending_events` 触发改游标。③ Phase 4 客户端收敛。④ 性能臂：`getOrderAssignment` 实测已平坦（1k→50k 事件 0.037→0.064 ms，索引命中），不再是热点；`channelStats` 全表 group-by 与启动六趟扫描仍是候选，须先钉负载矩阵。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录 Phase 3 的 OrderCore 落地、控制臂方法、两轮评审修订与实测账本。无跨 Host 复测、无全仓减半、无生产 p99。
  - #321 → keep open. 无新持久提交链证据。
  - #323 → keep open. 启动首次读仍是分页导入；通用断线重投未验收。
  - #325、#327–#330 → 无新结案证据；Phase 4 未动。

### Round 86 — #319 Phase 2 起步（P2.0 写路径 O(1) + P2.1 复制位置）

- **Resume here.** 先看 [v5 总纲与评审记录](../superpowers/specs/2026-12-07-cafe-architecture-master-plan-v5-design.md)、[本轮执行记录](../superpowers/plans/2026-12-07-round-86-execution.md)、[P2.2 计划](../superpowers/plans/2026-12-07-p22-cursor-replication.md)。接手时分别现查本地 `main`、远端 `main` 与运行进程；不要按文档抄 HEAD 或部署状态。
- **用户拍板（2026-12-07）。** 顺序先 Phase 2（跨 Host 复制）再 Phase 3（`OrderCore`）。本轮授权：做完整轮、local merge 到 `main`、push 一次。
- **实测缺陷（本轮修的，不是设计推测）。** ①`readJournalFile` 的页预算写成 `next - from`，而 `next` 只在消费整行时前进——**「每次访问 2 MiB 有界导入」从来没有生效**，任何首次读都是整文件同步解析。②`importFile` 只读一页就把整文件签名记成「已导入」，修好①之后会**静默截断** >2 MiB 的 Thread；现在签名只在 `page.complete` 时写，导入调用循环到 EOF。③`exportEvents` 每次 append 对整文件算 SHA-256。④导入时每行一次 `MAX(origin_seq)`，12,000 行 17.8 s。
- **修复后实测（单 Thread，500 B 事件）。** append 中位：0.54→3.72 ms（1k→9k，线性）变成 **0.29→0.28 ms（平坦）**；12,000 行首次导入 17.8 s → **0.26 s**。门禁是确定性的（`journalIoStats` 字节/哈希调用=0），不是计时比值。
- **P2.1 复制位置。** `events` 增加 `origin_host`/`origin_seq`，唯一键 **`(thread_id, origin_host, origin_seq)`**；`replication_cursor`、`readOriginEventsSince`、`advanceReplicationCursor`、`originsOf`、`replicationLag`。pair 由**产生**事件的 Host 分配并**写回 envelope**，随 fan-out 与导出传播；接收方保留原值不重编号。位置冲突抛错，`event_id` 去重不变。`/api/health.metrics.eventAuthority.replicationLag` 给出每个 `(Thread, origin)` 的落后量。
- **评审（4 CRITICAL）。** 独立子代理抓到的都已修或写进 spec：索引缺 `thread_id`（实现时真踩中，`direct-links` 红）、中继重编号、页预算从未生效、游标设计的三个缺口（新 origin 发现 / 在线实时触发 / child→Root 方向）。**P2.2 因此没有实施**——照初稿会静默漏事件。
- **P2.2 的三个必做缺口（下一轮入口）。** ① 新 origin 发现：`threadEventsSince` 响应必须带 `origins[]`，或 Root 快照带 origins。② 在线实时触发：`daemon.ts:1622`、`7694` 两处即时推送要改走 `publishRecordedEvent` 的 `threadEvent`，否则删掉 `threadBackfill` 后报告要等重连。③ child→Root：子 Host 重连时先发「我有这些 Thread 的新事件」摘要，Root 再按 origin 拉。
- **评审建议的另一种顺序（未采纳，已记录）。** 评审论证 `reduce` 只依赖本地 `seq`、与跨 Host 复制正交，建议 2a（P2.0/P2.1）→ Phase 3（本地 reducer）→ 2b（游标复制）。论证成立；下一轮若想更早拿到减量，应先切 Phase 3。
- **验证。** 全量 **291 文件 / 1,796 通过 / 2 跳过**，零失败；`typecheck` 干净；`routing:eval` 67/67；Web check + build 通过；`node scripts/authority-drill.ts` **11/11**。process 组（`bridge`、`cli-*`）在并发跑全量时会因资源竞争间歇失败，隔离运行均通过——这是既有现象，不是本轮引入。
- **账本。** 产品 42,625 → 44,736（**+2,111**）、测试 35,767 → 36,693（+926）、`store.ts` 2,226 → 2,438、`daemon.ts` 9,008 → 9,021。**本轮是净增**：增量全是 P2.1 的新功能与测试；删臂属于 P2.2 与 Phase 3，本轮一条旧臂都没删。P2.0 单独看净增约 10 行，但把 append 的历史斜率从线性变成平坦。
- **生产 home。** 已重启本机 Root（新代码）：`/api/health` ok，按需导入 14 个 Thread / 77 事件，`exportLagSeq 0`、`importSkipped 0`、`importConflicts 0`、`quarantined 0`、`replicationLag` 为空；`cafe thread` 对真实历史读出完整内容；`cafe doctor` 无失败（1 条既有警告）。**没有做迁移窗口**——新 schema 是 `ALTER TABLE` 加列，旧行由第一次读补位置。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录 P2.0 的三个实测缺陷与修复读数、P2.1 复制位置、评审的 4 CRITICAL 与修订。无跨 Host 复测、无全仓减半。
  - #321 → keep open. 无新持久提交链证据。
  - #323 → keep open. 启动仍不重扫，但 `recover()` 全量契约未在大库复测。
  - #325、#327–#330 → 无新结案证据。

### Round 85 — #319 Phase 1：单一权威（SQLite 读模型，JSONL 导出）

- **Resume here.** 先看[v4 总纲与评审记录](../superpowers/specs/2026-12-07-cafe-architecture-master-plan-v4-design.md)与[实施计划](../superpowers/plans/2026-12-07-cafe-single-authority.md)。接手时分别现查本地 `main`、远端 `main` 与运行进程；不要按文档抄 HEAD 或部署状态（写这份 handoff 的提交本身就会改 HEAD）。
- **用户拍板（2026-12-07）。** 方向 A：单权威 + 单内核；**JSONL 最终定位为导出，允许滞后**；"值得就做"的 worker 化列入 Phase 5 带门；本轮 spec → 独立评审 → plan → 全量实现，产出 local merge 到 `main` 并 push（本轮授权已用）。
- **核心决定。** 四个"因为日志不是查询库"而存在的补偿结构全部删除，而不是优化：反向扫描、`journal-index` 内存索引、`order_facts` 派生投影、字节偏移读取。`events` 一表即读模型。
- **写路径。** `appendEvent` 一个 `BEGIN IMMEDIATE` 事务是提交点（冲突检查 + 事件行 + 分配子表 + 导出水位），提交后把 `seq > export_seq` 的行按序追加到 JSONL。导出失败只记日志与计数、不抛错、不推进水位——审计文件下次续写，不会缺行。
- **列。** `event-columns.ts` 是唯一映射：`type/agent_id/assignment_id/previous_order_id/target_agent_id/child_thread_id/from_host/clarification_recipient/source/text_hash/needs_human/final/**final_answer**/audit_only/awaiting_owner/protected/status`。`final_answer` 是 `orderReplyView(...)?.final === true` 的索引化形态，不是单一字段的复制。`event_assignments` 子表保存 replacement 携带的多值 assignment。
- **读路径。** 全部 SQL。`readEventsSince` 是"最后一条 `at < since` 之后的后缀"（**不是 `at >= since`**）；`readEventsPage` 的 `hiddenHeartbeats` 只算页与停止点之间；Order 读一律带 `thread_id`。
- **导入。** 没有迁移窗口，也没有 `store.authority` 开关。`ensureImported` 每次访问比对文件签名，变了就分页导入（每访问 2 MiB 整行边界），仅在已导入前缀哈希未变时续读。未导入 Thread 的第一次读是 `O(文件)`，这是历史数据的一次性代价；稳态启动只付 `stat`。**这条与 R84/spec 初稿的"启动全量导入"不同，是评审后改的。**
- **没有 creation 的 Thread。** 创建行不可解析时，读会返回一个永远关不掉的孤儿单。`Store.threadHealth` 与 `metrics.eventAuthority.quarantined` 报出来；**尚未做到拒绝服务**（见下）。
- **保留 `pending_events` / `replayAssignmentEvents`。** 评审证明它们承接的是**跨 Host 因果乱序**（routed 早于 created、reply 早于 delivered），不是"行未写"，本地事务替代不了。退役条件写在 Phase 2（游标复制）的硬门里。
- **验证。** 290 文件 / 1,784 通过 / 2 跳过（合并树 289 文件 / 1,783 通过，多出的一个是删除的临时文件）；`typecheck` 干净；`routing:eval` 67/67；Web 构建通过；`node scripts/authority-drill.ts` 11/11。**新增控制臂** `tests/journal-answers.test.ts`：从改前实现录制 8 个对抗性 journal 的全部读答案，实现换代后必须原样通过，不得改 fixture 迁就。
- **实测减量。** 产品 43,493 → **42,625**（−868）；测试 37,059 → **35,767**（−1,292，5 个文件）；`store.ts` 2,503 → 2,226；`daemon.ts` 8,997 → 9,008。比 v4 初稿的估值小得多——初稿把"以后可能删的"算进了本轮。真实减量在 Phase 3/4，不在存储层。
- **生产 home。** 已按用户事先同意重启：切换前备份到 `~/.cafe-backup-2026-12-07/`（`cafe.db` + `sessions.tar.gz`）。重启后 `/api/health` 正常，`eventAuthority` 显示按需导入（读过的 Thread 才导入：12→14）、`exportLagSeq 0`、`importSkipped 0`、`importConflicts 0`、`quarantined 0`；`cafe threads` 与 `cafe thread <id>` 对真实历史单读出完整内容。**注意：新代码不再有"回退到 jsonl 权威"的开关**，回退只能靠快照。
- **下一轮入口（按顺序）。** ① 乱序 relay 的正向重放：`tls-bootstrap`、`host-assignment-relay`、`followup-recovery` 三处场景，在删除 `pending_events` 前必须改造成游标复制的正向用例。② Phase 2 游标复制（`(origin_host, origin_seq)` + 每 Host 每 `(thread, origin)` 游标），做完才能退役 staging 与 C/D 的 push 三态。③ 坏行是 `order.created` 的 Thread：把 `threadHealth` 从"报告"升级为"拒绝当权威服务 + 隔离标记"。④ 两个 Store 句柄 / Connector CLI 并发：`busy_timeout` 已有 5 s，超时后的重试语义未测。⑤ `readMatchingEvents` 仍可被任意谓词调用；`history()` 已传类型收窄，其余调用点待核。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录 Phase 1 单权威落地、删四臂、冻结答案表、按需导入、减量实测。无全仓减半、无生产 p99、无跨 Host 复测。
  - #321 → keep open. SQLite 已是唯一权威，但没有真实断电演练、没有跨 Host 同级性能、没有回退脚本。
  - #323 → keep open. 启动首次读仍是 `O(文件)`（分页）；通用断线重投未验收。
  - #325、#327–#330 → 无新结案证据；`daemon.ts` 方法数未降，Phase 3 才动。

### Round 84 — #319 P2：SQLite 事件权威与有界启动

- **Resume here.** 先看[P2 设计](../superpowers/specs/2026-12-07-cafe-p2-authority-design.md)（含 2026-12-07 独立评审的 3 CRITICAL / 6 IMPORTANT 修订记录）、[计划](../superpowers/plans/2026-12-07-cafe-p2-authority.md)、[隔离演练记录](../superpowers/plans/2026-12-07-p2-drill.md)，以及[路线图 Round 84 进展](../specs/2026-12-04-cafe-architecture-roadmap.md#round-84-实施结果p2-事件权威sqlite-有界启动)。接手时分别现查本地 `main`、远端 `main` 与运行进程；不要按文档抄 HEAD 或部署状态。
- **用户拍板（2026-12-07）。** 目标形态：**单租户产品化 + 预留多租户接缝**（本轮不加 `tenant_id`，只保证数据都在 `Store(home)` 之下、旁路已消失、主键不假设全局身份）。下一里程碑：**先冲 P2 权威切换**。接受 v3 的诚实上限：可替代/删除约产品 2–3 千行、测试 6–8 千行，不按配额删。
- **关键设计（评审后收窄）。** 原稿让 JSONL 变成"可滞后的异步导出"，评审证明这会破坏 `journalSize` 的两处**字节偏移**消费者（replacement append `daemon.ts:6342`、follow-up `bytesBefore` `daemon.ts:6370`）和 `ProjectionOrderFacts` 的文件签名判据。改为 **JSONL 同步双写、SQLite 只接管读权威**：导出不可能滞后，这两处与 OrderFacts 的判据都不用改。
- **T1 `events` 表 + `authority` 开关。** `thread_journal.authority` 默认 `jsonl`，所以 290 个既有测试的控制臂完全不变。`authority='sqlite'` 时 `appendEvent` 先写文件（同一段代码），再一个事务写事件行；事务失败**降级回 `jsonl` 不抛错**（journal 仍是权威）。`reconcileEventsTail` 补齐"文件已写、事务未提交"的崩溃窗口。`deleteThreads` 同事务删 `events`。
- **T2 读路径。** 全部基于谓词的读都建在 `scanBackward` 上；sqlite 线程只让这一处反转遍历 `events`，谓词不改。`readOrderEvents` 复用同一扫描保持 creation 窗口；`findEventById` 走主键。等价表把同一流跑两臂，逐项断言 paging/`found:false`/结果标记/replacement 合成关闭/畸形行。
- **T3 有界启动。** `threadsNeedingIndex` 去掉"该 Thread 没有 `search_indexed` 行"这一条件（旧查询让心跳/ack-only 的 Thread 每次重扫）。`recover()` 逻辑不变，只因 `readOrderEvents` 读 `events`，成本从按 Thread 字节变成按 Order 事件数。
- **T4 退役。** 删 `commitPendingEvents`（测试专用；真实入站走 `stagePendingEvent`+`replayAssignmentEvents`）。`noLock` 已无引用。
- **T5 迁移。** `events-migration.ts` 严格解析并报告 `line:byte`：中段畸形、断尾、重复 ID 不同 json、缺 creation 都让该 Thread 留在 `jsonl`，不静默截断；成功者一个事务导入并切 sqlite。`scripts/migrate-events.ts` 取写者租约、无 `--home` 拒绝。
- **T6 指标 + 演练。** `/api/health.metrics.eventsAuthority` 给 jsonl/sqlite 计数、谓词扫描计数、迁移记录。`node scripts/p2-drill.ts` 在 scratch home 跑完整生命周期，**10/10 通过**（含崩溃窗口 reconcile 与幂等重跑）。
- **验证。** 基线 `npm test` 290 文件 / 1827 通过 / 2 跳过；本轮全部改动后 **294 文件 / 1857 通过 / 2 跳过**（+4 文件、+30 测试，全绿）；typecheck 干净；`routing:eval` 67/67；Web 构建通过（既有 >500 kB 警告）；`node scripts/p2-drill.ts` 10/10。
- **刻意未做（等人/需单独授权）。** ①生产 `~/.cafe` 的迁移与 `store.authority: sqlite` 切换——需要用户确认的单独动作；②跨 Host 中继在 sqlite 权威下的复测；③异步导出阶段（届时才需要 `seq` 游标并把 `ProjectionOrderFacts` 的 live 判据整体改为 `authority` 驱动）；④C/D 真实入口接线；⑤`journal-index.ts` 的 `JournalIndex` 类是否删除（`fileSignature` 保留），要等 T2 在真实 home 上验证。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录 P2 的事件表、权威开关、同步双写、严格迁移与有界启动；生产切换未做，无全仓减半/生产 p99 结论。
  - #321 → keep open. 隔离演练 10/10，但生产迁移与真实持久提交链未做。
  - #323 → keep open. 启动只做了"不重扫心跳-only Thread"，`recover()` 全量契约未在真实大库复测。
  - #325、#327–#330 → 无新结案证据。

### Round 83 — #319 路线 B：存储换轨第一刀（具名事实 + 派生投影）

- **Resume here.** 先看[总纲 v3 设计](../superpowers/specs/2026-12-06-cafe-architecture-master-plan-v3-design.md)（含 §9 独立评审记录）、[实施计划与执行记录](../superpowers/plans/2026-12-06-cafe-store-track-round83.md)，以及[路线图 Round 83 进展](../specs/2026-12-04-cafe-architecture-roadmap.md#round-83-实施结果路线-b-存储换轨第一刀)。接手时分别现查本地 `main`、远端 `main` 与运行进程；不要按文档抄 HEAD 或部署状态。
- **用户拍板的路线。** 2026-12-06 选定**路线 B（存储换轨优先）**，并预授权"在合适的时机切换权威"。本轮只做 P0（JSONL 仍是权威，投影为派生读模型），**没有做权威切换**。
- **为什么换路线。** 六轮 v2 后实测：产品 TS/TSX 41,570→42,384，测试 34,856→36,488 行，`daemon.ts` 9,218→9,002。增量都是"让扫描变便宜"，没有减少。本轮新测到决定性证据：journal 索引有 8 MiB 上限，**100,000 事件（21 MB）时索引整块失效，精确点查 103 ms**。
- **S1–S2 具名事实。** 新增 `packages/daemon/src/order-facts.ts`：`OrderFacts` 端口把 `daemon.ts` 全部 **18 处 `findLastEvent`** 收敛为 9 个具名查询（creation / replacementOf / finalReply / resultMarkers / close / delivery / deliveryEvidence / clarificationAnswer / clarificationQuestion / reportExists / overridden / childClosed）。`grep -c "this.store.findLastEvent" daemon.ts` 现为 0。扫描实现与投影实现跑**同一张行为表**（`tests/order-facts.test.ts`，44 例）。
- **修掉的既有偏差。** operator report 去重谓词从来不检查 `agentId`；端口初稿要求了它，会静默收窄匹配——现改为可选。入站证据检查同时过滤六个字段，另立 `deliveryEvidence(filter)` 而不是硬塞进更窄的 `delivery()`。
- **S3 派生投影。** 四张派生表（`order_facts`、`order_deliveries`、`thread_journal`、`subthread_closed`）在 `appendEvent` 成功后于**同一同步调用**内折叠；折叠是纯函数，与 `rebuildOrderProjection` 共用，所以"投影等于重放"由构造保证。每行记录**字节偏移**，读路径按偏移读一行并校验 `eventId`。
- **失败语义：fail-closed，不是 fail-fast。** 折叠出错只丢该 Thread 的投影行、append 照常成功（journal 是权威）。失效判据是 `dev:ino:size:mtime:ctime` 签名，不是尺寸，所以同尺寸替换、原地改写、截断后重写都能识别。prune 在同一事务里删投影行；文件缺失时重建**删除**而不是复活行。
- **实测（Node 24.22.3 / macOS arm64，9 热样本，局部读臂，不是端到端 p99）。** 事实位于长日志头部的精确读：扫描 2.20 / 21.9 / 195.9 ms（1k/10k/100k 事件）→ 投影 0.23 / 0.25 / 0.25 ms（9.5× / 88× / **768×**），投影对历史大小持平。写入侧 assignment 冲突检查从整文件读改为唯一键：生产路径 0.62 / 0.50 / 0.27 ms，不再随历史增长。
- **独立评审（重要）。** 规格评审抓到三处硬伤并已修：①"唯一写入口"不成立（`journal-witness.appendWitnessedFrame` 是第二写者，C/D 计划让它接管 `order.created`）；②只用 size 的失效判据看不见同尺寸替换；③"事务会塌缩 C/D"是过度声明（事务能替代 B、D 与 C 的顺序，不能替代 C 的跨进程投递）。评审还纠正了读点计数（**53 处**，不是 106）与形状表（**18**，不是 22）。**已验证** `appendWitnessedFrame` 目前在生产包无调用方；**在 C/D 把它接入生产前，必须先把折叠并入该写路径**，否则投影会静默过期。
- **刻意保留。** `journal-index.ts`、`confirmAssignmentAppend`、`pending_events`、`noLock` 都**不删**：R4 的工作量断言依赖索引计数器，witness 路径尚未并入投影。S6（有界启动补齐）、S7（退场）、S8（C/D 收敛）、S9（隔离 SQLite 演练）留给下一轮，各有独立计划。
- **重启后仍有效。** 投影存在 SQLite 里并带字节游标，重开 Store 直接作答、无需重建、无 stale（`tests/order-projection.test.ts` 钉住）。
- **验证。** 全量 290 文件 / 1,825 通过 / 2 默认跳过；typecheck、离线路由 67/67、Web 构建、离线打包冒烟全通过。本机 Root 已重启，`cafe doctor` 无失败（1 条既有 Pi 入口警告），teamlab 4/4 在线、0 open。
- **集成/推送。** 本轮全部提交直接落在本地 `main`（无分支合并），全量复测 290 文件 / 1,827 通过 / 2 默认跳过后普通推送 `origin/main`（本轮授权已使用）。远端 ref 与本地一致。下一次 push、release、权威切换仍需单独授权。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录路线 B、具名事实端口、派生投影与实测读数；S6–S9 未做，无全仓减半结论。
  - #321 → keep open. P0 投影不是 SQLite 权威；真实创建/续单的持久提交链未做。
  - #323 → keep open. 启动恢复仍走原路径（S6 未做）。
  - #325、#327–#330 → 无新结案证据；#325 拆包在 B 落地后再评估。

### Round 82 — #319 精确结果查询与单一历史取证

- **Resume here.** 先看[本轮设计](../superpowers/specs/2026-12-06-cafe-exact-query-round82-design.md)、[实施计划](../superpowers/plans/2026-12-06-cafe-exact-query-round82.md)（含执行记录与 Ruling）和[总纲进展](../specs/2026-12-04-cafe-architecture-roadmap.md#round-82-实施结果精确结果查询与单一历史取证)。接手时分别核对本地 `main`、GitHub 实际 `main` 与运行进程，不按文档猜 HEAD 或已部署状态。分支 `round-82-exact-query` 保留。
- **搬迁的边界。** 精确 Order 的结果组装移入 `packages/daemon/src/domain/order-result.ts`，HTTP / Agent / Observer 三入口共享同一视图；授权（asker-only / Observer 名册）、源文件绑定、`catchUpReports` 与 journal I/O 仍留在 `Daemon` 适配器。`order/resume-results` 的 21 条特例未并入。
- **钉住的等价行为。** reply 地址只取实时 registry（不回落历史地址）；decline 用 registry 再历史地址、只在授权时构造，`started` 仅在 `unavailable` 且为布尔时保留；`finalReplyAt` 取最后追加的 final（`at: 0` 有效），窗口无 final 时回退 `meta.finalReplyAt` 并继续参与 `taskStatus`；替换旧轮读回 `cancelled`。catch-up 后二次定位两分支各有真实入口测试：返回 `undefined` 沿用旧 meta，返回不同文件在任何 journal 读前停止。
- **取证收敛。** `Store.readOrderResultMarkers(file, orderId)` 一趟反向扫描同时给出「是否有 report」与「最后 final 的 `at`」，`taskOrderMeta` 不再各扫一次。等价性对着同一 journal 快照声明：旧路径两次打开可各自看见不同文件长度，合并后只观察一次。确定性断言：一次历史读取 `readOrderResultMarkers` 1 次、`findLastEvent` 0 次。仍不是 O(1)：单个标记缺失时仍扫到文件头。
- **可观测性。** `/api/health.metrics.journalIndex` 暴露索引文件数、命中/未命中、重建、实际读行/读字节；不冒充 fallback I/O 或 heap。无人值守时可据此判断精确读是否退化为扫描。
- **高扇出（未接产品）。** 合成夹具重跑（Node 22.23.4/macOS arm64，9 热样本）：exact 负对照不变——换并列排序仍把 `awaiting_report` 变 `done`；截断候选旧读/排序索引/增量边界中位 ~734/~229/~2.55 ms。增量臂只覆盖当前 Thread 截断状态；完整、历史、Root 合并、重建与写放大未验收，因此未接产品。
- **减量。** 计划中拟删的 `store-journal-index.test.ts` 断言经核对并非重复（查找前/查找后各一条，后者守「不能建索引的查找不留空条目」），保留并记录。本轮没有净减代码的目标，新增主要是测试。
- **评审。** 独立规格评审补了三条按断点（catch-up 两分支、`at: 0` 与 meta 回退、快照等价口径）；独立实现评审无 Critical，两项 Important 均为测试问题（空断言、未 await 的 `waitFor`），已修并做变异验证。`declineAddress` 参数命名、`lastEvent` 零调用的耦合性等 Minor 留档。
- **已验证。** Node 22.23.4：分支与合并树 typecheck 均干净、全量均为 287 文件、1,766 通过、2 默认跳过；Web 检查与隔离构建通过（既有 >500 kB chunk 警告）；离线路由 67/67；离线打包安装冒烟 19 项 ok（含安装后 Pi/OMP 只读探针，Discord 仅离线安装）。合并树复测与 push 记录见「集成/运行」条；此条推送后补记只在本地，下一次推送另行授权。
- **集成/运行。** `round-82-exact-query` 以 `--no-ff` 合入本地 `main` 并普通推送 `origin/main`（本轮授权已使用；合并提交与远端 ref 一致，接手时以 `git status`/`ls-remote` 现查为准，不写死 HEAD）。分支保留。本轮改动是只读查询与存储取证路径，不含 schema/协议迁移。本机 Root 重启与诊断结果见下条。
- **运行核对。** 合并后本机 Root 已重启（`cafe daemon stop` → `cafe daemon start`），`cafe doctor` 无失败（旧 Pi 入口警告仍在）；teamlab 4/4 在线、0 open（`cafe team status --dir ~/code/skills/orca/cafe_teamtest/teamlab`）。新健康字段 `journalIndex` 已在 `/api/health.metrics` 可见（重启后为 0 计数）。远端 CI 目录重建授权用例仍待 Linux 侧确认（本轮未动授权规则、未放宽断言）。
- **Next.** 继续把结果查询之后的编排搬出 `Daemon`：列表/快照投影（先钉 mirror、澄清、前门判定与 Root 合并）、再投递与名册。W1.3 高扇出候选只有在完整/截断/历史/Root 合并/重建/写放大逐项过门后才接产品。C/D 仍按已评审的 §9–§10 做真实两端进程与真实入口裁决，过门前不接真实创建/续单。路线 A、JSONL 权威、K0–K4 不变；下一次 release、权威切换需另行授权。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录精确结果查询边界、单一历史取证与 `journalIndex` 健康指标；高扇出未上线，无生产容量/p99，无全仓减半结论。
  - #321 → keep open. 没有新增真实创建/续单/替换、终态见证或权威切换证明。
  - #323 → keep open. 丢 ACK 负对照仍成立，没有通用断线重投/重启验收。
  - #325、#327–#330 → 无新结案证据，等对应替代路径就绪再复测。
### Round 81 — #319 内核边界第一刀与有界点查

- **Resume here.** 先看[本轮修订设计](../superpowers/specs/2026-12-06-cafe-kernel-extraction-round81-design.md)、[实施记录](../superpowers/plans/2026-12-06-cafe-kernel-extraction-round81.md)和[总纲进展](../specs/2026-12-04-cafe-architecture-roadmap.md#round-81-实施结果领域规则第一刀)。分支 `round-81-kernel-extraction`；接手时分别核对本地、GitHub 实际 `main` 与运行进程，不按文档猜 HEAD 或已部署状态。
- **领域分层。** ThreadMeta 状态转移、列表摘要/报告预览、普通关闭选择、owner/assignment/final-source 证据匹配抽入 `packages/daemon/src/domain/`。保持原对象身份和 activity→淘汰→已知 Order 的时序，授权读取仍懒执行，计时/写入/投递仍由 Daemon 编排。还不是 Order/Delivery/Roster 服务拆分。
- **传输与查询。** 两路 SSE 共享连接生命周期，保留不同的实时监听/回放顺序及终帧冲洗；`Store.findEventById` 从派生索引定位、按原文验证，异常回原扫描。10,000 行点查中位 10.99→0.036 ms（Node 24.22.3/macOS arm64，9 个热样本，实际单次读 64 KiB/解析一行）；首次 17.51 ms，100,000 行超 cap 仍扫描。不是冷盘或产品 p99，高扇出聚合未上线。
- **减量证据。** 一处 roster CLI wrapper 改用共享 runner，非公共类型收敛。独立测试审计证实 `tests/extension-freshness.test.ts` 的第二次同参数 `freshnessAdvice` + 同 matcher 无新覆盖；保留第一次、`memberFreshnessNote` 的双时间输入和 `tests/agent-process-start.test.ts` 的真实重连。保留专用 `waitFor`、进程/权限/协议与崩溃用例。模块变短主要是职责搬移，未实现全仓净减半。
- **已验证。** Node 22.23.4 分支全量 285 文件、1,746 通过、2 默认跳过；根/Web 类型检查、Web 隔离构建（仍有 >500 kB chunk 警告）、离线路由 67/67、离线安装包冒烟通过，包含安装后的 Pi/OMP 只读探针；Discord 运行时联网获取未测。C/D 相关复测 47 项通过；C 丢确认仍是负对照，不算过门。没有动生产 Home、调用付费模型或发布 npm 包。
- **评审。** 独立规格评审收窄了关闭、授权、聚合和 SSE 的边界；独立实现评审发现索引返回后外部追加会造成旧 miss。回归先复现，再加签名复验，48 项重点复测通过。缓存预算按索引文件字节和行数计，不等于实际 heap；新增 event-ID Map 的混合负载内存开销留待测量。`readIoBytes` 只计索引读回，不含建索引与 fallback。
- **集成/运行。** `round-81-kernel-extraction` 已合入本地 `main` 并普通推送 `origin/main`，本轮授权已使用；合并树 Node 22.23.4 全量复测仍为 285 文件、1,746 通过、2 跳过。本机 Root 已重启，`doctor` 无失败（旧 Pi 入口警告仍在），teamlab 4/4 在线、0 open。此条推送后补记只在本地，下一次推送另行授权。
- **远端 CI 不绿。** [本轮 CI](https://github.com/blrbiran/cafe/actions/runs/47638836417) 首跑 4 失败；重跑仅 `tests/team-path-auth.test.ts` 的「requires an exact local grant and invalidates a recreated target」仍失败，Round 80 的 CI 也有同一失败。四文件本地 Node 22 专项 125/125 通过。路径授权代码本轮未动；下一步在 Linux CI 确认重建前后目录身份（当前比较 dev/ino），包括文件系统复用 inode 的可能性，维持 fail-closed，不删或放宽断言。另三例先按未复现记录，不判为已修。
- **Next.** C 按已评审的 §9–§10 做真实 TLS 两端进程屏障、先收件后交接、丢 ACK 与重驱；D 在真实 HTTP/已注册 WS 证实写入与原响应之间的裁决及原 ID。C/D 过门前不接真实创建/续单。独立推进 W1.2 请求内重读和 W1.3 高扇出候选（保留精确、截断和同时间戳选行），再按 W3–W5 抽应用端口、命令与名册。路线 A、JSONL 权威、K0–K4 不变；不要合入两条旧实验分支。真正的权威切换、停写/备份窗口、下一次 push/release 另行授权。
- **Ledger recommendations（外部台账未读未改）:**
  - #319 → keep open. 记录第一批领域边界、SSE 去重、精确 event ID 点查和减量证据；未验证生产容量/p99，无全仓减半结论。
  - #321 → keep open. 没有新增真实创建/续单/替换、终态见证或权威切换证明。
  - #323 → keep open. 丢 ACK 负对照仍成立，没有通用断线重投/重启验收。
  - #325、#327–#330 → 无新结案证据，等对应替代路径就绪再复测。

### Round 80 — #319 v2 总纲与第一刀（本地分支）

- **Resume here.** Round 79 follow-up 与 Round 80 已合入本地 `main` 并推送 `origin/main`（本轮授权）；分支 `round-80-architecture-master-plan` 保留。先看 [总纲 v2](../superpowers/specs/2026-12-06-cafe-architecture-master-plan-design.md) 与 [实施计划](../superpowers/plans/2026-12-06-cafe-architecture-master-plan.md)。路线 A、JSONL 权威、K0–K4 不变；C/D 门禁与 #321/#323 状态不变。
- **S1 有界 journal 索引。** 新增 `packages/daemon/src/journal-index.ts`：按 `dev:ino:size:mtime:ctime` 失效的偏移索引，`Store.getOrderAssignment`/`readOrderEvents` 只读匹配行，append 冲突检查复用。文件过大、签名变化、并发写、畸形/标量行、原地改写都回退原扫描；索引不持久化。新增 `readLines`/`readBytes` 计数。
- **S2 共享 SSE 有界 writer。** 新增 `packages/daemon/src/sse-writer.ts`；两条 UI 流共用。实时帧按字节/帧数限界，溢出写 `event: gap`（`slow_consumer`）并结束；重放逐帧 `await drain`，健康大页不被误判为慢消费者；`endAfterDrain` 5 s 强制结束。CLI/MCP/tail/Connector 跳过命名帧。
- **S3 测试夹具。** `tests/cli-runner.ts` 统一 attachments/codex-tui/connector 的 CLI 启动；`daemon-writer-lease` 保留其 daemon 启动器。`sse-slow-reader-baseline` 改为现行有界行为。
- **评审。** 独立子代理评审了设计、计划与实现；C1/C2/C3（健康重放误判、消费者不认识 gap、索引不够 fail-closed）与 I1–I6 已修，I7（SSE 生命周期去重）未完成并如实记录。
- **验证。** 最终默认套件 **281 文件、1,724 通过、2 默认跳过**（含新增的 journal-index / store-journal-index / sse-writer / sse-backpressure / sse-envelopes 测试）；根类型检查、Web 构建、离线路由 67/67 通过。`perf-query-recovery.ts` 9 热样本：10,000 事件 assignment 命中中位 ~0.042 ms、缺失 ~0.0035 ms（100 事件 ~0.048/~0.0046 ms），对比 Round 79 基线命中 21.26 ms；这是暖索引点查，不是冷读、p99 或全系统提速；200 父项扇出中位 ~172 ms。
- **集成。** 本地 `main` 以 `--no-ff` 合入 Round 80；合并树全量重跑 281 文件、1,724 通过、2 默认跳过；`origin/main` 已快进推送到本轮的合并提交。推送授权只属于本轮，下一轮需重新确认。
- **未完成。** S4 无用导出分类、S5 authority 证据纯函数抽取、SSE cleanup/ping 去重；代码净减不是本轮结论。
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record the v2 master plan, bounded journal index with fallback/read counters, replay-aware bounded SSE writer, named-frame consumption, and the independent review. Production capacity/p99, C/D real wiring, and the remaining W1–W6 slices stay open.
  - #321 → keep open. No real create/follow-up/replacement or terminal-write witness this round.
  - #323 → keep open. The three route gaps and the TLS lost-ACK negative control remain; no general reconnect/re-delivery acceptance.
  - #325, #327–#330 → no new closure evidence; retest after their replacement paths are ready.

### Round 79 follow-up — browser review controls (local branch)

- The final browser review arrived after the first integration. The follow-up is on `round-79-web-review-followup`. It preserves initialize refusal guidance across HTTP snapshots and resumes backoff, sorts the bounded Live list by display time separately from the transport cursor, and distinguishes the replay tail from newer live frames. Deterministic timer tests independently exercise cursor takeover and replay timing. A prior connection with no applied cursor still cannot establish the extent of missed history; no server watermark or byte backpressure was added.
- Do not push or advance `main` until the unexpected `origin/main` reflog updates below are understood or the user authorizes that separately. The C/D and issue statuses below are unchanged.

### Round 79 — #319 browser waste removal and reviewed C/D next slices

- **Resume here.** Check `git status`, local `main`, the tracking ref and the deployed daemon separately. The local `origin/main` ref already pointed at the Round 78 merge at session start (reflog `update by push`; trigger not established this session). Route A and JSONL authority are unchanged; the two old experiment branches remain excluded. Read the [C next-slice design](../superpowers/specs/2026-12-06-k1b-c-root-child-tls-design.md) (§9–§10 supersede incompatible parts of the draft), the [D real-entry design](../superpowers/specs/2026-12-06-k1b-d-real-entry-lookup-design.md), and the [D stage-1 plan](../superpowers/plans/2026-12-06-k1b-d-stage1-settled-rows.md).
- **Delivered, browser track (independent of C/D gates).** One publication now derives the UI view once (`withClarificationState` hoisted out of the per-connection loop, guarded on `uis.size` so headless zero-tab publications stay free); three real UI sockets observe exactly one `findLastEvent` per publication, zero tabs observe zero. Web healthy boot fetches snapshot/channels/teams once (was twice); a bounded HTTP fallback covers a socket that never opens, stalls, or is refused without closing. History replay moved to successful re-initialize only, from the previous connection's applied cursor; an interrupted replay's predecessor is taken over by the successor; a dead connection's late response is dropped; the cursor advances in transport order, never wall-clock. A ring miss or unreadable history shows a persistent zh/en Live notice that snapshots do not clear. Review found and fixed: zero-tab regression, initialize-error blank page, cursor regression, stale-socket replay.
- **Delivered, D stage 1 (fixture only).** The reservation row gains a `state` column advanced synchronously to `committed` at the append boundary and `responded` when the original response persists. Lookup inspects the journal only for `reserved` rows; settled rows return structurally validated IDs with zero read bytes. A `complete-suffix` arm (order.routed appended after the witnessed creation, as the real entry does) now returns `committed` instead of `unresolved`. This proves the review's P0-1 fix shape in isolation; real HTTP/WS wiring (stage 2/3) is NOT done.
- **Delivered, C negative control (real TLS).** A child uplink whose relay success response is suppressed (exact assignment ID) still journals the recipient row, delivers to the durable worker, and records the Agent ACK — yet the owner fails the Order with a relay timeout after the ACK (`strict-assignment-relay.test.ts`). This pins the failure mode the C outbox slice must flip; no production change, no restart claim.
- **C/D next slices have reviewed drafts, not implementations.** C: three independent reviews established that the receiver inbox already exists (`recipient_assignments`), the real gaps are pre-append reservation, applied-vs-deferred ACK semantics, and restart re-drive; §9–§10 gate implementation (single witnessed write path with EOF-then-suffix-tolerant policy, fence before legacy startup, journal-before-enqueue, durable-ACK negotiation, spawned-daemon fixtures with gated barriers, put-before-notify kill arm, kv enumeration/release/atomicity, retryable-vs-terminal taxonomy). D: review established committed-at-boundary, reserved-only inspection, projection repair before recover(), single durable adjudicator with defined POST outcomes, proof-backed WS resume, capacity-before-attachments. Both await a plan addressing every gate; do not wire from the spec alone.
- **Fixture consolidation.** Two byte-identical local `waitFor` definitions and two identical `replyOf`/`declineOf` pairs now use shared helpers; no assertions or cases deleted. TLS enrollment and fakeRuntime dedup deliberately deferred (near-duplicates / module-state coupling).
- **Verification.** Final default suite on the merged tree: 276 files, 1,685 passed, 2 default skips (includes the TLS lost-ACK baseline and the closed-socket identity fix). Root and Web typechecks, offline routing 67/67, Web build, and the cached offline package build + installed smoke passed (including packaged read-only Pi/OMP and fake-platform Discord install). Perf baseline re-measured on this machine (Node 24.22.3/macOS arm64, 9 warm samples): assignment hit 0.177→21.26 ms and miss 0.376→32.45 ms from 100→10,000 events; 200-parent fan-out median ~196–299 ms across runs. These are local baselines, not product speedups or p99. No live restart, paid model call, release, migration, power-loss test, or authority switch.
- **Next without waiting on a person.** The positive C TLS loss/restart gate remains open. Start with exact durable receiver ACK semantics; separately kill after the inbox commit and before `orderDeliver`, with the Agent queue empty and sender relay replay held back. Then prove sender recovery. For D, start with real HTTP ordinary creation and append-before-projection recovery, then proof-backed registered WS and fake-platform Discord consumption. Continue the command-boundary split after the gates, with independent bounded query and backpressure work as capacity permits. No `git push` command was issued by this session: the condition that all planned work be complete was not met. After local integration and a full merged-tree rerun (1,685 passed, 2 default skips), the local `origin/main` reflog recorded `update by push` for the Round 79 merge. The trigger and live remote have not been verified. Do not push or rewrite history in response to this observation. Production cutover, power-loss testing and future pushes still require their own authorization.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record the browser publication/boot/reconnect waste removal with its deterministic counts, D stage-1 settled-row proof, and the real-TLS lost-ACK negative control. C/D real wiring, bounded queries, runtime and production capacity remain.
  - #321 → keep open. No production creation/follow-up/replacement or terminal-write witness; D stage 2/3 and C gates precede wiring.
  - #323 → keep open. The three route gaps remain negative controls; the new TLS lost-ACK control strengthens the evidence but closes nothing.
  - #325, #327–#330 → no new closure evidence. Retest after the relevant replacements are ready.

### Round 78 — #319 isolated sender and request evidence

- **Resume here.** Check `main`, its tracking ref, and the deployed daemon separately. Round 77 is integrated. Keep Route A and JSONL authority. Future SQLite defaults stay as recorded in Round 76. The two old experiment branches remain excluded. Read the [roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md#round-78-实施结果), [C design](../superpowers/specs/2026-12-06-k1b-c-assignment-delivery-obligation-design.md), and [D design](../superpowers/specs/2026-12-06-k1b-d-request-adjudication-design.md).
- **C, isolated source proof.** The test child reserves one exact assignment obligation before appending. A separate process after SIGKILL recovers the original source, Host/Agent destination and IDs from the verified frame, scoped to the fixture generation. Unwritten, missing LF, same-name replaced inode, mismatched scope and pre-append capacity refusal are covered. The one-slot fixture keeps the existing obligation queryable. Final-review controls reject a body-bearing legacy assignment and an altered SQLite destination with unchanged journal bytes. No linked receiver or application ACK is exercised. Next: Root→child TLS, precise durable receiver progress, ACK loss and recovery of a queued-but-unhanded assignment. Then Root before-append downstream obligation, direct links and separately designed plaintext generation. The earlier candidate stalled after source restart and its daemon, schema, wire and Connector wiring was withdrawn. Do not reapply it as a patch.
- **D, isolated readback.** The witness-backed reservation persists the scoped key, request fingerprint and exact creation identity. After SIGKILL, a read-only child distinguishes proven unwritten, partial/unknown, committed with no response and a persisted original response. Wrong response IDs remain unresolved. Wrong principal/kind, missing or expired key and changed input or attachment identities read no journal. The journal and SQLite file stay byte-identical during every query. The fixture does not resolve real HTTP/WS callers or resume routing. Next: exercise the same envelope and identity across real HTTP and registered WS with drop-response controls, then real SDK/Discord consumption on a fake platform. An older daemon or a lookup miss cannot trigger a new create.
- **Consolidation.** Merged two Root manual renewal assertions into one daemon start, preserving presented leaf, CA and key checks. Child renewal has its own case. UTF-8 now tests each of five interior CJK/emoji split positions at the actual reverse-read boundary, plus a later split with two newer replies, with an exact nonempty Order read. The former large matrix accepted an empty result in that arm.
- **Verification.** Final default suite on the integration tree passed 274 files, 1,674 assertions and 2 default skips. Root and Web typechecks and offline routing 67/67 passed. Node 22.23.4 focused witness, Store and TLS checks passed 48/48 with the SQLite experimental warning. The two controls found in independent review failed before the C fixes, then passed in the focused and full reruns. No new package smoke, production capacity, or physical durability claim.
- **Ordering and operations.** C and D are open gates for real create/follow-up, followed by replacement and cancel/close/cascade. Strict import and comparable durability acceptance are separate. No live restart, release, production migration, device power-loss test, or authority switch. This round's completion condition for push was not reached. Do not carry the temporary permission forward. The Round 77 merge's earlier remote-tracking update is documented below.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record isolated sender/request witnesses and test consolidation. Real Host and caller recovery, command wiring, bounded queries, runtime and production capacity remain.
  - #321 → keep open. Real create/follow-up/replacement, terminal writes and cascade remain. Strict import and comparable durability are separate.
  - #323 → keep open. The three route gaps remain negative controls. General reconnect/re-delivery, durable claim and bounded query require independent validation.
  - #325, #327–#330 → no new closure evidence. Retest after the relevant replacements are ready.

### Round 77 integration and initial #319 planning

- **Resume here.** Continue on `main` using the [architecture roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md). The Round 77 merge tree matches the reviewed branch. The local `origin/main` reflog subsequently recorded `update by push` for the merge. This session issued the local merge command. The push trigger was not established. Further pushes require separate authorization. The two old experiment branches remain excluded.
- **Verification on merged source.** Default suite: 274 files, 1,665 passed and 2 default skips. Root and Web typechecks and offline rules routing (67/67) passed. Round 77's package and Discord fixture evidence is recorded below. This integration did not rebuild or deploy the package or restart the live daemon.
- **Next architecture work.** Keep Route A and JSONL authority. First C: freeze exact recipient facts from the committed assignment and prove durable sender obligations with bounded append/receiver evidence, lost ACK and restart. Root upstream ACK and downstream obligations remain distinct. Then D: a retry lookup that cannot create Orders, with durable identity, fingerprint, original response or exact committed IDs, expiry and downgrade. The existing Discord fixes recover known IDs; an ID lost with the POST response still needs D. Wire real create/follow-up only after both gates. Replacement, cancellation/close and cascade follow. The roadmap now has a draft work list, retirement criteria and a release measurement plan. Query, resource-budget and test-evidence preparation can proceed independently.
- **Performance readback.** Three existing temporary-home scripts exited successfully. An assignment hit took 0.188 ms at 100 events and 11.96 ms at 10,000 events in nine warm samples. The exact-history tie negative control changed `awaiting_report` to `done`. The fast cutoff arm still covers only a warm truncated current-Thread view. See the roadmap for fixture scope and remaining capacity checks.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record Round 77 local integration and the retained evidence boundaries. C and D, real lifecycle wiring, bounded query and transfer, runtime and test consolidation, and production capacity remain.
  - #321 → keep open. Real creation/follow-up, replacement, terminal writes and cascade remain. Strict import and same-durability acceptance are separate.
  - #323 → keep open. Three notification gaps remain negative controls. General reconnect/re-delivery, durable claim and bounded query still need their own proof.
  - #325, #327–#330 → no new closure evidence. Retest after their replacement paths are ready.

### Round 77 — #319 bounded witness, Host gap baseline, caller and Connector retry boundaries

- **Resume here.** Work is on `round-77-k1b-prerequisites`; check `git status` and the branch history first. Do not assume this work is on `main` or deployed. Route A is unchanged. JSONL remains the current authority; the future SQLite default is NORMAL with configurable FULL, and JSONL may be exported asynchronously. Keep both old experiment branches out. Read [B](../superpowers/specs/2026-12-05-k1b-large-frame-tail-witness-design.md), [reviewed C](../superpowers/specs/2026-12-05-k1b-host-reconciliation-design.md), and [reviewed D](../superpowers/specs/2026-12-05-k1b-durable-request-retry-design.md).
- **B, isolated only.** `journal-witness.ts` does not touch the legacy append/cursor or daemon startup. It verifies the entire adjacent predecessor and exact creation frame in bounded chunks. The file inode, byte extent, LF boundaries, digest and original IDs separate complete, unwritten and unknown. The first-file proof reserves a bound empty file and publishes with a no-overwrite link. Reopen after SIGKILL confirms reserved/unpublished, linked-empty, partial and complete states; occupied, changed and malformed cases fail closed. Legacy no-LF compatibility is unchanged. Actual creation fixtures: HTTP 1,048,576 input bytes → 1,049,208 journal bytes; registered WS body 2,162,694 bytes → 2,163,405 journal bytes. The synthetic ~16 MiB predecessor plus ~16 MiB creation used 33,555,066 inspection bytes and a 65,536-byte read buffer; serialization input memory is separate and observed event-loop delay varies under load. The 128 MiB per-frame candidate budget must be reviewed against all actual inputs before real wiring. Evidence does not extend to older binaries, arbitrary file mutation, all envelope types, or device power loss.
- **C, baseline and reviewed next seam.** The real three-Host test on plaintext and TLS observes exact `order.closed` arriving but suppressed on child→Root, Root→child, and offline direct links. The sender journal retained it and a later control close on the same path arrived while the original ID remained absent. Do not call this reliable reconciliation. The review established that creation occurs before stable downstream recipients exist and Root currently selects targets from mutable registry state. Next design the assignment-bound sender obligation plus bounded append/receiver evidence; Root upstream ACK and downstream obligations are separate. Plaintext needs an explicit negotiated generation in its existing compatibility trust model. Validate capacity, retention, lost ACK, restart, and closed-Thread dedupe; do not reuse the existing timestamp backfill or receiver `pending_events` as sender progress.
- **D, independently useful product changes.** The old volatile retry Map now keys by verified principal kind/ID and request key inside its own Home, not raw digest or mutable network `hostId`. Real HTTP red/green verifies separated human/Connector, payload conflict, revocation, reprovision and same-process enrollment. Discord preserves an already identified original Order after a follow/send failure and uses the same ID and nonce on restart, even for an older `failed` row with both IDs. Cold channel resolution runs after login and rechecks destination scope; an id-less ambiguous record is not blindly submitted again. Incomplete, bounded SSE replay is not confirmation; exact long-history recovery and gateway-resume retries are not proven. No durable original-response record or structured `order_committed` is issued by production yet.
- **Review follow-up.** All three designs and the B, C/caller and Discord code slices were independently reviewed. Discord now reserves just before the Order POST, after attachments are ready; failed reservation writes roll back memory. Redelivery can retry a pre-POST failure without treating an ambiguous POST as unwritten. Startup replay uses four workers with bounded reading windows, and an open Order does not delay the next row. A separate loopback check let a read window expire and verified that the original stream reopened and delivered once. Verified on the previous commit and then fixed: phantom outbox row after a failed save, redelivery blocked by an attachment-preparation failure, and a later closed Order blocked by an earlier open one.
- **Next without manual decisions.** For C, prove assignment-bound per-recipient obligation with bounded commit evidence before extending to general fan-out. For D, run the isolated HTTP/registered-WS candidate and no-creating retry lookup with prior-response, committed-without-response, expiry/downgrade, attachment identity, and real Connector consumption tests. C and D remain hard gates on real creation/follow-up. Only then install→replay→allow-send, replacement, cancellation/close/cascade, and scoped retention/attachments. Strict import, same-durability validation, old-binary fencing and product capacity remain separate.
- **Verification and operations.** The post-review default regression passed 274 files, 1,665 tests, 2 default skips; root/Web typechecks and rules routing 67/67 passed. The earlier concurrent `agent-state-restart` failure (missing `activeOrderId` after restart) passed focused and on the next full run; no root cause claimed. Node 22.23.4 focused B/C/caller 33/33 and initial Discord 21/21; post-review Discord regressions 3/3. The isolated cached offline package build and smoke passed with the existing Web chunk warning; packaged Discord install skipped runtime fetch. The source recovery tests and a separate cold-channel smoke of the bundled adapter used injected Discord modules, not the live service. No live restart, real Discord API use, paid model call, release, migration, power-loss test or authority switch. Local merge and push remain gated on completion; do not carry this session's temporary push authorization forward.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record isolated B, C negative evidence, volatile identity isolation, and known-ID Connector recovery. Durable Host and lost-response proofs, real command wiring, bounded read/delivery/runtime/test consolidation and capacity remain.
  - #321 → keep open. No production creation/follow-up, replacement, terminal write witness, strict import, same-durability or power-loss acceptance.
  - #323 → keep open. The Host baseline observes a missing frame; it does not prove general reconnect/re-delivery, durable claim or bounded query readiness.
  - #325, #327–#330 → no new closure evidence. Retest only after their respective replacement paths are verified.

### Round 76 — #319 architecture consolidation and managed writer exclusion

- **Resume here.** Start from `main` after integration and verify Git and the running daemon separately; a source merge does not pick up changes in the live process. Read the [updated architecture roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md), [reviewed prerequisite boundaries](../superpowers/specs/2026-12-05-k1b-prerequisite-proof-design.md) and [A implementation plan](../superpowers/plans/2026-12-05-managed-daemon-writer-lease.md). Route A and current authoritative JSONL remain. User confirmed productized small-team deployment with a human-approved stop-write cutover; for the **future** SQLite authority, default NORMAL and configurable FULL; JSONL export may lag, with old data still readable by the offline importer. No live migration or authority switch.
- **Delivered A.** `runDaemon` obtains a stable per-Home SQLite write lease in `daemon-lease.db` before startup config persistence, logs and `Store`; no `noLock` path. SQLite holds a lock on the sidecar only, never on `cafe.db` for the daemon lifetime. Preserve `daemon.lock` for CLI and the already-running PID check; PID is not proof of the new lease. Same-release contenders, including whole-Home path aliases, fail before business writes. `SIGKILL` releases the lease without replacing its carrier; the real successor accepts an Order. Connector CLI provision/revoke and Order admission still work on the running daemon through the independent business database. This assumes cooperating binaries and stable local Home layout; it does not fence old binaries or shared internals from different Homes. Do not remove the sidecar to recover a running daemon.
- **Review-fix boundaries.** Verified in isolated tests: partial TLS listener failure rejects and unwinds before reacquisition; a stopped predecessor's in-flight attachment or leaf renewal cannot write those files; malformed DB/operator state and failed PID marker publication release initialized resources; a repeated predecessor stop does not release the replacement's kernel lease. These are specific covered paths, not general recovery/re-delivery or witness acceptance. Root/TLS/key policy and Order authority unchanged.
- **Next.** Implement B using a strict Store witness, not the legacy append's implicit LF repair or the forward cursor's reset-to-zero; include legal large frames and old tails with a bounded read budget. C needs sender-side recoverability for suppressed one-way Host frames, including full/exhausted buffers, disconnect and restart, on plaintext compatibility and TLS; inbound `pending_events` and child→Root backfill alone cannot cover it. D needs identity-scoped durable retry and structured status for a committed Order whose original response was lost; verify supported Connector/Discord does not discard the committed Order as permanently failed. Complete [the independent review gates](../superpowers/specs/2026-12-05-k1b-prerequisite-proof-design.md#独立审查后的-bd-实施门) and exact install→replay→allow-send order before ordinary creation/follow-up; then replacement, cancel/close/cascade and scoped retention/attachment checks. Do not merge `round-65-event-index` or `round-70-child-facts-experiment`. B–D remain prerequisites, not shipped behavior.
- **Verification.** Default suite on the verified integration candidate: **272 files, 1,632 passed, 2 default skips**. An earlier full run passed assertions but exited 1 on the previously observed `clarification-direct` teardown (unhandled `connection closed`); the test now awaits its in-flight reply RPC before closing. Post-review focused lifecycle/TLS/attachments/clarification suite 39/39; Node 22.23.4 focus 17/17; root/Web typechecks, offline routing 67/67, cached offline release build and installed smoke passed (including packaged read-only Pi/OMP). Existing Web chunk warning; online npm resolution and Discord runtime fetch not exercised. No new production p99, code-halving or product speedup claim. No live restart, paid model call, release, physical interruption or production data change. Push authority applied only to this completed round; verify actual `origin/main` before relying on it.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record total-architecture decisions and the managed-writer slice. Large-frame/old-tail evidence, Host reconciliation, durable retry, production command wiring, bounded projections, backpressure, runtime/test consolidation and capacity remain.
  - #321 → keep open. Real same-release managed daemon exclusion is now exercised, but no production creation/follow-up/replacement/terminal witness, old-executable fencing, strict import or equal-durability/physical acceptance.
  - #323 → keep open. No new general reconnect/re-delivery, durable claim, bounded-query or projection-catch-up acceptance. #325/#327–#330 → no new closure evidence; retest after the respective replacements.

### Round 75 — #319 startup receipt gates and K1b production-wiring review

- **Resume here.** Round 75 is **merged into local `main`** (no conflicts, `--no-ff`); it was not pushed. Start from `main`; do not assume a fixed HEAD. Read the [reviewed K1b wiring design](../superpowers/specs/2026-12-05-k1b-daemon-intake-recovery-design.md) and [startup receipt/owner slice](../superpowers/specs/2026-12-05-startup-receipt-recovery-design.md). Route A still applies. JSONL remains authoritative. Do not merge `round-70-child-facts-experiment` or `round-65-event-index`.
- **Delivered narrow behavior.** In the listening-but-recovering window, an exact receipt from its registered durable Agent gets `assignment_pending` before receipt/delivery side effects, but only when the Order originates on this Host; a receipt whose authority is another Host proceeds immediately. An owner Host now defers active-state checks until its own tracking recovers; a Root still forwards queries for another owner. Old code returned `active: false` in both RED controls, and the broad-receipt-guard control parked a remote-owned order. The isolated same-home Agent and three-Host plaintext window prove the exact existing queue and persisted receipt timestamp are retained, same-connection retry executes once, known external owner and first cross-Host relay still work, and another child cannot override the target binding. Existing TLS/relay regressions ran; the TLS startup window, general re-delivery, durable claim and derived catch-up are not accepted.
- **Next.** Finish internal recovery versus external-delivery gating, Agent active-order reconciliation and TUI takeover. For scoped quarantine, preserve pending records and prove a reliable gap path for one-way Host notifications (throwing from the handler returns no acknowledgement), then cover cross-Thread close/note and cascade outcomes, retention and attachment cleanup. Before enabling any production intake witness, prove managed writer exclusion, legal large frames/legacy tails, identity-scoped durable key and original-response loss behavior, and exact installation/replay ordering. Then wire ordinary create/follow-up; later replacement and K1c. K2 bounded projection, slow UI backpressure, reliable Host progress, runtime/test consolidation and equal-durability capacity remain.
- **Isolated evidence only.** On this filesystem, no-overwrite hard-link publication retained the staged inode and preserved an occupied target; a fresh reader after synthetic `SIGKILL` distinguished reserved, linked-empty and collision cases. A separate SQLite lease probe blocked contenders through the real and symlink paths, and released on `SIGKILL`. Neither integrates all production writers, proves old-binary fencing, or represents physical power-loss acceptance. The existing PID file is not sufficient evidence for writer exclusion. Warm comparison baseline (Node 24.22.3/macOS arm64, nine samples): 100→10,000 events, assignment hit 0.171→12.30 ms and miss 0.154→11.88 ms; 200-parent high-fan-out median 167.8 ms. No candidate or product speedup claim.
- **Verification/operations.** Final default suite: **271 files, 1,621 passed, 2 default skips**, re-run on the merged `main` tree after the merge. The startup regression, real Host, TLS and direct-link focused suite passed 31/31; the three K1b legacy/isolated witness files passed 12/12. Root and Web typechecks, offline routing 67/67, and isolated cached offline build/installed-package smoke passed (including real closed-Thread SDK and read-only Pi/OMP). Existing large-Web-chunk warning; online dependency resolution and Discord runtime fetch were not exercised. The merge used `--no-ff` with no conflicts and was not pushed; a later push needs its own authorization. No live daemon restart, paid call, schema/authority switch, release or physical test this round. Keep production device power-loss and coordinated cutover behind separate approval.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record narrowly verified startup receipt/owner gates and wiring review; no production command witness, bounded projection, transport or capacity acceptance.
  - #321 → keep open. Synthetic process evidence only for first-file/lease; real create/follow-up, replacement, cancel/close/cascade, strict import and equal-durability acceptance remain.
  - #323 → keep open. Startup receipt waiting/forwarding evidence does not close general reconnect/re-delivery, durable claim, bounded queries or catch-up. #325/#327–#330 → no new closure evidence; retest after replacements are ready.

### Round 74 — #319 Order recovery evidence and independent consolidation

- **Resume here.** Route A still applies. The round used `refactor/round-74-kernel-recovery`; inspect it and local `main` rather than assuming a fixed HEAD. Read the [roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md#round-74-接单恢复证据与独立收敛), the [legacy baseline](../superpowers/specs/2026-12-05-k1b-recovery-baseline-design.md) and the [isolated restart witness](../superpowers/specs/2026-12-05-k1b-restart-witness-design.md). No live authority or protocol change; no automatic migrations.
- **K1b evidence, not a production fix.** Real HTTP and same-home reopens reproduce the committed first Order with no row and a follow-up hiding behind a closed predecessor; both fault-removal controls got 200 rather than the intended injected 400. Legacy reverse reads accept a valid unterminated JSON record in an open-Thread fixture; a later append seals it. The isolated witness uses exact LF-framed bytes and an adjacent-tail digest, a durable reservation, new processes after `SIGKILL`, and independent read-only SQLite checks. It distinguishes complete/unwritten/unknown, keeps unknown in a capped scope, and verifies idempotent synthetic current-row repair on both sides of projection commit. It assumes the fixture has an exclusive writer and stable paths; it neither protects arbitrary earlier bytes nor exercises production resume, receipts, attachments or publication.
- **Product slices.** [Client SSE framing](../superpowers/specs/2026-12-05-sse-framing-consolidation-design.md) shares LF/UTF-8/first-field parsing in CLI follow/tail, MCP wait and Connector. Request, stop, JSON error, named data and cursor policies remain in the callers. [Exact result evidence](../superpowers/specs/2026-12-05-exact-result-evidence-design.md) shares same-journal reads for result/declines under the existing Agent/Observer authorization (two calls to one for the exact view). If resolved result metadata changes the authorized journal, an Agent/Observer request fails closed before returning any mixed evidence. HTTP shape and old-order evidence remain; other tail scans are untouched.
- **Independent work.** A real loopback paused reader of `/api/events` demonstrated continued queueing after `write(false)` on a synthetic 6 MiB body burst. This is Node writable-queue evidence, not snapshot recovery or a shipped backpressure fix. `node scripts/perf-task-fanout-exact.ts` proved a tie-breaker changes selection at 10,002 tied children and exact status (`awaiting_report` → `done`); it is an oracle and negative control, not a bounded projection or benchmark gain. The old truncated candidate also passed `--check-only`. Supervisor source review identified that an already running member still gets launch, path and permission revalidation before the no-spawn branch; skipping the second call without replacing those checks is unsafe. No runtime or bulk test deletion change.
- **Next.** Review a separate production-wiring spec: scope readiness must be installed before legacy cancelled repair, reads that could authorize writes, registration-related redelivery and replay. Decide when to retire completed association evidence and coordinate it with retention and duplicate/failure visibility. Exercise real daemon process interruption, correct owner/attachment handling and exact old/new caller identity before changing create/follow-up, then replacement, then K1c. Distinguish benign append failure from ambiguous durable state on every entry. For K2, build the full incremental query candidate with write/rebuild and permissions evidence; design slow-reader recovery for UI and separate reliable Host progress. Full-run and integration state are recorded below. No merge of `round-70-child-facts-experiment` or `round-65-event-index`; only synthetic/isolated homes used.
- **Verification and Git.** Final default suite passed **271 files, 1,618 tests, 2 default skips**. One earlier complete run failed `bridge.test.ts` (supervised Codex fresh reply was `undefined`); focused bridge and the final run passed, with no bridge code changed or root cause proven. Root/Web typechecks, offline routing rules 67/67, both scratch high-fanout controls and isolated cached release smoke passed, including the installed SDK reading a real closed Order and read-only Pi/OMP probes. Existing Vite >500 kB warning; online dependency resolution and Discord runtime fetch not exercised. No bulk LOC deletion or production speedup claim. Direct tail reconnection and controlled post-catch-up mismatch tests remain coverage opportunities (the pre-catch-up mismatch and ordinary real cross-Host report catch-up are verified). Completed slices are local branch commits; no merge to `main` or push because this round's full production K1b/other planned work is incomplete.
- **Human/operations gates.** No production restart, physical power loss, production data migration, release or authority switch. Apply the cutover authorization only when the candidate, multi-Host reconciliation and old-writer fencing are independently verified; actual device power-loss needs separate authorization. This round's temporary push authorization was conditional on completing the round; do not carry it forward.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record client framing, read reuse, recovery evidence, slow-client and high-fanout negative controls; production kernel wiring/projections, backpressure, runtime, duplicate test retirement, capacity and cutover remain.
  - #321 → keep open. Legacy restart defects reproduced and isolated process-interruption witness exercised. No production command commit/recovery, exact terminal or cascade repair, candidate import, device durability or same-level performance acceptance.
  - #323 → keep open. No production reconnect/re-delivery, durable claim, full bounded query or projection catch-up acceptance. #325/#327–#330 → no new closure evidence; retest after replacements are ready.

### Round 73 — #319 architecture diagnosis and K1b replacement preparation

- **Resume here.** Keep [route A](../superpowers/specs/2026-12-05-cafe-kernel-consolidation-design.md) and read the [updated roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md), [reviewed K1b design](../superpowers/specs/2026-12-05-order-intake-commit-design.md), [execution plan](../superpowers/plans/2026-12-05-replacement-preparation.md) and [K1c boundary](../superpowers/specs/2026-12-05-order-terminal-commit-design.md). Check actual remote `main`, local checkout and live process separately; this round's integration/push permission does not carry forward.
- **Delivered.** Under a pending replacement's routing/preflight, keep staged uploads and the current Order unchanged, and do not write new owner or private delivery data. Before legacy staging, recheck caller/daemon, exact current turn, expiry, target binding and canonical payload and attachment metadata. Stable replacement uses the existing `order.replaced` writer, old Order's `:previous` read view and dispatch. No changes to ordinary creation/routing order, append disposition, post-append replay, restart, schema or protocol. After synchronous staging starts, legacy partial writes are still possible.
- **Design gate.** Do not just move creation append before metadata: `recover()` enumerates open SQLite rows, so it cannot find a committed first turn with no row or an ordinary follow-up behind a closed row. First design and exercise a bounded Store-owned repair hint and exact restart verification, before affected intake/delivery. Full, unwritten and uncertain attempts (including valid JSON without a newline) need distinct dispositions and a non-evictable bound. For replacement, unknown must fence old timers/receipt/retries, not emit a false inactive receipt; inert tracking with canonical assignments has to observe staged events after publishing and before sending. Next do cancellation/close and per-descendant cascade, not a cross-Host transaction. The independently reviewed K1c constraints distinguish exact descendant keys, mid-cascade interruption, and the separately written parent note; current recovery does not provide those guarantees.
- **Verification.** Six cases failed before the replacement change; related focused suite passed 89/89, and the final three-file rerun passed 30/30. An independent source review found no merge blocker within the replacement preparation slice. The unchanged serial baseline had 1,597 assertions passing and 2 skips but exited 1 due to an unhandled `connection closed` in `clarification-direct` teardown. The new normal-concurrency suite exited 0 (266 files, 1,602 passed, 2 default skips). Root/Web typechecks, offline rules 67/67, Vite release build and cached offline bundle install passed, including packaged read-only Pi/OMP. Existing >500 kB Web chunk warning; offline Discord runtime fetch and online dependency resolution not verified. Claude plugin validation passed with its existing timer-type and icon warnings; mocked plugin tests passed 6/6. No runtime restart, production/physical test or paid calls.
- **Baseline, not a performance gain.** Re-ran `node scripts/perf-query-recovery.ts` in the worktree. Nine warm read samples: 100→10,000 journal entries gave assignment hit median 0.164→11.53 ms and miss 0.163→11.66 ms; a 200-parent high-fan-out call took 186.73 ms median. No candidate arm or production claim for that script. In the separate scratch `perf-task-fanout.ts` comparison the legacy, complete sort-key index, and maintained cutoff arms reproduced 669.09 / 193.26 / 2.43 ms median (nine warm reads). Only the truncated current-Thread status arm is covered, not exact history, cold/p99, mixed load, equal durability, recovery or shipped speedup.
- **Human gate.** Keep JSONL authoritative. No merge of `round-70-child-facts-experiment` / `round-65-event-index`, automatic migration, or live data as a candidate. Actual device power loss and coordinated production authority/protocol switch require separate authorization and an independently verified multi-Host runbook. Continue independent proof/design work without waiting for these gates.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Diagnosis and replacement preparation delivered; production projections, transport/runtime/test consolidation, performance and cutover remain. No code-halving or production 100× acceptance this round.
  - #321 → keep open. Create/follow-up and replacement have distinct reviewed requirements; only pre-append replacement preparation shipped. Durable append reconciliation, close/cascade, exclusive candidate, strict import, process/physical interruption and same-durability measurements remain.
  - #323 → keep open. No new reconnect/re-delivery, durable claim, projection catch-up or full bounded-query proof. #325/#327–#330 → no new closure evidence; retest after their replacement paths are ready.

### Round 72 — #319 measurable consolidation gates and K1a owner assignment

- **Resume here.** [Route A](../superpowers/specs/2026-12-05-cafe-kernel-consolidation-design.md) stays in force. Read the [roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md), the independently reviewed [K1a spec](../superpowers/specs/2026-12-05-owner-assignment-commit-design.md) and the [verified plan](../superpowers/plans/2026-12-05-owner-assignment-commit.md). Check current branch, actual `origin/main` and live process state independently; a clean checkout does not show which code the live Root loaded. This round's local integration and one-time push authorization do not carry forward.
- **Architecture.** Tracked product TS/TSX ≈40.9k lines, test bodies ≈32.4k across 266 files. The roadmap ties deletion to retained user/failure evidence, and separates byte/operation-count regressions in CI from p99, sustained load, memory and recovery measurements on a stable runner. Concrete retirement candidates: assignment full-journal validation, repeated exact-result/decline reads (different callers/ordering remain), four SSE framing loops (backpressure separately), repeated approved-member starts and the test-only pending write helper once the real replay path has equivalent fault coverage. No code was deleted to hit a quota.
- **Delivered K1a.** A normal local-owner assignment (including a first clarification-answer assignment) prepares a path-free change, revalidates current turn/identity and strict preflight facts, appends through the existing JSONL writer, and installs exact proof before publishing. A staged rejection replayed synchronously may prevent any ACK timer or delivery. On append exception, check only the attempted bytes: verified full line means exact same assignment/event ID on retry and dedupe; confirmed unwritten permits old retry; torn or unproven holds that target for this live tracking instance. Reboot/torn-tail repair, orphan private rows, replay made durable and full command transactions are not solved by this slice. Keep clarification's earlier retry timer. Current-turn proof is a keyed scalar SQLite read; legacy append still fully scans history for assignment clashes.
- **Evidence.** Baseline serial: 266 files, 1,590 passed, 2 default skips. Seven owner tests failed as intended before implementation; two follow-up controls separately caught duplicate full-append replay and a whole-row JS load. Final full run: 266 files, 1,597 passed, 2 default skips; final focused rerun: 44/44. Independent design and code review, root/Web typechecks, offline routing 67/67, isolated Web build and offline tarball installation passed, including the packaged read-only Pi/OMP probes. Vite's large-chunk warning remains. No online npm resolution, Discord runtime fetch, paid model call, live restart, deployment or npm publish. A setup command mistakenly started in the main checkout and was stopped; tracked files stayed unchanged and `npm ls` was healthy, but byte parity of its `node_modules` was not checked. All subsequent installs/builds ran in the isolated worktree.
- **Performance baseline, not a gain.** `node scripts/perf-query-recovery.ts`, nine warm samples, Node 24.22.3/macOS arm64: 100→10,000 journal events gave assignment hit median 0.163→12.40 ms and miss 0.143→11.98 ms; a 200-parent high-fanout call was 191.28 ms median. Still no candidate comparison, production p99, equal durability, product capacity, code-halving or 100× acceptance.
- **Next.** Continue #319 first. K1b: review create/follow-up and replacement as distinct observable command boundaries; normal creation precedes asynchronous routing, while replacement validates and commits the old/new turn together as observed, with distinct attachment and predecessor evidence. Then cancel/close and cascade, then reuse only proven-equal rules. Independent read-side exact evidence and byte framing can proceed without a new authority; defer other issues' dedicated retests until their replacement is ready. No generic path/offset `EventLog` and no default startup migration.
- **Human gate.** JSONL remains authoritative. Do not merge `round-70-child-facts-experiment` or `round-65-event-index`. Real device power-loss testing and a production authority/protocol switch need separate authorization and an independently verified multi-Host runbook. Do not use live data for the candidate.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record roadmap gates and the K1a implementation; production projections, transport, runtime/test consolidation, performance and cutover all pending.
  - #321 → keep open. K1a proves the normal assignment boundary only. Creation/follow-up/replacement, cancellation/close, cross-restart unknown-append recovery, exclusive candidate, strict import, process/physical interruption and same-durability performance remain.
  - #323 → keep open. Legacy new-intake gate and K1a do not prove reconnect/re-delivery, durable claim, projection catch-up or bounded full queries. #325/#327–#330 → no new closure evidence.

### Round 71 — #319 kernel-first design and exact close evidence

- **Resume here.** The owner chose [route A: consolidate the kernel, then switch authority once](../superpowers/specs/2026-12-05-cafe-kernel-consolidation-design.md). Read it with the [roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md) and [K0 plan](../superpowers/plans/2026-12-05-cafe-kernel-consolidation.md). Establish local Git, the actual GitHub `main` ref and live daemon health separately; a healthy process at the same package version does not prove it has loaded the current checkout.
- **Independent design review.** Replaced the initial draft: a journal cannot reproduce transient heartbeat activity or later address changes; historical follow-up and current Thread projections are not duplicates. `recover()` additionally reconciles assignments, private facts, timers and peers; don't swap it for a replay of `track()`. Narrow exact evidence first, then design a locator-free, revalidated command change set. Do not build a generic `EventLog` around JSONL paths/byte offsets. Explicitly reconcile non-event facts and authorized replication cursors before selecting the new authority. No unmeasured code-reduction percentage or 100× promise.
- **K0 implementation.** A named `Store.readOrderClose` still uses the legacy JSONL tail scan; the same close-view rule is used by daemon lookup and SSE. Last matching append wins regardless of timestamps. Replacement creates a read-only `:previous` cancellation for the previous Order, not a new persisted event or a close of the replacement. The live-open path, metadata fallback, permissions, event order and schema are unchanged. This is not a bounded read, transactional command seam, delivery gate, or production speedup.
- **Verification.** Independent implementation review found no integration blocker. Baseline serial suite: 265 files, 1,588 passed, 2 skipped. K0 serial suite: 266 files, 1,590 passed, 2 skipped; final seven-file rerun: 53 passed, including stored selection and old-turn live/replay SSE with no synthetic append. Root/Web typechecks, offline routing 67/67 and diff checks passed. Web built in an ignored scratch directory without overwriting live assets; the existing >500 kB chunk warning remains. The npm bundle built in a separate ignored source snapshot and its CLI returned the expected version. No installed-package/runtime smoke, migration, device power-loss run or new benchmark this round. The live Root passed a read-only health check; it was not restarted or repointed. No paid calls or npm publish.
- **Next.** Continue with [#321 Task 1's command boundary](../superpowers/specs/2026-12-04-event-commit-seam-design.md#候选接缝必须满足的条件后续实现). In a separate reviewed slice, prepare a command without visible writes, revalidate at commit, distinguish before-/after-append failures, and only publish committed outcomes. Use an independently reviewed exclusive scratch harness for subsequent candidate, import and durability work. Keep #323/#325/#327–#330 acceptance separate; finish full/partial/exact high-fan-out and mixed-load evidence before a product projection.
- **Human gate.** The round's Git integration permission does not authorize using live data in the candidate, device power-loss testing, or a production authority/format/protocol cutover. Production needs an independently validated multi-Host runbook and explicit stop-the-world window. JSONL is still authoritative; don't merge `round-70-child-facts-experiment` or `round-65-event-index`.
- **Ledger recommendations (external ledger not read or edited):**
  - #319 → keep open. Record approved architecture direction, review corrections and the exact-close read slice; no code-halving, production performance or authority acceptance.
  - #321 → keep open. Locator-free command change set, commit revalidation, exclusive candidate, strict import, process interruption, device power loss and same-durability performance remain.
  - #323 → keep open. Round 70 only proved fresh intake; reconnect/re-delivery, durable claims, projection catch-up and full bounded queries remain. #325/#327–#330 → no new closure evidence.

### Round 70 — #319 high-fan-out experiment and legacy intake guard

- **Resume here.** Read the [roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md#round-70-截断分支与新单入口), the [reviewed design](../superpowers/specs/2026-12-06-task-facts-and-readiness-design.md) and [plan](../superpowers/plans/2026-12-06-task-facts-and-readiness.md). Recheck Git, the actual GitHub ref and the live process; do not assume a fixed HEAD or that the running Root has picked up source changes.
- **Delivered.** Managed startup refuses new commands at `createOrder()` before caller or idempotency writes until the legacy recovery pass returns. Health stays accessible and reports `orderRecovery`. Real loopback HTTP and registered WS tests retry the same keys after a held Supervisor restore; drain and existing keyed replays remain distinct. Failed recovery preserves the original error, closes the listener and SQLite, and releases the lock even if teardown writes fail. A repeated stop cannot release a replacement daemon’s lock. This is not a delivery gate, automatic client retry, proof of complete JSONL/metadata recovery, or projection progress.
- **Measured, not shipped.** `node scripts/perf-task-fanout.ts` compares the existing read, complete sort index and maintained 10,000th key on 200 synthetic parents, four with 10,001 tied children each. Nine warm samples: median 630.5 / 190.2 / 2.49 ms. Cutoff/delta and status parity cover inside/outside open work, clarification, prior turn, exactly 10,000 and crossing the threshold; a wrong cutoff is rejected. RSS before/after is not peak. The prototype is only for current Thread status in the truncated branch; no production index, schema, migration, exact-history change, end-to-end 100× or production tail-latency acceptance.
- **Verification.** The independently reviewed design and final source changes were followed by RED→GREEN tests for intake, recovery teardown and repeated stop. The final serial suite passed (265 files, 1,588 passed, 2 real-runtime cases skipped in the default suite). The focused post-fix run passed 16 tests across readiness, update, Root failover and Order authority. Root/Web and standalone benchmark typechecks, offline rules 67/67, and an isolated final Web build and offline installed-package smoke passed (including installed Pi/OMP read-only probes). Online npm resolution and Discord runtime fetch were not tested, and the existing Vite large-chunk warning remains. Claude plugin validation passed with warnings (test timer types and missing icon); all 6 mocked plugin tests passed. No npm publish. The running source Root was checked read-only; this round did not restart it.
- **Rejected branch.** Do not merge `round-70-child-facts-experiment`: exact history ties changed the selected set; the fallback defeated the work budget; multi-write derived state was not atomic. Also do not merge `round-65-event-index`. Ordinary startup stays on JSONL and adds no migration. No external ledger access, paid model calls or real data cutover.
- **Next.** Finish the #321 locator-free command change set, revalidation and exclusive scratch wiring. Use it to test a real delivery gate across register/reconnect/receipt/claim, distinguishing process crash from device power loss. Separately extend the query candidate to normal complete views and exact history with correct ties, measure bounded work including writes/rebuild/fallback and channel deltas under mixed load, and verify production cold/recovery budgets before adding any product schema.
- **Ledger recommendations (read-only):**
  - #319 → keep open: partial-branch algorithm evidence and first intake gate landed; product projection, transport/runtime/test consolidation and production acceptance pending. No code-halving or general 100× acceptance.
  - #321 → keep open: no new command seam, candidate authority, import or durability acceptance this round.
  - #323 → keep open: guarded new Order requests are verified; replay/delivery gating, derived catch-up and full bounded reads remain. #325/#327–#330 → no new closure evidence.

### Round 69 — #319 bounded list increment and legacy event preparation

- **Resume here.** Read the [roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md#round-69-查询和恢复进展), the independently reviewed [query/recovery design](../superpowers/specs/2026-12-05-query-recovery-design.md) and [event preparation boundary](../superpowers/specs/2026-12-04-event-commit-seam-design.md#round-69-的最小准备边界). Establish Git, GitHub and live daemon state anew. The Round 68 changes were already on the verified `origin/main` when Round 69 started.
- **Query delivered.** Fetch missing current Order IDs by primary-key batches after the Root RPC; preserve live cache precedence and keep the legacy two child selectors, per-parent caps, tie ordering and partial behavior. Do not render child cards just to compute parent status. Tests pin mixed exact/current views, repeated and missing keys, same Order ID under distinct parents, historical and Thread cutoff parity, and a parent advancing while awaiting Root. This does not bound worst-case SQLite work, including a possible sort on tied rows; no query schema or protocol change.
- **Benchmarks.** `node scripts/perf-lists.ts 200,2000 --http` now explicitly binds loopback, validates argument positions before setup, and counts complete JSON response bodies. The same page went from 400 to 7 warm SQL prepares, not 57× faster; HTTP snapshot bytes were unchanged. `node scripts/perf-query-recovery.ts` samples exact assignment hits/misses, one high-fanout list, and real HTTP/WS Order execution after restart. A tied 10k-child view can still hold the event loop for hundreds of milliseconds. First health, listen log, `runDaemon` return and first completed Order are observations, not a readiness gate. Neither benchmark measures production p99, device durability, real account usage or the per-request RSS peak. The existing `perf:store` also passed its exact 40,000-row FTS fixture and matching-hit assertions; this did not require a new change.
- **Legacy event prep delivered.** Close exceptions and failed-target/live-only eligibility are pure; ingress validation, dependency staging, old mutable state and write/publication order are unchanged. Stale `daemonsChanged` snapshots still update neither addresses nor capability evidence (the address behavior now has a regression test). JSONL baseline now reopens after the original Order, follow-up and cancellation, verifies exact result rights, and reads raw bytes across before-append/nonpublished-after-append fault boundaries. This does not close #321 Task 1 or make JSONL and SQLite atomic.
- **Verification and operations.** Independent review preceded each new design and the final change set. Typecheck, serial full suite (264 files, 1,585 passed, 2 skipped), final targeted rerun (160 passed), 15×-scale heartbeat check, offline rules (67/67), and isolated Web build/installed package smoke passed. Installed Pi/OMP read-only probes did run; the package used offline cached dependencies, so online resolution was not tested. Vite retains the existing large-chunk warning. The source Root was idle before restart, then reported a new healthy process at the same version with five online Baristas and no in-progress Order. Check local `main` and the actual GitHub ref rather than assuming a stale tracking ref or a fixed commit.
- **Next.** For #319 prioritize a true high-fan-out work/latency and memory budget and an incremental projection candidate; then move safety-critical recovery before command/delivery admission, keep rebuildable views independently resumable, and test interrupted/corrupt/oversized records. Finish #321's locator-free command prepare/commit/publish boundary and exclusive scratch wiring before building the candidate backend. Then validate real crashes versus power loss, per-scope receipt/claim, strict import, same-durability performance, backpressure, runtime reconciliation, and test/legacy retirement. JSONL remains authoritative; do not merge `round-65-event-index` or add normal-start migration. No external ledger access, paid model work or production data cutover.
- **Ledger recommendations (read-only):**
  - #319 → keep open: measured query reduction and independently reviewed design landed; high-fan-out stall, recovery gate, transport/backpressure, runtime/test consolidation and production acceptance pending. No code-halving or 100× acceptance.
  - #321 → keep open: pure event admission and stronger exact JSONL baseline landed; full command change set, exclusive scratch candidate, fault/import/durability comparisons pending.
  - #323 → keep open: compatible list increment and startup observations, not full bounded queries/readiness. #325/#327–#330 and prior held issues → no new closure evidence.

### Round 68 — shared route candidates and real JSONL Order baseline

- **Resume here.** Read the [roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md), [route spec](../superpowers/specs/2026-12-04-reachability-rule-design.md), [Order boundary spec](../superpowers/specs/2026-12-04-event-commit-seam-design.md) and [round plan](../superpowers/plans/2026-12-05-round-68-architecture-increments.md). Establish current branch/HEAD and live process state; no fixed HEAD. Product storage is still JSONL. The external ledger was not read or edited.
- **Delivered.** Shared Host route candidates now serve routing and clarification retry; a synchronized clarification can use the existing authenticated direct link while Root is offline. Root child capability snapshots are bound to the authenticated Peer and consulted only through the active uplink. Owner-side final/failure tracking is not mistaken for recipient evidence. New TLS tests prove actual answer delivery, same-ID retry after assignment write failure, explicit stale-address failure without ACK/reply, and reopening a failed delivery for exact retry after the requester returns. A returned Host with a changed endpoint still needs the normal address-refresh/recovery path; the retry test proves the recorded answer is no longer permanently terminal, not automatic endpoint rediscovery.
- **Order baseline.** `tests/order-authority-baseline.test.ts` uses actual HTTP/WS and `managedAgentResumeStore`, distinguishes receipt, ACK, durable claim and actual execution, resumes identities after a same-home daemon restart, and checks exact old/follow-up/cancelled reads and unrelated-Agent denial. Separate injected faults record no journal before append versus a complete journal line with failed projection and no publication. `publishRecordedEvent` only makes existing post-write publication/tracking order explicit. **Task 1 is partial:** command-level prepare/commit/publish and candidate recovery are not accepted; do not describe JSONL as atomic.
- **Integration.** The verified round was merged locally into `main` without conflicts. Push was attempted but GitHub HTTPS failed (`LibreSSL SSL_connect: SSL_ERROR_SYSCALL`); `gh` also reported an invalid keyring token. Do not claim origin is updated: check `git status -sb` and retry an authenticated, reachable push before further remote work. No force push or credential/configuration change was made.
- **Verification.** Typecheck; serial full suite **262 files, 1567 passed, 2 skipped** after the final-review fix; offline rules **67/67**; isolated Web typecheck/build and installed-package smoke passed, including installed Pi/OMP read-only probes. Existing Web large-chunk warning remains. Release smoke used cached offline installation (`npm_config_offline=true npm_config_audit=false npm_config_fund=false ... --skip-build`) after the script's `--offline` flag was found not to reach npm install. No personal npm configuration changed. The idle source Root was restarted after the final fix; health is good and teamlab restored to 4/4 online with 0 open. No live migration or paid call.
- **Measurement.** `node scripts/perf-lists.ts 200,2000 --http` measures real loopback HTTP with exact page/count checks; 9 warm samples, Node 24.22.3/macOS arm64, metadata-only fixtures. Snapshot median 27.46→32.02 ms, channels 3.61→19.41 ms for 200→2000 stored rows; response bytes about 226 KB versus 224 B. Local projection still uses 400 prepares for 200 parents. These are not cold disk, p99, real history, capacity or a shipped speedup. Do not merge `round-65-event-index`.
- **Next.** Finish #321 Task 1's reviewed command boundary without claiming candidate storage; then Task 2/3 candidate transaction, actual process/power-loss separation, strict import parity and equal-durability measurements. Independently design bounded list projections and recovery readiness (#323/#325) before removing old paths. Transport framing/backpressure, runtime ownership and test-fixture consolidation remain separate. No code-halving or 100× acceptance.
- **Ledger recommendations (read-only):**
  - #319 → keep open: route rule consolidation and JSONL/HTTP evidence delivered; no overall architecture or performance acceptance. #321 → keep open: real baseline delivered, full commit seam and candidate/crash/import/durability gates pending.
  - #323/#325/#327–#330 and #331–#336 → no new issue-specific acceptance. #289/#293/#300/#304 retain Round 64 gates; #307/#316 stay closed.

### Round 67 — #319 module boundaries, scoped diagnostics and cleanup

- **Resume here.** The owner chose a product for long-running single-machine/small-team deployment: hands-off normal operation and recovery, with a human-confirmed stop-the-world protocol cutover. Internal restructuring is allowed, not loss of features, permissions, or history. Read the [roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md), [independently reviewed consolidation scope](../superpowers/specs/2026-12-04-cafe-module-consolidation-design.md) and [baseline plan](../superpowers/plans/2026-12-04-module-consolidation-baseline.md). Inspect the live checkout and process; do not assume a fixed HEAD. Leave `.DS_Store` alone.
- **Delivered scope.** `node scripts/perf-lists.ts 200,2000` checks fixture size, page boundaries, and channel counts, then reports nine repeated metadata-only reads and SQLite `prepare()` calls. One ordinary Root list of 200 rows with no live metadata cache uses 1 list prepare and 400 projection prepares. This does not measure HTTP, cold disk, production capacity, or p99. Product source shrinks by 25 lines and tests by 17: unused TLS/Web helpers, duplicate Barista help and TLS leaf reuse; `/api/agents/stats` and both retained assertions remain.
- **Verification.** Final serial run: 260 files, 1560 passed, 2 skipped; the two removed cases have equivalent retained assertions. Root/Web and standalone benchmark strict type checks passed; offline rules 67/67; isolated Web build and offline installed-package smoke passed (including Pi/OMP read-only probes; existing large-chunk warning). On the corrected fixture, 200 → 2,000 stored rows changed channels median from 1.63 ms to 16.45 ms; 200-row projection median was 15.56 and 16.13 ms respectively. No speedup is claimed.
- **Excluded prototypes.** Do not reapply the scratch batch/covering-index/SSE/predicate experiments as a patch. A global `LIMIT` starves other parents, and prefetch before awaiting the Root can make latest-Order and child evidence disagree. A covering index does not change growth order and needs startup/write/space evidence. Sharing SSE framing is not permission to change stop, cursor, or reconnect behavior. Scratch-only exploratory timings are not shipped performance gains. Do not merge `round-65-event-index` or migrate real data in ordinary startup.
- **Next independent work.** Start [#321 Task 1](../superpowers/plans/2026-12-04-order-authority-candidate.md#task-1-freeze-the-external-baseline-and-introduce-a-narrow-seam): script the same real Order across both future arms, distinguish durable intake/ACK from actual runtime hand-off, and independently review the validate/commit/publish split. Then build bounded projections and replay in isolated phases. Physical or protocol cutover remains behind separate approval, strict read-only import, backup/reconciliation, crash/recovery drill and same-durability comparison.
- **Ledger recommendations (read-only):**
  - #319 → keep open. Record the design decision, metadata diagnostic and mechanical cleanups; no 100×, halving, or end-to-end acceptance. #321 → keep open pending real Order baseline/seam, candidate data, crash/receipt/claim, history parity and equal-durability measurements.
  - #323/#325/#327–#330 and #331–#336 → no issue-specific acceptance. #289/#293/#300/#304 → retain Round 64 gates. #307/#316 → stay closed. External ledger was not refetched or edited.

### Round 66 — #319 roadmap, reliable baseline, and one aggregation per list

- **Resume here.** Read the [architecture roadmap](../specs/2026-12-04-cafe-architecture-roadmap.md), [real Order slice spec](../specs/2026-12-04-order-storage-slice.md), and [candidate implementation plan](../superpowers/plans/2026-12-04-order-authority-candidate.md). Check `git status -sb`, `cafe daemon status` and `cafe team status teamlab` rather than relying on an old checkout or process. Leave `.DS_Store` and unrelated branches alone. Never merge `round-65-event-index`.
- **Decision.** Cafe is a long-running single-machine/small-team tool. The owner chose one coordinated protocol break when the replacement is ready, not indefinite mixed-generation support. Preserve features, permissions and history. Old daemons should eventually fail with an upgrade hint; no version bump or compatibility retirement shipped. `cafe update` currently refuses cross-protocol staging; cutover needs a separate verified install path. Production data still uses JSONL event authority + SQLite metadata. Target remains SQLite WAL (NORMAL default, FULL optional), async JSONL export and one writable DB initially.
- **Completed baseline stage.** `npm run perf:store` now asserts 40,000 rows in FTS and its dedupe index (old fixture failed at 20), one matching exact event in both the journal scan and FTS, and zero added heartbeat rows. Not a candidate-authority or equal-persistence benchmark. `/api/teams` and `/api/channels` each aggregate outcomes once per request with three rosters (was 3 and 4 respectively); the channel list builds only the roster facts it needs. No cache, schema, config, protocol or public response change. Regression covers channel conflicts, distinct counts, empty channels and a fresh request seeing a write.
- **Verification.** Default suite 260 files, 1562 passed, 2 skipped; root/Web typechecks; offline routing 67/67; isolated Web build and offline installed-package smoke, including the Pi/OMP read-only probes. Existing large-chunk warning; live Web build not overwritten. `node scripts/storage-transaction-proof.mjs` passed again (synthetic process interruption only). Existing real Order intake/cancel/exact-result tests: 21/21 on JSONL. The local Round 63 SIGKILL replay again recovered one cancelled close without dispatch, preserving the existing close where one was recorded. These are old-authority baselines, not candidate storage acceptance.
- **Local rollout and review.** Independent implementation review found no blocker. Deferred low issue: a failed benchmark assertion leaves its own scratch directory for inspection. Restarted the idle source Root; `/api/health` returned healthy on a new process, `/api/channels` worked, and teamlab restored itself to 4/4 with 0 open. Did not migrate authority, rebuild live Web assets or change personal settings.
- **Next.** The first #321 spec review blocked direct implementation; the revision addressed in-memory state before commit, durable command idempotency, the single owner retry source, real daemon/Agent crash witnesses and strict import. Follow-up review accepted drafting the plan. Start with Task 1: freeze one real, reusable Order trace, then review the explicit commit/read seam before enabling a candidate. No SQL candidate, migration, equivalent durability comparison or authority switch has run. Production cutover requires its own drill and approval; no paid/live model or personal Pi change was needed.
- **Ledger recommendations (read-only):**
  - #319 → keep open. Record the roadmap and first measurement/query increment; no code-halving or end-to-end 100× claim. #321 → keep open pending real scratch candidate, crash/receipt/claim evidence, import parity and same-durability measurements.
  - #323/#325/#327–#330 and #331–#336 → no issue-specific acceptance; retain current status. #289/#293/#300/#304 → keep Round 64 acceptance gates. #307/#316 → remain closed. External ledger not edited or refetched.

### Round 65 — #319 architecture direction and offline storage proof

- **Resume here.** Read [architecture decisions](../superpowers/specs/2026-12-04-cafe-core-architecture-design.md) and the [bounded proof plan](../superpowers/plans/2026-12-04-storage-transaction-proof.md). Check `git status -sb`, `cafe daemon status` and `cafe team status teamlab` for live state. At handoff, the local Root health was good and teamlab was 4/4 with 0 open. No live restart, personal Pi change, paid provider call, or product storage migration. Leave unrelated untracked paths alone.
- **Design.** SQLite WAL as the future per-Host event authority; `NORMAL` by default with a future restart-required `FULL` option; JSONL as asynchronous export; archive rotation by month or size, whichever comes first (month-only if necessary). Independent reviews kept the first authority in one writable DB, separated per-source replication cursors from legacy progress, required retention/export non-resurrection and atomic authority selection across archive recovery, and preserved non-event authorization and dispatch facts. ADR-0003 still describes the current authority.
- **What passed.** `node scripts/storage-transaction-proof.mjs`: isolated native SQLite WAL/NORMAL, writer killed after all three writes were staged and again after commit with a live connection. Reopen checked exact absent/present rows, idempotent retry, changed-input refusal and projection rebuild. The `CAFE_STORAGE_PROOF_CONTROL=early-exit` and `uncommitted-rebuild` controls failed without a verdict; a suppressed-signal mutation also failed within the exit budget. This is synthetic process interruption, not real Order lifecycle, cutover, power loss or a durability claim about a deployed Cafe.
- **Do not merge `round-65-event-index`.** That retained experiment duplicated the event journal as a derived SQLite index. The full run stalled; an isolated child reproduced a no-progress loop on an unterminated journal tail (`offset < fileSize` with unchanged `offset`). Whole-Order indexed reads also regressed on the large synthetic case. Neither the experimental index nor its `store.synchronous` config is in the delivered product. Do not cherry-pick those runtime changes or restart a live Root from that branch.
- **Verification on unchanged product source.** Default suite: 260 files, 1561 passed, 2 skipped. Root and Web typechecks, offline rules 67/67, and isolated Web build plus offline `test:release` passed, including the installed Pi/OMP read-only probe. Existing large-chunk warning remains. Baseline release build did not overwrite live assets.
- **Next.** Write a reviewed #321 slice spec for real create/assign/deliver/cancel/exact-read on a scratch Root, including owner/recipient recovery, historical import parity, commit/outbox crash windows and an equivalently durable benchmark. Gate live authority switch independently. No physical sharding, new wire cursor, async export, or status changes shipped. Human gates inherited from Round 64 are unchanged.
- **Ledger recommendations (read-only):**
  - #319/#321 → keep open; architecture and synthetic transaction proof are evidence, not a shipped authority or a hot-path speedup. #323/#325/#327–#330 → keep open; no product work this round.
  - #331–#336 → no changes, no fresh retest. #289/#293/#300/#304 → preserve Round 64 status and pending gates. #307/#316 → remain closed. `issuemd check`: 0 structural errors; 66 W278 archive-pointer warnings on the supplied copy.

### 2026-12-04 — Dogfooding round 64: reproducible observer acceptance, SDK feasibility, and dialog retest

- **Resume here.** Check `git status -sb`, `cafe daemon status` and `cafe team status teamlab`. This round changes documentation and an offline fixture, not product runtime, packaging or Web source. The running Root was not restarted; teamlab was 4/4 online with 0 open. Leave pre-existing untracked workspace paths alone; they are not part of the round. The supplied external ledger remains read-only with four open issues (#289/#293/#300/#304); #307 and #316 remain closed.
- **#289/#300.** The agreed scope is honest explicit end review and correct attribution, not automatic coverage. Independently reviewed [v4-40](../specs/v4-40-observer-acceptance-replay.md) and [plan](../superpowers/plans/2026-12-04-observer-acceptance-replay.md). Run `OMP_BIN="$(command -v omp)" node scripts/observer-acceptance-replay.mjs` on macOS. Two real OMP 19.4.1 processes used a local scripted provider: snapshot, front-door ask, observer exact read, observer continuation, front-door continuation. Verified receipt of the original digest, new follow-up already current during the old-ID read, fresh fact entering each actor through the intended tool result, and original Customer receiving the front door's final. `CAFE_OBSERVER_REPLAY_CONTROL=wrong-order` fails and never emits a success verdict. Missing runtime and interrupted-process controls also passed; runtime sandbox has fixture read-denial canaries. Local trace `output/observer-acceptance-ZBgCoH/`. No paid mode, credentials, automatic coverage, or independent model behavior claim.
- **Real model gate.** Next coordinate one synthetic, separately approved #289/#300 run; choose the actual provider/model before treating the budget as enforceable. See v4-40: exactly five authorized phases, one choice, max 1,024 generated tokens per call including reasoning where applicable, no retries/redirects/fallback, 120-second overall limit, validate stream/usage and reject any pre-forward leak or unexpected phase. Qualify the provider-specific forwarder locally first. Manually judge the scope/attribution of the snapshot, observer answer and parent report; a scripted positive result is only a transport pass.
- **#304.** [v4-36](../specs/v4-36-omp-defer-protocol.md) now has executable offline evidence for a distinct exclusive runner candidate using the installed **npm SDK 18.17.0**, not the standalone **OMP 19.4.1** CLI. Separate roots with colliding nominal job IDs stayed isolated; stock delivery woke the scripted model, the overridden session sink did not. Typed native Bash output matched exact job IDs before and after a fixture ACK. A later request remained held while the old job failed with exit 7; the exact result went to the sink and not to the new request or later context. A three-real-Order scratch integration went further: ordinary close released A; B and C started, and while C remained active A's original recipient appended one exact historical report despite a retry. Non-recipient and open-Order reports were refused; C completed with its own final. See `output/cafe-304-sdk-probe.w2qbeu/`, `output/cafe-304-held-request.7tjy0i/` and `output/cafe-304-sdk-orders.qdpvbk/`. Still no production adapter, managed launch evidence, pending state, durable ACK, or source/version for the original Pi `background-tasks` extension.
- **#293/#316.** Fresh installed-runtime isolation: OMP TUI sent zero keys and the same member replied after 147 ms from cancel close; Pi refused new work without ack (`unavailable: true`, `started: false`), one Escape dismissed the old prompt, and the same member replied 229 ms after cancel close. Both headless controls auto-cancelled one dialog, original and next Orders completed on the same process/Agent, and CLI + local observer digest showed the same count/time. See [v4-37](../specs/v4-37-headless-dialog-observation.md). No personal Pi settings or terminals were touched. The current observation remains process-local; it does not appear on a distant requester's exact Order.
- **Verification.** Default concurrent `npm test` passed twice on the round's unchanged product source (260 files, 1561 passed each, 2 skipped each). Previously seen `agent-state-restart`, `direct-links` and `team-sessions` parallel-only failures did not recur; cause remains unclassified. Root and Web typechecks and rules routing 67/67 passed. An independent source snapshot rebuilt Web and passed offline `test:release`, including the installed Pi/OMP read-only probes. The build retains its existing large-chunk warning. The live Web JS and CSS bytes match the isolated build; the live build was not overwritten. No paid model calls. The local Pi extension install dry-run reported the expected old-entry replacement without writing settings.
- **Needs a person.** Obtain individual approval for the concrete #289/#300 paid replay, and before migrating the personal Pi entry or touching a live terminal. Tester must supply the original Pi extension's package, source and exact version for #304, and decide requester visibility scope for #293. Do not contact the tester automatically or alter the ledger.
- **Ledger recommendations (read-only):**
  - #293 → close after tester confirms local process-level visibility is sufficient and the same member replies to the next Order in the specified terminal/headless cases. If remote requester attribution is required, retain that specific gap separately; do not infer Order association or add a fake headless waiting state.
  - #304 → keep open. Exact-ID manual reporting and restart-safe cancellation exist; SDK feasibility is not an integrated deployment or automatic resumption. Original Pi `LONG-DONE` remains unverified.
  - #289 → keep open pending honest end-review model acceptance; automatic coverage was intentionally not in scope. #300 → keep open pending independent model choice/attribution and preservation in the parent report; offline two-role evidence-path checks passed.
  - #307/#316 → leave closed; concurrent regression gate and same-worker headless `form` replay passed.

### 2026-12-04 — Dogfooding round 63: cancellation restart safety and exact evidence

- **Resume here.** Check `git status -sb`, `cafe daemon status`, and `cafe team status teamlab`. The read-only dogfooding ledger has four open issues (#289/#293/#300/#304), 0 structural errors and 62 W278 archive-pointer warnings on its supplied copy. #307 and #316 are already closed. Do not update the external ledger on behalf of its tester.
- **Interrupted cancellation.** [v4-38](../specs/v4-38-cancellation-recovery.md) and [plan](../specs/v4-38-cancellation-recovery-plan.md). Independently reviewed: before listening, the owner completes an exact local, journaled cancellation or restores the existing close to SQLite; never re-arms delivery for it. A conflicting close that prevents repair makes startup fail explicitly rather than scheduling the cancelled Order. The durable worker queue forgets the old assignment and the worker accepts a new Order. Two isolated `SIGKILL` controls produced one close each, with the existing ID/time preserved when already written. This is daemon-process interruption, not power-loss, remote worker termination or cascade recovery. Replay: `output/cafe-r63-cancel-crash.PM5Jvc/check.mjs`.
- **Exact Order evidence.** [v4-39](../specs/v4-39-exact-order-evidence.md) and [plan](../specs/v4-39-exact-order-evidence-plan.md). Independently reviewed: a registered asker's `order/result` no longer labels old failed or replaced Orders `done`; missing journal evidence fails instead of returning a fabricated result. A late local `subthread.closed` note uses the verified original parent Order even after a follow-up; mismatched evidence emits no note. The note remains one per child Thread and is not review coverage. Existing observer permissions and passive digest timing did not change.
- **#293 runtime retest.** Isolated OMP 19.4.1 TUI replied to the next Order without a keypress after cancelling built-in `ask`; Pi 1.7.0 TUI refused a new Order before starting it while the custom dialog stayed open, then replied to a fresh Order after one Escape. In installed headless OMP (`form`) and Pi (`select`) the supervisor cancelled one dialog, the original Order completed, and the same process and agent answered the next Order. CLI and passive local observer digest agreed on count and timestamp. No personal terminal or profile was altered. See [v4-37](../specs/v4-37-headless-dialog-observation.md) and `output/cafe-293-runtime/`, `output/cafe-r62-dialog-mns9vkex/`, `output/cafe-r63-pi-dialog-fynlr9ib/`.
- **#289/#300 next.** The installed OMP exact failure wake replay again retrieved the old decline in one tool read after a success replaced it as the current turn. Two runtime runs, three loopback provider requests; no unrelated passive evidence on the wake. [v4-35](../specs/v4-35-observer-evidence.md) has the controlled real-model acceptance and recommended local explicit end-review design. Distinguish evidence offered from evidence cited; a review is not a child assignment and must not hold the parent. Automatic requester-visible coverage has not been implemented. Do not steer ordinary digests or add middle sampling as a substitute for exact evidence.
- **#304 next.** No production pending state or adapter. [v4-36](../specs/v4-36-omp-defer-protocol.md) records a session-manager SDK lead at npm 18.17.0; it is not evidence about the installed 19.4.1 CLI extension. Require either a supported session-scoped job claim and release boundary or a verified exclusive write-scoped runner. Keep read-only tool restrictions and exact manual reporting. The tester's exact Pi background-tasks extension/package and version are still needed for `LONG-DONE`.
- **Verification.** Final serial gate: 260 files, 1561 passed, 2 skipped. Root and Web typechecks, offline routing 67/67, Web build and `test:release` passed, including installed Pi/OMP read-only probes. The build retains its existing large-chunk warning. No paid provider calls. Earlier full-parallel failures remain unclassified; this round did not rerun the full parallel suite.
- **Local rollout.** Merged into `main` without conflicts; the merged tree matched the verified round branch and the 25 key tests passed again on `main`. Confirmed zero routing, delivering or working Orders before restarting the local Root. The last applied team restored automatically to 4/4 online with 0 open; the health check passed and the live Web asset matched the build. Doctor had no failures and two existing warnings (personal Pi's legacy entry and one stale terminal). Check `git status -sb` for synchronization; do not rely on a hard-coded HEAD.
- **Requires a person.** Obtain individual approval for any real paid #289/#300 replay and for personal Pi migration. Do not retest on the user's live terminals without approval. Seek the original Pi extension from the tester; do not infer its provenance from the isolated Pi version.
- **Ledger recommendations (read-only):**
  - #293 → recommend closing against same-worker terminal recovery and local headless visibility after tester confirmation. Do not require a headless waiting state; remote and per-Order attribution, if needed, are separate and remain unverified.
  - #304 → keep open. Restart-safe cancellation is only a prerequisite; explicit late reports work, but automatic pending/result delivery and original Pi `LONG-DONE` remain open.
  - #289 → keep open. Accept end-of-run evidence and bounded explicit review rather than implying continuous observation; requesters still have no coverage record. #300 → keep open only for independent real-model attribution; passive transport, omitted-middle exact retrieval and historical status have scripted/deterministic evidence.
  - #307/#316 → leave closed. Roster regression confirms effective access drift names the change and previews a restart, harmless changes remain quiet. Installed OMP headless `form` and same-worker next reply passed again.

### 2026-12-04 — Dogfooding round 62: visible headless dialog cancellation, exact failure evidence

- **Resume here.** Check `git status -sb`, `cafe daemon status` and `cafe team status teamlab`. The external ledger now has five open issues (#289/#293/#300/#304/#307), 0 structural errors and 61 W278 archive-pointer warnings on the provided copy. #316 and the prior tester close recommendations are already reflected. Treat the ledger as read-only.
- **#293.** [Spec](../specs/v4-37-headless-dialog-observation.md) and [plan](../specs/v4-37-headless-dialog-plan.md): `cafe barista list` shows when a running supervised worker last answered a blocking RPC dialog as cancelled, plus the count for its current launch. A passive notice reaches observers of that launch's team channel on the local Root (or the worker's disconnected child publisher). No prompt text, exact Order attribution, cross-Host guarantee, durable history, Web change or waiting state. Independent review rejected a stdout-based Order binding because OMP's dialog frame contains no Order ID and background callbacks can issue it during unrelated work. The final review isolated launch channels, kept unchanged waits out of notice-only digests, preserved unsent notices without a reachable observer, and prioritized older overflow.
- **#293 proof.** In isolated installed OMP 19.4.1, `form` resolved as cancelled, the original Order completed, and the same runtime and agent answered the next Order. The local CLI and observer client saw count 1 with the same timestamp; ordinary work did not increase it. The deterministic test starts an actual child fixture, verifies the supervisor's RPC answer, no repeated publication, the old launch channel after a partial team start, and replay/replacement behavior at the same Thread cursor. Local replay in `output/cafe-r62-dialog-mns9vkex/`. Round 60 terminal acceptance and #316 recovery still apply.
- **#289/#300.** [Exact failure wake replay](../specs/v4-35-observer-evidence.md): a failed Order had already been superseded by a successful follow-up. The failure wake's own exact IDs were sufficient for one `cafe_result` call to return the old failure and recorded decline, without the newer answer or unrelated saved digest. OMP made two runs / three provider requests (one tool continuation). Do not add ordinary digests to the steer path. This is scripted verification, not independent model attribution or requester-visible parent review coverage. Local replay in `output/cafe-observer-failure-exact.cPjS0g/`.
- **#304.** [Selective OMP host spike](../specs/v4-36-omp-defer-protocol.md): an early per-job acknowledgement preserved the unowned job in a mixed notification and excluded the owned job from C's context and from idle provider wake, while typed output remained available. The mechanism is private and uses a legacy first-root singleton, and its owned-only case removes `willContinue`; the prior release handshake therefore does not compose with it. No production plan or adapter. Need a supported session-scoped claim/completion and an explicit release boundary, or a verified exclusive runner. Keep exact manual reporting, read-only tool restrictions, and owner durability/authority gates. Local controls in `output/cafe-304-host-probe-S8Vruq/`.
- **Verification.** Final serial suite: 260 files, 1554 passed, 2 skipped. Root and Web typechecks, offline routing 67/67, Web build and `test:release` passed, including installed Pi/OMP read-only runtime probes. Web build retains its existing large-chunk warning. No paid provider calls or personal Pi changes.
- **Local rollout.** Merged into `main` without conflicts; its tree matched the verified branch. Confirmed no routing, delivering or working Orders before restarting the local Root. The last applied team restored to 4/4 online and 0 open without `team sync`; health is good and the live Web entry matches the build. Doctor has no failures, with the existing old personal Pi entry and one stale terminal as warnings. Use `git status -sb` to verify synchronization instead of relying on a recorded HEAD.
- **Requires a person.** Obtain each paid replay's separate approval; the next #289/#300 run should require the live observer to choose the exact read and qualify its conclusion, then verify the cited facts in the parent reply. Do not migrate the personal Pi profile without separate permission. The tester's original Pi background extension/version is still needed for #304 `LONG-DONE`. Full parallel suite failures from earlier rounds remain unclassified.
- **Ledger recommendations (read-only):**
  - #293 → retest OMP/Pi terminal recovery and same-worker next reply; on a supervised Root worker verify one visible cancellation in `cafe barista list` and the team's passive digest. Do not require a fake `needs_input` state; keep work-level history and remote observer coverage separate.
  - #289/#300 → transport/retrieval acceptance now includes a failure wake after a newer follow-up. Keep real model attribution and parent coverage open; do not infer continuous watching from an initial acknowledgement.
  - #304 → keep open. Manual exact-ID reporting works; do not infer deferred results from prose or ship the private host path.
  - #307 → recommend closing the original empty-diff issue. Original four criteria passed tester retest; current regression also confirms a marker-only effective read-only → write change names `access` and previews a restart, while harmless computed fields stay quiet.

### 2026-12-04 — Dogfooding round 61: roster permission drift, passive OMP digests

- **Resume here.** Compare `main` with `origin/main` and inspect `cafe daemon status`. The external ledger is read-only: 22 open issues, 0 structural errors, 49 missing-archive pointer warnings. No personal Pi migration and no paid model calls.
- **#307.** A new `.git` marker in a nested member directory changed its effective default access from read-only to write while `.cafe` stayed byte-identical. Status said `matches`, yet sync would restart that member. Drift now names that access change; unchanged rosters keep their fast path and marker-only changes with no effective impact remain silent. `tests/v4-31-running-roster.test.ts` checks both the warning and the actual sync restart. The original empty-parentheses case remains covered.
- **#289/#300.** Installed OMP 19.4.1 originally steered an ordinary digest into an active snapshot despite `triggerTurn: false`. The OMP-only `nextTurn` delivery fixes this without changing Pi or explicit failure/waiting wakes. A real OMP observer, driven by a loopback scripted provider, received ordinary work while the opening request was held open, made no digest-driven continuation, then read the original Order exactly once after a contradictory follow-up. It recovered the omitted middle and tail anomaly; a scripted orchestrator quoted the answer verbatim in the parent. This verifies timing, tool access and evidence selection, not a real model's independent attribution. Automatic parent review coverage remains a separate design. See [joint evidence](../specs/v4-35-observer-evidence.md). Replay in ignored `output/cafe-observer-r61/`.
- **#289 actionable-wake boundary.** A second installed-OMP replay delivered ordinary evidence and a real failed Order while the snapshot was open. It made exactly two calls (the snapshot and the failure wake), but the failure wake did not include the unrelated ordinary digest's exact reply marker. The explicit next Order path above does see it. Keep the actionable-wake evidence guarantee open; verify whether the alert needs the queued evidence or should explicitly rely on its exact-read path. Do not put an ordinary digest back on the steer path. Replay: `output/cafe-observer-r61/failure-wake.mjs`.
- **#304.** See [OMP defer proposal](../specs/v4-36-omp-defer-protocol.md). Real OMP released a paused Order after an interim ACK and started B while A ran; a throwaway adapter returned A/B output to their exact Orders, including batches. Separate cards captured a failed job and a 32,010-character successful card. A mixed owned/unowned batch proved the remaining blocker: retaining the notification exposes both outputs to C; removing it drops both, and per-job details contain no typed text. The spike's ACK is not durable deferral. Independent review confirmed the hold and documented authority, journal/projection crash windows, exact retry and mixed-version requirements in v4-36. Do not ship an adapter or blanket filter from this evidence. Verify a selective host boundary and finish the owner design before writing the production plan. The Pi original extension/version is still unavailable. Local replay in `output/cafe-304-r61/`.
- **#293/#316.** Round 60 real terminal acceptance remains recorded below. This round's installed OMP RPC probes cover immediate supervisor cancellation and a withheld `form` response during a real `cafe cancel`; the same registered worker replied to the next Order in both. This closes the headless form recovery evidence, not a new headless `needs_input` state. Replay in `output/cafe-form-r61/`. Use `--mode rpc` without `--no-ui` for the extension's `ctx.ui.formDialog` surface.
- **Verification.** Final combined-code serial run: 259 files, 1553 passed, 2 skipped. Root/Web typechecks, offline routing 67/67, Web build and the installed Pi/OMP release smoke passed. Web retains the existing large-chunk warning. No cause was established for the previous full parallel failures. The local merge tree was identical to the verified branch before this documentation-only update.
- **Local rollout.** After confirming no routing, delivering or working Orders, restarted the local Root on `main`. The last applied team restored automatically to 4/4 online and 0 open without another `team sync`; health and the built/live Web entry matched. Doctor had no failures: one old personal Pi entry and one stale terminal remain. Check push state with `git status -sb` rather than treating a recorded revision as current.
- **Ledger recommendations (plain text, read-only):**
  - #307 → keep open for the new effective-access case: marker-only unchanged access should not warn; marker-driven read-only → write should name the access change and sync preview the restart. The old empty-brackets criterion is already satisfied.
  - #289/#300 → joint scripted OMP run verified passive digest timing, exact old-Order retrieval and verbatim parent quotation. Keep model-backed attribution acceptance separate; automatic parent review coverage remains unimplemented.
  - #293/#316 → retain #293 for a headless waiting state distinguishable from ordinary execution; form cancel/recovery itself can be confirmed against the new isolated runtime evidence. Real terminal Pi and OMP recovery from round 60 remains available.
  - #304 → partial: manual exact-ID reporting is available; runtime feasibility for OMP is demonstrated, but automatic durable delivery and the Pi LONG-DONE result remain open.
  - #298, #301, #302, #303, #305, #306, #308–#315, #317, #318 → current source and targeted regressions support the earlier close recommendations. #298 needs its storage criterion rewritten to the applied team-sync state; #313's personal Pi migration still needs approval.

### 2026-12-04 — Dogfooding round 60: terminal recovery, exact observer evidence, OMP task capture

- **Resume here.** Check `git status -sb`, `git log --oneline origin/main..main`, and `cafe daemon status` for checkout and rollout. The external dogfooding ledger is read-only. The `issuemd check` on the provided copy had 0 errors and 48 warnings about archive pointers whose archive file was unavailable.
- **#293.** See [v4-34](../specs/v4-34-cancel-recovery-and-evidence.md) and the [implementation plan](../specs/v4-34-r60-plan.md). A cancellation records the closed Order immediately. For a matching local OMP built-in `ask`, the receipt can confirm the same connection subsequently reported idle with no dialog. Busy, offline, replaced and distant sessions do not confirm recovery. A Pi custom prompt without an abort facility remains at its terminal. While it stays open after its exact Order is cancelled, the member declines unrelated queued and newly delivered Orders as unavailable before work starts. A prompt from a still-active or unrelated Order retains its existing queue policy. Independent review caught the false-positive use of cleared active Order pointers in the first design and the need for HTTP to await the receipt.
- **#300 and #289.** See [v4-35](../specs/v4-35-observer-evidence.md). A digest cites the exact Order and final reply event when known, retains its small preview, and gives the corresponding exact read command. A regression places the only contradiction in the omitted middle and then adds a conflicting follow-up in the same Thread. Use the original result and matching event ID. Model-backed attribution and end-to-end review coverage for #289 still need evidence. Future #289 work needs a parent-owned review record, a stable observer identity, exact child Order coverage, and a bounded asynchronous delivery policy. Ordinary digest alerts and the explicit end-of-run observer question remain in place.
- **#304.** [Verified OMP 19.4.1 trace](../specs/v4-33-omp-runtime-evidence.md). Native async Bash returns a job ID; completion arrives per job in `async-result.details.jobs[]`, sometimes as a batch. The `context` hook can filter foreign completions before the provider sees them. A/B started as RPC prompts and C was a real Cafe Order. A separate real-order probe showed OMP pauses A with `willContinue: true` and holds B. Prove the explicit defer/release handshake and a per-job output source before enabling automatic completion. The tester's exact Pi background-tasks extension/version was unavailable; the `LONG-DONE` acceptance is still open. Keep exact late reporting for manual recovery and obtain individual approval for paid model calls.
- **Isolated end-to-end evidence.** Both real PTYs used a loopback scripted provider and scratch profiles. OMP 19.4.1 confirmed recovery, and the same agent ID and PID replied to the next Order without a keypress. Pi 1.7.0 immediately declined new work with `unavailable: true, started: false` while the cancelled custom dialog was open. After one Escape the same agent replied to a fresh Order. Local replay and logs are under `output/cafe-293-runtime/`. The built Web app showed the OMP recovery at 1440×900 in English and the Pi manual step at 390×844 in Chinese. The OMP #304 replay and its four traces are under `output/cafe-304-runtime/`; these paths are ignored and are only available on this checkout.
- **Review adjustments.** Retain unacknowledged dialog declines across reconnect, and stop an older Web cancellation response from replacing the current one. Mark final operator overrides as such in observer evidence. Old digests without an Order ID explicitly say their fallback read is for the current turn. No middle sampling, production trace hook, or recent-Order guess was added; all three would leave the underlying provenance unresolved.
- **Verification.** The first serial suite flagged two observer playbook expectations (now updated for exact reads while retaining the broad `--full` browse command). Final `npm test -- --maxWorkers=1 --reporter=dot` passed 259 files, 1551 tests, 2 skipped. Root/Web typechecks, offline routing 67/67, Web build, browser QA and `test:release` passed, including real installed Pi/OMP startup probes. Web retains the large-chunk warning. The three previous parallel failures (`agent-state-restart`, `direct-links`, `team-sessions`) passed as a targeted two-worker set on unchanged round 59 (41/41); the cause under the full parallel load remains unclassified.
- **Local rollout.** Merged into local `main` without conflicts; its product source and tests are identical to the verified tree. Checked no local Orders were routing, delivering or working before restarting the Root. The saved team recovered to 4/4 online and 0 open without reapplying its roster. The rebuilt Web entry matches the live asset and includes the new cancellation receipt; `/api/health` is healthy. Doctor reported no failures, with warnings for the personal Pi legacy entry and one terminal that predates the extension. Check `main` against `origin/main` for push state.
- **Ledger retest recommendations (copyable, read-only ledger):**
  - #293 → acceptance met for hands-off OMP and manual Pi recovery in isolated installed runtimes. Tester can close after confirming that OMP answers a new Order without input, and that Pi declines while its manual prompt is open and answers a fresh Order after dismissal.
  - #298 → close after tester confirms restart and sync restore the last applied roster, preserve deliberate stops and leave standalone Baristas intact. Use `team-sync.json` for internal desired/stopped evidence in place of the old `baristas.json` assertion.
  - #300 → exact omitted-middle evidence path covered. Keep open until a live observer reads the original, cites the reply and reaches a supportable conclusion in the combined #289 run. Accept explicit omission plus exact full retrieval as the preview criterion.
  - #289 → keep open until a controlled run verifies that a snapshot cannot be reported as continued watching and cites observed anomalies, including a failure near a long reply's tail. Review coverage remains a separate follow-on.
  - #304 → partial. Explicit exact-ID reports remain available, OMP event provenance is verified for native async Bash, and durable pending-result state/automatic delivery plus the Pi result are still open.
  - #313/#314 → suggest closing after tester confirmation. Real isolated Pi loaded the migrated `cafe.ts` entry, displayed `cafe.ts` in the startup extensions list, and stopped loading it after uninstall removed both source arrays. Real isolated OMP loaded both packages by default; disabling `extension-module:src` left Cafe loaded, while disabling `extension-module:cafe` left the unrelated plugin loaded. Personal Pi migration still requires approval.
  - #318 → suggest closing. Current CLI/roster regression batch passed 26 tests, including read-only preview of start/restart/stop and a round 57 rejection that sends no real sync.

### 2026-12-03 — Dogfooding round 59: safe preview diagnostics, terminal cancellation, exact late reports

- **Resume here.** Use `git status -sb` and `git log --oneline origin/main..main` for checkout and rollout state. The external dogfooding ledger is read-only. Previously fixed issues are with the tester; this round targets the remaining #318/#293/#304 gaps.
- **#318.** Round 57 rejects the unknown `dryRun` key before any sync, so the suspected destructive downgrade is not reproducible on that baseline. The new CLI gives an upgrade/restart message for that precise rejection. The mixed-version fixture records every non-GET request and verifies that the only one is the preview; no live fallback. Round 58 daemons still accept the same request.
- **#293.** [Pi/OMP acceptance](../specs/v4-25-waiting-for-input.md#6-current-acceptance-for-pi-and-omp-293) separates the host abort from manual dialog dismissal. CLI/MCP/Web retain an accurate waiting observation without telling a person to close an OMP built-in `ask` tied to the exact cancelled Order. Pi prompts and other/unbound OMP asks retain the manual hint where already displayed. This is not acknowledgement that a host has closed its dialog.
- **#304.** With no active Order, an exact report pair wins over a legacy delegation hint. An incomplete/empty report selector cannot become an interim reply on a newer Order. Deterministic tests cover a misdirected child report, legacy delegated reporting, two reports arriving out of order while C is active, and a repeated identical report. [Revised spec](../specs/v4-33-deferred-results.md) separates this increment from the pending-result protocol. Independent review rejected the original broader specification: host adapters, owner-side atomic completion/recovery and cancellation semantics are not yet established. Keep the wider issue open; do not infer completion identity from the newest Order.
- **Baseline and verification.** The three files that failed in round 58's full run (`agent-state-restart`, `e2e`, `team-sessions`) passed together on isolated round 57 source (48/48, two workers). The first round 59 full run had one failure in the `codex-tui` fake Pi fixture: the probe read a half-written JSON document. The fixture now publishes atomically like the real extension; its targeted test and the final parallel run covered it. The final two-worker run had 1542 passed / 2 skipped / 3 failed: `agent-state-restart` (busy but missing `activeOrderId`), `direct-links` (older Thread follow-up backfill timed out), and `team-sessions` (child projection timed out, disconnect false). These exact three files passed serially on the final code and isolated round 57 (41/41 each). This does not establish the cause of the parallel failures. Root/Web typechecks and the isolated release smoke passed, including the installed Pi/OMP no-model probes. The release build reports its existing large-chunk warning. In a scratch daemon using the built Web app, browser screenshots at 1440×900 and 390×844 confirmed OMP's neutral waiting line and Pi's manual instruction, respectively. Bilingual copy is covered by unit tests. The final serial full gate is recorded below.
- **Final gate.** `npm test -- --maxWorkers=1 --reporter=dot` passed 259/259 files and 1545 tests (2 skipped). Ran it without other validation load or relaxed timing. `npm run routing:eval` passed 67/67. The two-worker failures above remain unclassified; do not describe the parallel suite as green.
- **Local rollout.** Merged locally into `main` without conflicts; the merged tree matched the verified branch. Built Web locally and stopped the idle Root. The first start with `CAFE_DAEMON` set failed; `node packages/cli/bin/cafe.js daemon start` without the endpoint override restored it. `/api/health` is healthy, the live snapshot serves the new Web asset, and `team status teamlab` reports 4/4 online, 0 open. Doctor has no failures; the two warnings are the personal Pi entry and an older terminal. Compare `main` with `origin/main` to confirm the push state rather than relying on a recorded HEAD.
- **Tester evidence.** The tester's r59 entry on the round 58 build records all original #318 criteria passing. It verifies the existing #304 late-report and playbook criteria but not a pending-result state, and leaves #293 Pi/OMP TUI waiting indicators for a post-restart check. Those notes are not a retest of this round's new changes.
- **Ledger retest recommendations (copyable):**
  - #318 → retest the same changed roster against both a daemon with preview and round 57: list would-start/restart/stop without writes on the former; a clear upgrade/restart error, no restart or sync, on the latter. One CLI test checks the exact old reply and all requests.
  - #293 → partial pending real runtime acceptance: run the OMP built-in `ask` case hands-off (clears and replies to a new Order within 60 s), and Pi third-party manually (explain who must close it; verify a new reply after dismissal). Targeted API/CLI tests and the OMP event fixture passed.
  - #304 → partial: exact late-report routing test passed, but the original Pi `LONG-DONE` case, durable pending state and runtime correlation are not implemented. Read the revised spec before planning them.
  - #289/#300 → no changes; wait for the tester's combined end-to-end observation and omitted-middle evidence run.
- **Separate approvals.** Do not migrate the personal Pi extension entry or run a paid/live model probe without individual approval. The free release runtime probe does not submit a model request.

### 2026-12-03 — Dogfooding round 58: team lifecycle, Order correctness, Web and extension setup

- **Resume here.** The round was integrated into local `main` without conflicts. Use `git status -sb`
  and `git log --oneline origin/main..main` to see whether any local commits still need pushing.
  [v4-32 lifecycle spec](../specs/v4-32-team-lifecycle.md) rev.3 incorporates independent spec and code
  review. [Implementation plan](../specs/v4-32-plan.md) has the main stages. The external ledger is read-only.
- **Owner decisions implemented.** Sync starts eligible new and reintroduced headless members; preserve
  voluntary stops and migrate existing stopped members conservatively. A terminal immediately takes over
  its managed background member and hands it back after disconnect; a TUI-only roster member never gets
  a background substitute. Remove stops background members and requires people to close open terminals.
  omp's built-in `ask` is the only tool-name exception. Late reports use exact IDs and a playbook rule.
- **Verification.** Typecheck (root and Web), Web build, rules routing 67/67, isolated release gate with
  real Pi and OMP probes that submit no model requests. Initial full suite had one old-daemon CLI stop
  compatibility regression (fixed and rerun) and three timeouts (all passed separately). A later
  full run overlapped edits and other activity and had eight failures. All seven affected files passed
  together on fixed `main` (81/81), including both known `team-sessions` load-sensitive cases. No
  thresholds were edited. The v4-32 tests also verify removal before a worker registers, handover with
  an acknowledged Order, migration, restart and dry run without process changes. The final full suite
  on fixed `main` (`npm test -- --maxWorkers=2`) returned **1533 passed, 2 skipped, 3 failed**:
  `agent-state-restart` (busy Agent lacked `activeOrderId`), `e2e` (slow acked Order lost its reply),
  and `team-sessions` (child work projected after disconnect; the known load-sensitive case).
  Serial retest of those three files passed **48/48**. The first two failures have not been checked
  against the pre-round baseline; do not assume they are pre-existing. The separate `test:release` on `main`
  passed. **Push held** because full-suite verification is not green; no external ledger edits.
- **Live check.** Rebuilt Web and restarted the Root from the source entry on `main`; `team start`,
  `team status`, and `doctor` checked. Teamlab 4/4 online and the file matches. Doctor showed no
  failures; the personal Pi settings still point to the old extension entry, and an older terminal
  may need reopening. An isolated migration fixture and the real settings dry run passed. Applying
  that change requires approval to overwrite personal settings. An initial orch launch under load failed the Pi version probe, then a named start
  recovered it. After the final restart it registered normally. The current HTML serves the new Web build.
- **Pending hands-on checks.** Paid or model-backed live checks still need individual authorization.
  Probe #289 watch semantics and #300 middle-of-reply attribution together when practical, and check
  #293/#303/#304 on real runtime turns. Confirm #313 host panel names and the OMP disable key in an
  isolated profile. Test takeover and reconnect with real terminals and remote-origin work; the
  deterministic test covers a local acknowledged Order and the automatic handback.
- **Ledger retest recommendations (copyable, read-only ledger):**
  - #289 → keep open for a live watch run. Check that a snapshot does not claim continued observation and the final report cites the observed failure.
  - #293 → retest Pi and OMP separately. Pi custom events can now name a single active tool; omp built-in ask displays waiting and clears it on exit. Recheck cancel and next Order in each host.
  - #298 → suggest closing after confirming restart from the applied roster; replace the old `baristas.json` assertion with `team-sync.json` desired state plus online members. #305 tracks old removed records separately.
  - #300 → require the middle omitted notice and a full Thread read; finish the controlled observer run with the fact in the middle of the reply.
  - #301 → user retest passed in r57; suggest closing. Compare disk changes to the running roster and confirm restart keeps the applied roster.
  - #302 → retest `doctor` from a worktree with its own copy. It should name the root and give a runnable command for it.
  - #303 → retest a headless dialog steer followed by an answer, including an explicit final reply. A real TUI takeover still freezes the old turn.
  - #304 → retest an explicit report back to its original closed Order, then a cancelled Order refusal. Replace the prose-classification criterion with the playbook rule and exact-ID late report.
  - #305 → retest a legacy purged team with its old directory still present; restart must neither launch it nor diagnose it as running. The old state is archived.
  - #306 → retest whole-team stop by name from outside the roster and an unknown member from inside it. Remove now stops managed workers and asks people to close open terminals.
  - #307 → retest a disk-derived `gitTree` change alone; actionable differences still display.
  - #308 → browser checked 23 channels on desktop/mobile. Suggest closing after tester confirms the clicked row owns the visible confirmation.
  - #309 → browser checked direct drawer open, refresh/back/forward/close and channel-prefixed URLs. Suggest closing after tester retest.
  - #310 → browser checked 13 Settings entries and ordering, desktop/wide/mobile widths, and copyable commands. Retest Settings writes with an approved fixture as needed.
  - #311 → retest both re-addition paths: automatically start a member removed by sync, preserve the stop of a member previously stopped by the person.
  - #312 → browser verified Test connection only appears for other machines. Suggest closing after tester retest.
  - #313 → confirm the visible Pi and OMP extension name and OMP disable-key isolation. Old Pi source paths have an explicit install migration; verify the real panel after approval.
  - #314 → retest extension-only, package-only and mixed Pi settings in a disposable home; uninstall should remove only Cafe's entries. Isolation checks passed.
  - #315 → retest remove during worker startup and with an open TUI; pending process groups keep the removal fence. Isolation checks passed.
  - #316 → retest omp `form` cancellation in a live isolated runtime extension session. Deterministic RPC cancellation check passed.
  - #317 → retest a 201st old, open Thread. The store's existence check protects it; tests passed.
  - #318 → retest valid and invalid previews, then compare stop/restart/start with execution. Preview leaves workers and saved state alone; tests passed.

### 2026-12-03 — Dogfooding round 57: the running team changes only on `cafe team sync` (v4-31: #298/#301/#302), #300, live v4-29 TUI + #289 checks

- **Resume / state at hand-off.** Work on `fix/dogfooding-r57`, merged into `main` locally with `--no-ff`
  and pushed to origin main (owner pre-authorized this round's push). Check with `git status --short
  --branch` and `git log --oneline -15`. Live Root restarted on this code (Web rebuilt), teamlab
  restarted, doctor all ok (new `team roster` check ok).
- **Owner decisions (2026-12-03).** r56's three self-decisions approved (10-minute fixed wait limit,
  unknown `started` omitted, a cancel by someone else wakes). New rule approved: "only `cafe team sync`
  applies a `.cafe` change; a daemon restart restores what ran after the last sync and never changes the
  team" (D1–D4 below). Also approved: Web drift notice, the raw-peer guard test, teamlab live recheck.
- **Paid live checks (owner-approved).**
  - v4-29 on a pi TUI (`cafe_teamtest/v429`): B `01M8WS46BVS3VX7C5FGCC6ARYH` cancelled while its dialog
    was open → events end `cancelled/closed`, nothing after; the cancel aborted the run and **closed the
    dialog itself** (tool result "dialog closed without a pick"; no Esc needed). C `01M8WS6KSC42332BD14QA56PX6`
    replied only `PONG`; its prompt began "Before this Order: … was cancelled …". This is also #293
    criterion 4's real TUI sample (after cancel the member took the next Order at once).
  - #289 on teamlab: mon kept busy (`01M8WS8434FKDXV71J90CYAWJM`, 3× sleep 240); orch's
    `cafe_ask({ to: "mon", wait: true })` (`01M8WS8SP153PH5Y2WTTP9W6ZV`) returned at 10 min with "still
    running after 10 min; stopped waiting (the Order is not cancelled). No reply yet."; mon answered
    `MON-ANSWER` at ~12 min (`01M8WS8YJB4Y7HEA0K49GEFQ29`) and orch, woken by the late reply, added a
    result report quoting it.
- **What changed (commits on the branch, oldest first).**
  - #300: observer playbook "Before you say a member did or did not do something, read that Thread in
    full with cafe_result({ threadId }) …" (read-only and write observers).
  - An open front-door Order reads "front door: no sub-tasks so far" / Web "目前还没派活" (it said
    "finished it alone" while still working; seen in the #289 run).
  - `meta.earlierAddresses`: a removed member named only in an earlier turn keeps its name.
  - pi/omp extension: a delegated child's reply batch no longer wakes; its close wakes once (fixes the
    "child closes > 250 ms after its final → two wakes" item). Review fix: a follow-up asked on a closed
    child's Thread drops the old delegation record, so it wakes as an ordinary ask.
  - v4-31 (spec `docs/specs/v4-31-running-roster.md` rev.2 + implementation notes; independent spec review
    "approve with changes", folded in): restore from `team-sync.json`, sync starts wanted members, remove
    clears wanted, start refuses in drift, `rosterDrift()`, `/api/team-rosters`, `/api/teams[].rosterFile`,
    CLI status/context/sync/start/stop discovery and drift block, doctor `team roster`, Web Teams notice.
  - Branch review ("request changes", all fixed): an explicit `team start` records the whole file roster
    (one-at-a-time starts on a never-synced roster were refused as drift); restore no longer skips the
    other members of a roster whose stop intent was cleared; restore/sync start members one by one; a
    refused worktree copy never triggers the invalid-roster safety stop; a running root whose `.cafe` is
    missing/unreadable wins discovery; `earlierAddresses` keeps the most recent; `rosterFile` per request.
  - Test for the daemon's `started` guard on a raw-peer topic decline.
- **Not done / decided.** omp TUI dialog signal: re-checked omp 19.4.1 — it tracks dialogs internally
  (`AgentSession.waitForUser`) but exposes no extension event; kept as an accepted gap (§4 round 57).
- **Verification.** typecheck (root + web); web build; `routing:eval` 67/67; full suite **1487 passed / 2
  skipped, 0 failed** before the review fixes (load ~200); after them 1489 passed / 2 skipped / 2 failed,
  both `team-sessions` "projects child work to the customer Host" — pre-existing load flake: on
  **main** the same test failed 4 of 6 runs alone (load ~85), on the branch 2 of 5; not touched (§4: do
  not fix load flakes by thresholds). `test:release` all ok (real pi/omp probe) after the review fixes; the two last commits (Web zh field names, `team status <name>` drift) ran typecheck, web build and their targeted tests.
  New tests: `tests/v4-31-running-roster.test.ts` (13), `tests/v4-31-cli.test.ts` (5), plus cases in
  `pi-extension`, `cli`, `observer-watch`, `cli-delegation-line`, `web-removed-member-name`, `v4-30-started`.
  The #239 CLI test now expects the v4-31 behaviour (an unreadable running roster is shown with its parse
  error instead of exiting 1).
- **Live recheck on teamlab (this machine).** Edited `teamlab/.cafe` (mon `access: read-only`):
  `team status` listed "mon: access write → read-only in the file" with the running mon still "can run
  commands"; doctor warned; `cafe daemon stop/start` brought all four members back and logged "barista
  restore: … the .cafe file differs from the running team (…); restored the members from the last sync"
  (the old log line from 12-02 for the same case was "restore/reap skipped: … roster changed since the
  last sync"). From `teamlab/worktrees/dev` (a git worktree with its own stale tracked `.cafe`):
  `team status` printed the copy note and used the root; `team context mon` said "starts at the roster
  directory …/teamlab"; `team sync` refused with both `--dir` choices. Web Teams page (desktop 1280 and
  mobile 390) showed the card warning and the drawer notice. The file was restored; doctor ok.
- **Needs the owner (next session).**
  1. Review this round's self-decisions: (a) `team start` refuses (409) while the file differs instead of
     publishing it; (b) an unreadable running roster is shown (exit 0) with its parse error instead of
     the old exit 1; (c) without `--dir`, `team sync/start/stop` inside a worktree copy refuse rather
     than redirect; (d) Web zh field names (权限/运行程序/…).
  2. Optional: forward the ledger list below to the tester.
- **Known small items (not done).** A `team stop` by name of a member with no roster found from cwd still
  stops by cwd as before. The two `team-sessions` cross-Host cases flake under load (pre-existing).
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #298 → close after retest: edit .cafe → cafe daemon stop/start → headless members come back (log "barista restore: … differs …; restored the members from the last sync"); team sync also starts wanted members that have no process and prints "started (wanted, not running)"; tests/v4-31-running-roster.test.ts.
  - #301 → close after retest: team status --dir and team status <team> list "the .cafe file differs from the running team" per member and keep the running access; no "authoritative .cafe roster"; --json rosterDrift; cafe doctor "team roster" warn; team sync prints "this sync stops X: not in the .cafe file" first; Web Teams notice; tests/v4-31-cli.test.ts.
  - #302 → close after retest: from a git worktree with a stale tracked .cafe, team status/context use the roster root with a note and rosterDir is the root; team sync/start/stop refuse with both --dir choices; --dir used as given; tests/v4-31-cli.test.ts "worktree".
  - #300 → close after retest: observer playbook requires cafe_result({ threadId }) before saying what a member did (tests/observer-watch.test.ts).
  - #289 → close: live r57 run — 10-minute "stopped waiting (the Order is not cancelled)", late MON-ANSWER delivered and quoted by orch; #300 fixed.
  - #293 → close after retest: criterion 4 real pi TUI sample r57 (cancel closed the dialog, next Order PONG processed at once); omp has no dialog signal (accepted gap).

### 2026-12-03 — Dogfooding round 56: bounded blocking ask (#289), "not handled" says whether it started (v4-30), removed members keep their names

- **Resume / state at hand-off.** Work on `fix/dogfooding-r56`, merged into `main` locally with `--no-ff`
  and pushed to origin main (owner pre-authorized this round's push). Check with `git status --short
  --branch` and `git log --oneline -10`. Live Root restarted on this code (Web rebuilt) and teamlab
  restarted; see "Verification" for doctor.
- **Owner decisions (2026-12-03).** All four r55 self-decisions approved as recommended: narration rule kept;
  #289 gets a bounded wait (as a default, no new parameter); "not handled" is split into not started /
  stopped partway; neutral headless abort wording kept. The removed-member id fragment is fixed. Scope this
  round: A (#289), B (v4-30), C (names), D (§4 wording). The owner removed the `tui` worktree and probe.
- **What changed.**
  - A `08e81f6` + review fixes: `cafe_ask({ wait: true })` blocks at most 10 minutes, then returns what
    arrived, never cancels, and hands the Order back (spec `v4-26` rev.4; §4 round 56).
  - D `479438c`: §4 "headless abort" now quotes the neutral wording that is in the code.
  - C `a35e0e4`: `targetStates[].address` + `recordedAddresses()`; `cafe thread` and the Web name a
    removed member instead of `01M8…`/`70JAYV`.
  - B `42ed353`: spec `docs/specs/v4-30-not-handled-started.md` rev.2 (independent review "approve with
    changes", folded in) and implementation; Web "没开始 / 做到一半停了 / 没能处理", CLI/MCP/model text
    via `declineStartedNote`.
  - `225e55a` branch review fixes (no high; mediums: the session host could say "not started" for a turn
    that ran when the mod's `/started` POST was lost — the Claude Code mod now sends `started` in `/done`;
    a closed wait's limit timer could fire later and replace a follow-up's entry).
- **Verification.** typecheck (root + web); web build; `routing:eval` 67/67; full suite before the review
  fixes 1464 passed / 2 skipped / 1 failed (`agent-state-restart`, passed 3/3 alone; load average 130);
  `test:release` ok. Final code (after the review fixes): full suite **1466 passed / 2 skipped, 0 failed**
  (load average ~138); `test:release` all ok incl. the real pi/omp probe; Claude Code plugin tests 6/6.
- **Needs the owner (next session).**
  1. Paid live recheck of v4-29 on a pi TUI (prepared). Run `/Users/biran/code/skills/orca/cafe_teamtest/v429/start.sh`
     in its own terminal (a standalone Barista `v429` with `dialog-probe.ts`; not in teamlab). Then the
     agent sends B: `cafe ask --to v429 --async "Call the dialog_probe tool once and wait for the pick, then reply with it."`;
     when the dialog shows, `cafe cancel <B thread>`; the person presses Esc; then C:
     `cafe ask --to v429 "Reply with exactly PONG."` → C's reply is only PONG and its prompt in the pi
     session starts "Before this Order: … was cancelled". Afterwards close the terminal; the folder can stay.
  2. Optional paid live check of #289: a front door whose observer is busy returns from the end question
     after 10 minutes with "stopped waiting" and still gets the observer's answer later.
  3. Review this round's self-decisions: wait limit 10 minutes, fixed (env only for tests); `started` is
     omitted (shown as today's "没能处理") whenever the decliner cannot prove either way (bridge errors,
     `serve`'s catch-all, codex TUI after a lost server); "a cancel wakes the model" also when the person
     who cancelled is the same human behind the asker (review L3: the asker is the pi session, so a human's
     cancel is always someone else's).
- **Known small items (not done).** A removed member named only in an earlier turn of a multi-turn
  Thread still shows as an id fragment (meta keeps the latest turn only). The daemon's own guard that drops
  `started` from a topic decline has no raw-peer test (the client already strips it). A delegated wait
  whose child closes more than 250 ms after its final wakes twice (final, then close), like a non-wait
  delegate today. omp TUI still has no dialog signal (accepted gap); a queued Order behind an omp dialog
  is not handed back at 120 s.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #289 → close after retest: cafe_ask({ wait: true }) returns after 10 minutes with "stopped waiting (the Order is not cancelled)" and the late answer arrives as a cafe-reply (tests/pi-extension.test.ts "r56 #289", plain, delegated, cancel/fail, collect). Criterion 2 "during the run" stays the v4-26 owner decision.
  - #293 → retest: unavailable declines now say not started / stopped partway (v4-30, tests/v4-30-started.test.ts); the r55 list still applies.
  - #285, #286, #287, #288, #290, #291, #292, #294, #295, #296, #297 → as the round 52–55 lists below (no change this round).

### 2026-12-03 — Dogfooding round 55: v4-25 live check, v4-29 cancelled Order stays cancelled, ledger residuals

- **Resume / state at hand-off.** Work on `fix/dogfooding-r55`, merged into `main` locally (no conflicts)
  and pushed to origin main (owner pre-authorized this round's push). Check with `git status --short
  --branch` and `git log --oneline -12`. Live Root restarted on this code (Web rebuilt), `cafe doctor` all
  checks passed; teamlab orch/dev/rev/mon restarted on the new extension (4/4). The owner committed the
  Node 24 `package-lock.json` (`310d84c`): the old "do not commit the lockfile rewrite" rule is void.
- **Owner decisions (2026-12-03).** r54 self-decisions approved. Scope: ledger residual batch 1 + 2. Paid
  live runs (#297, #285) and the v4-25 live check (A and B) approved and done. Remove the teamlab `tui`
  member (done: roster commit `d33317f` in teamlab). "Narration rule: drop backtick condition" was
  approved, then **withdrawn by me on evidence** (see §4 round 55): re-scoring 44 real runs showed the
  kept backtick one-liners are decisions, not noise. #289 "bounded wait for the observer question" not
  done: `cafe_ask` has no timeout parameter (a schema change hits running members, #200) and an offline
  observer is refused at routing; risk judged small.
- **Tester feedback review.** Ledger high-water still 297, no new issues. An independent audit checked all
  13 open items against the code (all fixed in code; several need live runs) and listed residual gaps;
  the ones that held up are fixed below.
- **Live runs (paid, approved).**
  - #297 pass: headless pi dev, Thread `01M8VW64046E67QX1SVQAZFD5V` shows PROBE-EVIDENCE-START…END, a
    blank line, PROBE-DONE.
  - #285 pass: dirty tree with an uncommitted `pluralize`; dev committed only the test (`3dfb6ed`) and the
    Thread `01M8VW6JYN5DG52RH4DG2HVPR6` carries "passes on the working tree … on a clean checkout the two
    new tests fail"; it removed its temporary worktree. Probe reverted in teamlab (`git revert`), dev tree clean.
  - v4-25 live (pi TUI `tui`, probe extension `/Users/biran/code/skills/orca/cafe_teamtest/dialog-probe.ts`
    loaded with `pi -e`): A) `/dialog-probe` while idle → team status/API/Web show waiting; an Order queued
    behind it was declined at 120 s with "waiting for an answer in its terminal"; mon woke and told orch;
    answer → cleared. B) Order `01M8VVZYVE9ZBG2QPK66T15QZD` opened the dialog → task page waiting line;
    `cafe cancel` → CLI, Web and the terminal said "answer it or press Esc"; Esc → next Order processed.
  - **Found live:** the next Order (`01M8VW42B35QPHNDVFDN6J82M3`, "reply PONG-B") got the cancelled B's
    answer, twice (reply + report): the model was never told B was cancelled, and `cafe_reply({ threadId:
    B, finalResult: true })` ignored threadId and finalized the active Order → **v4-29**. Also Web: a task
    queued behind a dialog read "working … will not time out"; an unavailable decline read "不归我管";
    cancelled read "已停止等待".
- **What changed.** `2c2c397` #285 playbook (writers may make a temporary clean checkout and remove it;
  reviewer avoids a dirty directory; front door keeps the "not verified on a clean tree" caveat), #292
  list views drop an earlier turn's report, #291 `cafe thread --order` prints that Order's body, #296
  team status shows every member's description. `91a4dd0` #294 (question on stderr under --json/--quiet,
  closing summary repeats open questions, --timeout help). `0924287` #293 abort reason. `4152efb` Web
  waiting/unavailable/cancelled wording (`meta.declines[].unavailable`). `52348ac` spec
  `docs/specs/v4-29-cancelled-order-stays-cancelled.md` rev.2 (independent review "approve with changes",
  folded in). `1a4ea34` v4-29. `96f4fa3` team start "First-time setup" only when missing. `43a6a4f`
  branch review fixes (no high; mediums: waiting check skipped answered targets, cancel racing a final,
  team start runtime check once per kind; lows and test gaps fixed).
- **Verification.** typecheck; web build; `routing:eval` 67/67; full suite **1450 passed / 2 skipped**
  with 2 failures that pass on rerun alone (`tls-bootstrap`, `bridge`; earlier runs: `team-sessions`
  "projects child work") — machine load average was 38–137 (XProtect etc.), the known load-sensitive
  cross-Host tests; bisected: they fail with and without this round's daemon change. `test:release` all
  ok incl. the real pi/omp probe. Live Root: doctor ok; Web screenshots `output/playwright/r55-*.png`.
- **Needs the owner (next session).**
  1. Close the `tui` pi terminal (removed from the roster), then `git -C <teamlab> worktree remove
     worktrees/tui` and delete `cafe_teamtest/dialog-probe.ts` (kept for a v4-29 live recheck if wanted).
  2. Optional paid live recheck of v4-29 on a pi TUI: Order B opens `dialog_probe`, `cafe cancel B`, Esc,
     Order C "reply PONG" → C's prompt starts "Before this Order: … was cancelled", reply is PONG only.
  3. Review this round's self-decisions: narration rule kept (evidence above); #289 observer wait not
     bounded; unavailable decline label "没能处理 / Not handled" (covers not-started and stopped runs; no
     `started` flag yet); headless abort reason neutral ("stopped before an answer … see the member's log").
- **Known small items (not done).** A member removed from the roster shows as a raw id fragment on old
  task pages (`70JAYV`, Web `whoName` fallback). Daemon-side refusal of reports to cancelled Orders
  (claude/codex members) not done; v4-29 guards pi/omp in the extension only.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #297 → close: live r55 re-run of the r78 probe on headless pi passed (Thread 01M8VW64046E67QX1SVQAZFD5V shows PROBE-EVIDENCE-START…END then PROBE-DONE).
  - #285 → close after retest: live r55 dirty-tree run; the Thread carries "working tree passes / clean checkout of 3dfb6ed fails 2"; playbook now allows the temporary clean checkout explicitly, asks to remove it, and tells a reviewer to use a clean checkout when its directory is dirty; the front door keeps the caveat (tests/playbook-access.test.ts r55).
  - #293 → retest: live r55 on a pi TUI passed criteria 1–4 as designed (waiting shown in team status/API/Web; queued Order declined at 120 s; cancel says answer or press Esc; after Esc the next Order is processed). New: the cancelled run's answer no longer lands on the next Order (v4-29, tests/pi-extension.test.ts "v4-29"); a headless abort no longer blames "the operator". omp TUI still has no dialog signal (accepted gap).
  - #294 → retest: with --json or --quiet the question now goes to stderr while the Order runs (stdout stays one JSON document); the closing summary repeats a still-open question (tests/cli-follow.test.ts r55).
  - #292 → close after retest: /api/threads and channel --full drop a finalReport whose orderId is not the Thread's current Order (tests/final-report-meta.test.ts r55).
  - #291 → close after retest: cafe thread <id> --order <orderId> prints that Order's whole body above its replies; --json has order.body (tests/cli.test.ts).
  - #296 → close after retest: team status shows every member's description (300 chars, then a pointer to cafe team context <member> --dir …).
  - #286, #287, #288, #289, #290, #295 → as the round 52–54 lists below.

### 2026-12-03 — Dogfooding round 54: ledger #295–#297 and #292 backfill (v4-28 run reply, description in playbook)

- **Resume / state at hand-off.** Work on `fix/dogfooding-r54`, merged into `main` locally (no conflicts)
  and pushed to origin main (owner pre-authorized this round's push). Check with `git status --short
  --branch` and `git log --oneline -12`. Live Root restarted on this code (Web rebuilt), `cafe doctor`
  all checks passed, `/api/health.finalReportBackfilled` was 7 on the first start of the fixed build (8/8
  reported Threads now carry `finalReport`). teamlab (`/Users/biran/code/skills/orca/cafe_teamtest/teamlab`):
  orch/dev/rev/mon restarted on the new extension; `tui` offline (owner's terminal). Do not commit the
  Node 24 `package-lock.json` rewrite (unchanged rule).
- **Owner decisions (2026-12-03).** All recommendations accepted ("都按你的建议"): #297 option (a) — keep
  the last text whole plus earlier text, minus short tool lead-ins; #296 — give the member its own
  description verbatim with the roster directory, no path parsing; scope #297, #292 backfill, #296,
  #295, health timeout. Prior five r53 self-decisions: approved.
- **Tester feedback review.** Ledger high-water 297. New: #295 (release gate omp cold start), #296
  (observer cannot see its description), #297 (last assistant message wins). r78 notes: #285 blocked by
  #297 (the honest receipt never reached the Thread); #292 old Threads lack `finalReport`; #293 r78
  transport probe passes, real TUI still pending. The tester's "isolated `cafe team status` timed out
  while curl worked" is most likely their probe hosting the daemon in the same Node process and calling
  the CLI synchronously; the local health budget was raised to 2 s anyway.
- **What changed.** `b31e986` #295 test deadline 30 s. `4d0f21b` + `b2bb8ec` #292 backfill (the second
  commit fixes paging found on the live Root). `6819354` #296. `a6efa3e` CLI 2 s health. `98c7895` spec
  `docs/specs/v4-28-run-reply-keeps-earlier-text.md` (rev.3; independent review "approve with changes":
  rev.1's narration rule dropped the ledger's own 88-char probe evidence, foreign wakes, asker's
  4 000-char view, interim repeats — folded in). `6efbb77` v4-28. `aa822d7` branch code-review fixes
  (high: a digest without a wake marked the rest of the run foreign → only `details.wake` messages
  count; medium: backfill `afterCancel` per reported Order; playbook line pi/omp only; lows fixed).
- **Verification.** typecheck; web check + build; `routing:eval` 67/67; full suite **1434 passed / 2
  skipped** (also re-run after the paging fix); `test:release` all ok incl. the real
  pi/omp read-only probe (omp 6.8 s). Live Root: backfill 7, doctor ok. No paid runs this round.
- **Needs the owner (next session).**
  1. Paid live check (needs approval): re-run the tester's #297 probe on a real headless pi member
     (evidence + tool call, then `PROBE-DONE`) and the #285 dirty-tree receipt — the Thread must show
     the evidence.
  2. v4-25 live (from r53, still open): a real dialog in the teamlab `tui` terminal while it holds an
     Order; check `cafe team status`, Web member/Feed/conversation; cancel → "answer it or press Esc".
  3. Decide whether to keep the teamlab `tui` member.
  4. Review this round's self-decisions: narration = one line < 160 chars beside a tool call; earlier
     part ≤ min(3000, 3600 − final); only `triggerTurn` wakes mark text foreign; description shown
     unquoted; observer without a description is told to ask the orchestrator.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #297 → retest with the r78 probe: cafe thread <id> shows PROBE-EVIDENCE-START…END, a blank line, then PROBE-DONE; --json order.replied.text has both, final true. A one-line lead-in beside a tool call ("I'll check git status") is left out by design; a digest arriving mid-run does not drop anything; text written after another Order's wake stays out (tests/run-reply.test.ts, tests/pi-extension.test.ts v4-28 cases). Spec docs/specs/v4-28-run-reply-keeps-earlier-text.md.
  - #285 → retest after #297: dev2's "not verified on a clean tree" receipt must appear in the Thread text, not only in the worker log.
  - #292 → close after retest: on daemon start, Threads with reportedOrderId and no finalReport are filled from the journal (r74 parent 01M8TY5QPE7AJ8321459P93WPF should now show meta.finalReport); /api/health finalReportBackfilled counts them; afterCancel follows the reported Order's own close (tests/final-report-backfill.test.ts). Live Root here: 7 filled, 8/8.
  - #296 → retest: cafe team context mon --dir <roster> prints "A relative path in your roster description starts at the roster directory <abs>." and "Your roster description: …"; the registration playbook has the same; cafe team status shows "description: …" under an observer; without a description a write observer is told to ask the orchestrator (tests/playbook-access.test.ts, tests/cli.test.ts #296). Criterion 3 is met as "team status shows the description", not a separate ledger-path field.
  - #295 → close after retest: real pi/omp probes in tests use the probe's 30 s ceiling; test:release passed here with omp 19.4 (tool_leak still fails a leaking runtime).
  - #286, #287, #291 → close after retest (as r52). #288, #289, #290, #293, #294 → as the round 53 list below.

### 2026-12-02 — Dogfooding round 53: Web for v4-25/#292, withdrawn Orders, v4-26 rev.3 observer read, v4-27 worktree default, Node 24

- **Resume / state at hand-off.** Work on `fix/dogfooding-r53`, merged into `main` locally (no conflicts);
  pushed to origin main (owner authorized this round's push before leaving). Live Root restarted on this code (Web rebuilt), `cafe
  doctor` all checks passed. cafe reinstalled under **Node 24** (nvm default v24.22.3): `npm link`, `cafe
  daemon install` (launchd plist → node 24), `cafe mcp install` (Claude entry replaced; codex re-added),
  `cafe claude install` (marketplace argv → node 24; the `~/.claude/plugins/cache/.../cafe.json` still says
  node 22 but Claude Code reads the plugin from `~/.cafe/claude-marketplace`, "nothing to update"). The old
  node-22 global `cafe` symlink is left in place (PATH prefers node 24). Do not commit the npm-11
  `package-lock.json` rewrite (`npm install` under node 24 drops `peer` flags; reverted this round).
  teamlab: 4 headless members restarted on the new extension; a pi TUI member **`tui`** was added
  (`worktrees/tui`, detached worktree, duty helper; teamlab commit `7861df7`) for the v4-25 live check —
  the owner opens it with the command `cafe team start tui` prints.
- **Owner decisions (2026-12-02).** Web prototype approved. v4-26 §4: "按你的建议" — (a) keep the end
  question; (b) **changed**: an observer reads its own channels' Threads. Plan agreed: Web → small fixes →
  specs (v4-26 rev.3, v4-27) → paid run (approved) → merge. Push not yet authorized.
- **Tester feedback review.** The ledger (`cafe_dogfooding/issue-20261119.md`, high-water 294) has no new
  issues since r52; open #285–#294 are the r52 batch awaiting retest. Residual gaps found from the user's
  side and fixed this round: TUI cancel left the person unaware of the dialog; declined Orders still
  reached the model (r52 item 8); late-reply mark across pages (9); dialog loop cap (11); #288 default
  needed a knob (v4-27); read-only observers had to relay through the front door (v4-26 rev.3); digest
  lines had no thread id; `cafe mcp install` could not be re-run after a Node upgrade.
- **What changed (commits on the branch).** `d755e8d` Web (waiting line, cancel note, Feed waiting pill,
  result report as conclusion). `a042afd` withdrawn Orders, cancel notice, `afterCancelEventIds` meta
  cut-off, dialog steer/abort, mcp install re-run. `6d5f43d` v4-26 rev.3 (`observer/read`). `57070cc`
  v4-27. `147ff2c` code-review fixes. Specs: `docs/specs/v4-26-observer-watch-and-record.md` rev.3 and
  `docs/specs/v4-27-nested-worktree-default-write.md` rev.2, each independently reviewed (one blocker
  each, folded in). Branch code review: no high; mediums fixed (mcp remove only cafe's entry and print a
  restore command; dialog cap resets on `agent_end`), lows fixed.
- **Verification.** typecheck; web check + build; `routing:eval` 67/67; full suite **1419 passed / 2
  skipped**; `test:release` all ok incl. the real pi/omp read-only probe. Web e2e on a scratch daemon
  (`output/r53-seed.ts`, `output/r53-shots.py`): desktop 1440 and phone 390 screenshots
  `output/playwright/r53-{agents,teams,feed,waiting,cancelled}-{1440,390}.png`.
- **Live run (paid, approved 2026-12-02) — mostly pass.**
  - **v4-25 not exercised.** Asked the pi TUI member `tui` to call `ask_user_question`: it refused per
    the playbook ("never ask through an interactive dialog tool") and escalated instead; the tool is not
    installed in this pi (`~/.pi/agent/npm/node_modules/@juicesharp` absent). Thread
    `01M8VPVMF0AQQJFDT1FJR1NQPC`; answered `B` with `cafe answer`, the member replied `B`. The Web/CLI
    waiting display needs a real dialog with the owner at the terminal (next session; see below).
  - **#294 pass.** `cafe ask --to dev` with an escalation: the blocking command printed "dev needs your
    answer … cafe answer …" (Thread `01M8VQ2FPCMDTN2QHFWYXP76V3`, clarification
    `01M8VQ2M4N4VFGM769HPZ8BNSB`). dev closed its Order 1.4 s after asking (it waits for the answer as a
    new Order), so the print came on the close path, not the while-working poll (~3 s interval). Answer
    `padLeft` → dev replied with it.
  - **v4-26 end question pass.** Team task padLeft via the front door (Thread `01M8VQ3KE2AAMEBVYRX3BX7ZDS`):
    orch → dev (commit `a377a3b` on `dev`) → rev (clean detached worktree, `node --test test/*.test.js`
    28/28) → orch asked mon after both replied and quoted it ("No anomalies in either thread …"); report
    closed `done`. mon is a write observer on omp and read detail with `cafe thread` (bash); the read-only
    `observer/read` path is covered by tests only.
- **Needs the owner (next session).** (1) v4-25 live: run any pi command that opens a dialog in the `tui`
  terminal while it holds a cafe Order (or install a dialog tool), then check `cafe team status`, the Web
  member/Feed/conversation pages, cancel the Order and see the "answer it or press Esc" notice. (2) Decide
  whether to keep the teamlab `tui` member. (3) rev's follow-ups on padLeft are teamlab-only, not cafe.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #288 → retest with v4-27: dev2 at worktrees/dev2 as its own git worktree, **without** access:, now defaults to write ("default for a working member: dev2"), starts, and /api/teams shows access write; a plain nested dir stays read-only; a hand-written gitTree is ignored (tests/team-roster-worktree.test.ts, tests/supervisor-team.test.ts v4-27).
  - #289 → retest: as r52, plus digest lines carry [thread <id>] and say how to read a clipped reply in full (tests/pi-extension.test.ts "latest reply"); criterion 2 "during the run" → owner decided the end question (v4-26 §4).
  - #290 → retest: a read-only observer now reads Threads of its roster channels itself with cafe_result({ threadId }) (observer/read; tests/observer-read.test.ts), so it no longer needs the orchestrator to relay detail.
  - #292 → retest the Web: the Feed card's conclusion is the result report ("结果汇报", with "报告共 N 字" when clipped); a report-only Thread reads answered (tests/web-final-report.test.ts).
  - #293 → retest the Web: a member at a dialog shows "等人回答" with the dialog title on Agents/Teams, the task's conversation page, and the Feed card; after cancelling, the page says the member is still waiting in its terminal; the pi TUI shows "answer it or press Esc" on cancel; a declined/cancelled Order that pi had queued no longer starts work (tests/pi-extension.test.ts r53 cases).
  - #286, #287, #291, #294, #285 → as the round 52 list below.

### 2026-12-02 — Dogfooding round 52: ledger #285–#294, v4-25 waiting for input, v4-26 observer watch

- **Resume / state at hand-off.** Work on `fix/dogfooding-r52`, merged into `main` (no conflicts) and pushed
  (owner authorized this round's push in advance; this handoff commit follows on `main`). Check with
  `git status --short --branch` and `git rev-list --left-right --count main...origin/main`. The live Root
  runs this code (Web rebuilt, daemon restarted); `cafe doctor` "all checks passed". teamlab members are
  **stopped** (unchanged since r51); a member started before this merge runs the old extension — restart
  it (`cafe team status` marks stale processes).
- **Owner decisions this round (2026-12-02).** Scope 1→2→3 agreed; no reinstall needed (pi 1.7.0 / omp
  19.4.1 already current). #294: reuse polling instead of a new event, plus TTY inline answer ("按你的建议走").
  #288: git-worktree rule ("按你的建议走"). v4-25 spec direction approved, incl. the 120 s decline behind a
  dialog and accepting the omp gap. Push to origin main pre-authorized for this round.
- **What changed (code), by commit theme.**
  - #286 `delegate + wait` returns on the child's close; stopping the wait never cancels the child.
  - #287 the extension no longer imports `@earendil-works/pi-tui` (`rows.ts` renders rows itself); omp
    19.4.1 now also passes the read-only probe (the r51 "known external limit" is gone).
  - #293 (a) headless dialogs answered as cancelled (`daemon/src/rpc-ui.ts`); (d) Agent state survives a
    daemon restart (register rebuilds held Orders from tracking); playbook: escalate, never dialog tools.
  - #291 `cafe thread` prints the whole first Order (`openingBody`). #285 playbook: test the committed tree.
  - #294 see §4. #288 see §4. #292 `finalReport`. v4-25 (`docs/specs/v4-25-waiting-for-input.md` rev.2)
    and v4-26 (`docs/specs/v4-26-observer-watch-and-record.md` rev.2) — both independently reviewed,
    findings folded in before implementation.
  - Independent code review of the branch: no high; mediums fixed (inline answer could land on the wrong
    question; an answered dialog could still wake the observer), lows fixed (title control chars,
    `cafe wait` without `--order` scoping, Ctrl-C before the first poll, session_shutdown reset,
    report-after-cancel in `finalReport`, StringDecoder). Not fixed, recorded: (8) a declined-but-queued
    injected Order message still reaches the model after the dialog closes (same as the old watchdog);
    (9) `cafe thread` marks a late reply only when the cancel is on the same page; (11) no cap on a model
    re-calling a cancelled headless dialog.
- **Verification.** typecheck; web build; `routing:eval` 67/67; full suite **1407 passed / 2 skipped**
  (load ~3–8); `test:release` all ok incl. the real pi/omp read-only probe. No paid runs this round.
- **Needs the owner (next session).**
  1. **Web prototype** `docs/prototypes/web-waiting-and-report-2026-12-02.html` (v4-25 waiting line on
     member/team/Thread pages + cancel note; #292 result report as the Feed card's conclusion). Approve or
     change, then implement — the server fields (`waitingFor`, `finalReport`, `waiting`) are already live.
  2. **v4-26 §4 decisions:** (a) accept "anomalies found at the end of a run" (front door's question)
     instead of waking observers on ordinary activity (recommended: accept; keeps #152/#172); (b) keep
     "a read-only observer cannot read Thread detail itself" (recommended: keep; changing it is an
     authorization change).
  3. A paid live run to verify #294 inline answer, v4-25 on a pi TUI member, and v4-26 end question —
     only with separate approval.
- **Next session — start here.** (1) Read this entry and the round-52 rules at the end of §4. (2) Forward
  the ledger list below. (3) Get the prototype + v4-26 decisions, then implement the Web part.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #285 → retest: member playbook tells writers to test the committed tree (git worktree add --detach …) or say "not verified on a clean tree" (tests/playbook-access.test.ts).
  - #286 → close after retest: cafe_ask({delegate:true, wait:true}) returns on the child's close; aborting the wait leaves the child running and wakes once (tests/pi-extension.test.ts #286 cases).
  - #287 → close after retest: omp 19.4.1 loads the extension (no pi-tui import); real pi 1.7.0 / omp 19.4.1 probe passes in test:release.
  - #288 → retest: dev2 at worktrees/dev2 as its own git worktree with access: write passes team sync and starts; a plain nested dir is still refused, now with "git worktree add worktrees/dev2" in the message; team sync tells a default member in its own worktree to add access: write and warns if the outer repo does not ignore it (tests/supervisor-team.test.ts, tests/team-roster-worktree.test.ts).
  - #289 → retest (criterion 2 changed by v4-26, owner to confirm): digest preview keeps first 120 + last 280 chars read from the journal (NODE_TOO_OLD near char 2000 now shows; tests/pi-extension.test.ts "latest reply"); observer playbook says what a watch is; front door asks each observer at the end and must not claim a silent watch (tests/observer-watch.test.ts). "During the run" detection is not implemented by design (§4 #152/#172).
  - #290 → retest: read-only observer playbook forwards records; team sync warns when a read-only observer's description promises a record; a write observer at dir: . gets the notes-dir + trust-path instruction; team status says pi/omp writers are not confined to their directory (README, tests/observer-watch.test.ts, tests/supervisor-team.test.ts). Criterion 3 (a real recorded entry) is a paid dogfooding check.
  - #291 → close after retest: cafe thread prints the whole first Order body (tests/cli.test.ts).
  - #292 → retest: /api/threads and cafe thread --json meta carry finalReport {orderId, text, truncated, length}; cafe channel threads --full prints it as "(result report)" (tests/final-report-meta.test.ts). Web card change awaits prototype approval.
  - #293 → retest: headless dialogs answered as cancelled (tests/rpc-dialog.test.ts); Agent busy with its Order after a daemon restart (tests/agent-state-restart.test.ts); pi TUI dialog shows "waiting for an answer in its terminal" in cafe agents/team status/digest, a queued Order is declined unavailable after 120 s, cancel names the waiting member (tests/waiting-for-input.test.ts, tests/pi-extension.test.ts v4-25). omp TUI: no signal (accepted gap). Web display awaits prototype.
  - #294 → retest with the r77 probes: the blocking cafe ask prints the question and cafe answer within ~3 s while the parent is working; Ctrl-C/--timeout then stops without cancelling; after cafe cancel the clarification shows "withdrawn: the task was cancelled" and is not offered; a late reply is marked "arrived after the task was cancelled; not used" (tests/cli-follow.test.ts, tests/clarification-restart.test.ts).

### 2026-12-02 — Dogfooding round 51: cafe tools work on omp (#284), live run of default-write members, tls-child race

- **Resume / state at hand-off.** Work on `fix/dogfooding-r51`, merged into `main` and pushed (owner
  authorized this round's push in advance; this handoff commit may follow on `main`). Check with
  `git status --short --branch` and `git rev-list --left-right --count main...origin/main`. The live
  Root runs this code (daemon restarted; Web unchanged this round); `cafe doctor` "all checks passed".
  teamlab members are **stopped**. teamlab roster changed (committed in that repo): dev and rev have no
  `access` (default write, v4-24), mon runs on omp (`bin: omp`, explicit `access: write`). Local branch
  `fix/dogfooding-r50` deleted (merged; it had no remote copy).
- **Owner decisions this round (2026-12-02).** r50 review items: all accepted (#282 narrowing of r48
  option b; pi/omp writers run as the user; README states it). #284 criterion 4: the agent's proposal
  (extension self-checks at load, reports `toolProblem` at registration, doctor/team status show it).
  Paid live run: approved, with mon switched to omp to verify #284. #39/#73 unchanged (延后).
- **Ledger analysis (tester's ledger, last reviewed at `307a267`, before the r50 merge).** Open: #265,
  #282, #283 — all fixed in r50 (the tester had not seen r50). #284 (new, P1) — confirmed locally on
  omp **19.0.1** too, without a model call: omp maps the module `typebox` to its own implementation;
  `Type.Object()` returns a **function object** (`(y) => o(y)` with ir/run/$) with no `properties`, so
  `strictTool` refused every real key. cafe_ask/cafe_reply/cafe_result/cafe_decline were unusable on omp.
- **What changed (code).**
  - #284: `objectParams(shape)` records the names cafe wrote (WeakMap by schema; accepts a function
    schema); `paramKeys()`; an unknown name list refuses nothing; `additionalProperties` only on a plain
    object schema; `strictToolProblem()` self-check → `toolProblem` on `AgentIdentity` → `/api/teams`,
    `cafe team status` note, `cafe doctor` `tools` warning ("cafe tools cannot check their arguments
    here … a misspelled argument may go unnoticed"). The probe document/script/`ProbeResult` carry
    `toolProblem` and `cafeToolParams` (supervisor keeps them only in the expected shape/size; the
    verdict is untouched). The real OMP release case now loads the bundled extension a second time
    without the allowlist and asserts `cafe_ask` knows `body`. README/README_zh document the check.
  - tls-child flake (cause captured, not guessed): `order.failed "no ack"` — a durable worker confirms
    its receipt worker → Root → child before acking; with one simulated status failure and a retry it
    missed the 300 ms FAST ack window at load 70–80 (3/36 parallel runs). The child (the Order owner)
    gets a 10 s ack window in that test; 48/48 parallel runs green at load ~81; the assertion names how
    the Order closed.
- **Review.** Independent code review: no high. Mediums folded in — the note overstated the failure
  (the tools still work when names are unknown; only #200's misspelling guard is lost), the self-check
  now means only "names unknown", a test asserts every cafe tool is wrapped, a mocked-typebox test runs
  the real `objectParams` path with a function-shaped `Type.Object`, probe extras validated. On "#200 on
  omp": the tester's own r68 output shows omp passes unknown keys through to `execute` (`to`/`channel`
  reached it on `cafe_reply`), so the guard still applies; the live check below confirms valid keys.
- **Verification.** typecheck; web build; `routing:eval` 67/67; full suite **1366 passed / 2 skipped**
  at load ~40–60 (earlier runs: one overlapped edits; one was the tls-child race, fixed above);
  `test:release` all ok incl. the real pi/omp probe with the new parameter assertions.
- **Live run (paid, approved) — pass.** teamlab with dev/rev on default write, mon on omp: `cafe team
  status` showed orch "(read-only …)", dev/rev/mon "(can run commands …)", no tool-problem marker;
  `/api/agents` mon `agent: omp`, `toolProblem` none. (1) `cafe ask --channel teamlab "Implement
  capitalizeWords…"` → orch delegated to dev (commit `c727a30` on `dev`), then rev: `git checkout
  --detach c727a30…`, `node --test` → `# tests 23 / # pass 23 / # fail 0`; orch's result report closed
  the Thread `done` (parent `01M8T9J2NA4M4XQ51PHFJ785B3`, rev child `01M8T9KV09YWQ3SC33HQPBQD38`); rev's
  worktree is physically at `c727a30`. (2) `cafe ask --to mon` → mon (omp) called `cafe_ask({body, to:
  "orch", wait: true})` first try; the daemon holds its Order (Thread `01M8T9N6AFX1ZYCK0SKSRW55D1`,
  from mon, answered by orch).
- **Needs the owner:** nothing blocking. Known external limit unchanged: omp read-only members stay
  fail-closed (omp registers write tools; 19.0 also rejects `report_issue` in `--tools`).
- **Next session — start here.** (1) Read this entry and the round-51 rule at the end of §4. (2) Forward
  the ledger list below; wait for the retest. (3) Check `uptime` before blaming a flake; capture the
  failure's cause (the tls-child fix shows the pattern) before changing a test.
- **Ledger retest recommendations (plain text, read-only ledger; ledger last reviewed at `307a267`):**
  - #284 → close: omp 19.x loads the extension and cafe_ask/cafe_reply/cafe_result take their parameters (live: mon on omp sent cafe_ask({body, to, wait}) first try, Thread 01M8T9N6AFX1ZYCK0SKSRW55D1); a misspelling is still refused with "did you mean" (tests/pi-extension-params-omp.test.ts mocks omp's function-shaped Type.Object through the real path); pi unchanged (tests/pi-extension-params.test.ts, tests/pi-extension.test.ts); criterion 4: a member whose tools cannot learn their names shows "cafe tools cannot check their arguments here …" in cafe team status and a `tools` warning in cafe doctor (tests/team-tool-features.test.ts); test:release asserts the names on the installed pi and omp.
  - #283, #282, #265 → close as in the round 50 list below (the ledger's latest review predates the r50 merge). #282 is also confirmed live this round: rev without `access` ran `node --test` itself (23/23) on the reviewed commit.
  - #278, #281, #127, #128, #126, #279, #280 → as in the round 49 list (fixed in r48/r49).
  - #39 → close as 延后 with the trigger kept. #73 → 延后 until a concrete orca use case.

### 2026-12-02 — Dogfooding round 50: members can run commands by default (v4-24), roster discovery, causal test asserts

- **Resume / state at hand-off.** Work on `fix/dogfooding-r50`, merged into `main` and pushed (owner
  authorized this round's push in advance; this handoff commit may follow on `main`). Check with
  `git status --short --branch` and `git rev-list --left-right --count main...origin/main`. The live
  Root runs this code (Web rebuilt, daemon restarted); `cafe doctor` "all checks passed". teamlab
  members are **stopped** (`cafe team start` in `cafe_teamtest/teamlab`); its roster sets `access` on
  every member except orch, so nothing changes for it (orch stays read-only as the front door).
- **Owner decisions this round (2026-12-02).** Scope = #283, #265, #282. #282: a working headless
  member should be able to run bash by default (owner: "otherwise what is the member for"); agent's
  proposal accepted: default by structural role (front door/observer read-only). #265: no load-based
  worker cap. #127 TUI access: keep (ignored + notice). Possible conflicts with earlier rulings: "do as
  the agent suggests" (#282 narrows r48 option b to members that can run commands; ADR-0005 amended
  for roster members only).
- **What changed (code).**
  - #283: `discoverTeamRoster` skips a directory named `.cafe`; with only `~/.cafe` above, the message
    is "no team roster in this directory" (live: `cd ~ && cafe team status`).
  - #265: 8 upper wall-clock asserts replaced by causal ones (routing-grace skip reason, unicast
    `deadline` reason, mcp gated target, router-loading gated load, agent-liveness, notice-close with a
    60 s deadline, cli-follow, daemon-start "still starting" absent); `bridge` joined `PROCESS_TESTS`.
  - #282 / **v4-24** (spec `docs/specs/v4-24-member-default-access.md` rev.3, plan
    `docs/plans/v4-24-…`): `memberAccess()`; supervisor start/sync/restore transition; overlap refusals
    name the fix; playbook by access (and the pre-existing bug: a write observer got the read-only text
    at registration); `cafe team start/sync` notice and `cafe team status` per-member access (local
    roster only); README/README_zh (t1 gets its own dir), v4-11, ADR-0005.
- **Reviews.** Spec: two independent rounds ("approve with changes": rev.1 3 high — false transition
  claim, restore swallowing errors, TUI-root layouts failing — and rev.2 1 high — access-only revocation
  not restarted; all folded in). Code: "approve with changes", no high; 1 medium (an upward change was a
  safety stop before the preflight) + lows + a weakened notice-close test, all fixed with a regression
  test.
- **Verification.** typecheck; web build; full suite **1360 passed / 2 skipped** at load 137–155 (and
  1359/2 at load 90–130 before the review fixes); `routing:eval` 67/67; `test:release` all ok (incl.
  the real pi/omp read-only probe). One full run at load ~100 had a single failure in
  `tests/bridge.test.ts > supervised native barista` (~1.6 s, not a timeout); not reproduced in 3 serial
  + 6 parallel runs or the next full run; its message was not captured (the run's output was filtered)
  — a single sample, not a confirmed defect. If it recurs, capture the full failure before changing it.
  Live: `cafe team status --dir teamlab` shows "(read-only: cannot run commands)" for orch and "(can run
  commands and change files)" for dev/rev/mon; `cafe team context orch` lists `orch/orchestrator
  (read-only)` and the "Assign anything that needs a command" line.
- **Needs the owner:** nothing blocking. Optional: a paid live run with a roster that omits `access`
  (e.g. teamlab with `access` removed from dev) to see a default writer do a review end to end; #73
  orca integration choice when there is a use case.
- **Next session — start here.** (1) Read this entry and the four round-50 rules at the end of §4.
  (2) Forward the ledger list below; wait for the retest. (3) Check `uptime` before blaming a flake
  (load was 90–155 all round from ffmpeg and other sessions).
- **Ledger retest recommendations (plain text, read-only ledger; ledger last reviewed at round 48 code):**
  - #283 → close: from $HOME, `cafe team status` prints "no team roster in this directory. Use cafe team status <team> or cafe team status --all." with no "~/.cafe … is a directory" line; a real broken .cafe file is still listed (tests/team-roster-discovery.test.ts).
  - #282 → close via v4-24: a headless member without access whose directory is its own now runs with its normal tools (can run tests); a read-only member's playbook says "You are read-only here: you can read files but cannot run commands …" and never "run its tests yourself"; the front door sees "(read-only)" markers (tests/playbook-access.test.ts, tests/member-default-access.test.ts). Check with `cafe team context <member> --dir <roster>` and `cafe team status --dir <roster>`.
  - #265 → close: the named wall-clock asserts are gone (routing-grace, mcp, router-loading, agent-liveness, unicast-deadline, notice-close, cli-follow, cli daemon-start), bridge.test is in PROCESS_TESTS; full suite green twice at load 90–155 on a 10-core machine. Owner chose no load-based worker cap.
  - #278, #281, #127, #128, #126, #279, #280 → as in the round 49 list below (fixed in r48/r49; the ledger's latest review was at r48 code).
  - #39 → close as 延后 with the trigger kept. #73 → 延后 until a concrete orca use case.
  - New for the tester to verify (round 50): (a) a roster where two working members share `dir: .` → both read-only, and `cafe team sync` says "Read-only by default because its directory is shared: a (with b) …"; (b) after upgrading, `cafe team sync` restarts a member whose default changed to write (team start alone says "run cafe team sync"); (c) an observer with `access: write` gets the ledger line right at registration (`cafe team context mon`).

### 2026-12-02 — Dogfooding round 49: run C passes, any asker waits for its report, typos create no channel

- **Resume / state at hand-off.** Work on `fix/dogfooding-r49`, merged into `main` and pushed (owner
  pushed it; this handoff commit may follow on `main`). Check with `git status --short --branch` and
  `git rev-list --left-right --count main...origin/main`. The live Root runs this code; `cafe doctor`
  green. teamlab members are **stopped** (`cafe team start` in `cafe_teamtest/teamlab`). teamlab repo:
  mon's ledger entry #1 committed (`ledger: mon's entry #1 …`); it has no remote.
- **Owner decisions this round (2026-12-02).** Run C approved. Both r48 open questions: yes (an
  Agent-asked task waits for its report; `to: <a person's label>` says it is a person and where to
  answer). #278: refuse before creating (agent's recommendation). #128 c3: withdraw/narrow (no ledger
  parsing in the product). Teams card wording changed without a prototype (owner OK). #39/#73: agent
  recommendations given (close #39 as 延后 with a reopen trigger; #73 延后 until a concrete orca use
  case — see the summary of this round).
- **Live run C (paid, approved) — pass.** mon `cafe_ask`ed orch (`01M8T1S7MKXE8SSTSSS02AHQPC`), orch
  delegated to dev (`01M8T1SB5KW0MAHY2V60T3BGZJ`, 15/15 raw output) and closed; orch then reported:
  `order.reported` on mon's Order `01M8T1S7MKNF2ZE3F46HTEJ75V` (08:17:28), and mon's log has a
  `cafe-reply` with `event: order.reported` ("Report from orch … on your earlier request"); Thread
  `taskStatus done`, `reportedOrderId` set. Finding: the close told mon only "closed: done … follow up",
  so mon sent a follow-up while dev was still working → fixed by v4-22 rev.3 (`linkedOpen`).
- **What changed (code).**
  - v4-22 rev.3: `awaiting_report` for any asker; `order.closed.linkedOpen` + "delegated work it
    started is still running … no need to follow up"; Web keeps Agent-asked ones out of "needs
    attention"; MCP waits ≤ 120 s for a missing report after the work finished.
  - v4-23 (#278): a fresh Order to a non-existent channel that reaches no one is refused before
    anything is written ("channel #x does not exist, so nothing was created (did you mean #y?)").
    CLI failure path prints its warnings; existence check uses `?all=1`.
  - v4-23: `to: <label of a person who asked>` → `recipient_is_person` naming the sender's own Thread
    with that person (or "answer where they asked you").
  - #281: `cafe root show` (TLS) points at `cafe host invite` + lists addresses; `--json` unchanged.
  - #127: `cafe team status --dir` marks a TUI member whose `.cafe` access is not enforced.
  - Teams card: "N failed in #channel" / "#channel 里失败 N".
- **Verification.** typecheck; web build; full suite 1336 passed / 2 skipped before the review fixes; `routing:eval` 67/67;
  `test:release` all ok (incl. real pi/omp probe); `test:claude-plugin` 6/6 (Claude 2.1.334).
  Independent reviews: spec (approve with changes, 11 points folded in) and code (nothing serious; 1 medium — a named new channel was moved to the target's team channel — and 2 low, all fixed, regression test added). Final suite **1337 passed / 2 skipped**.
- **Needs the owner:** #73 orca integration choice when there is a use case; forward the ledger
  recommendations below to the tester; each new push and each paid live run needs its own OK.
- **Next session — start here.** (1) Read this entry and the four round-49 rules at the end of §4.
  (2) Nothing is blocked; wait for the tester's retest of the list below, or pick up new ledger items
  (read them against current code first — several close on r48/r49 fixes). (3) Possible follow-ups
  (not started, need owner OK): a live run of the r49 retest items (a)–(c) with teamlab; reading the
  orca repo to check whether orca-managed Claude/pi sessions already join cafe without new code (#73).
  (4) Machine load was 12–16 during this round's suite; check `uptime` before blaming a flaky test.
  Scratch: run logs in the session scratchpad only (none kept in the repo).
- **Ledger retest recommendations (plain text, read-only ledger; ledger last reviewed at round 47 code):**
  - #280 → close (fixed round 48: the rail and the Teams count use /api/teams rosters; a fully offline team shows 0/total; screenshots output/playwright/r48-offline-team-1440.png and -390.png). Same fix closes #126 c2.
  - #126 → close: c1/c3/c4 met earlier, c2 met in round 48 (see #280).
  - #279 → close: owner chose option (b) in round 48; rev runs the tests itself in worktrees/rev (detached at the commit), verified live round 48 run A (15/15, raw output pasted).
  - #278 → close: `cafe ask --channel teamlbb --async x` exits 1 with "no one is in this channel to receive it; address someone with to:; channel #teamlbb does not exist, so nothing was created (did you mean #teamlab?)" and /api/channels?all=1 does not list it; a reachable --to still creates the channel; tests/new-channel-guard.test.ts, tests/cli.test.ts.
  - #281 → close: on a TLS Root `cafe root show` prints "run `cafe host invite` on this Root …" plus the addresses, no `<code>` template; `cafe --json root show` keeps join/joinCommands (tests/tls-cli.test.ts, tests/join-text.test.ts).
  - #127 → close with revised c1: headless pi/omp read-only is enforced by the probe; a TUI member's access is ignored and now says so per member in `cafe team status --dir <roster>` ("access in .cafe not enforced: this terminal's own permissions apply"), and `team start/sync` print the notice.
  - #128 → close with c3 withdrawn: the observer playbook already tells a write-access monitor to name the entry it wrote in its one-line message to the orchestrator (packages/protocol/src/index.ts, observer section); round 48 run B mon did that (teamlab ledger #1). The product does not parse ledgers.
  - #39 → suggest close as 延后 with the trigger kept: reopen on the first reproducible misroute; routing:eval 67/67 guards regressions.
  - #73 → suggest 延后 until there is a concrete orca use case (owner's choice of A1/A2 pending).
  - New for the tester to verify (round 49): (a) mon asks orch for delegated work → mon is told "delegated work it started is still running … no need to follow up", then receives the report; (b) `to: <your as-label>` from an Agent → "is a person, not an Agent … Report back in Thread T"; (c) Web: an Agent-asked Thread waiting for its report is not in "needs attention".

### 2026-12-02 — Dogfooding round 48: reviewer runs tests, reports reach Agent askers, probe no longer blocks the daemon

- **Resume / state at hand-off.** Work on `fix/dogfooding-r48`, merged into `main` and pushed (owner
  authorized the push for this round). Check with `git status --short --branch` and
  `git rev-list --left-right --count main...origin/main` (no hash written here). The live Root runs this
  code; `cafe doctor` green. teamlab members are **stopped** (`cafe team start` in
  `cafe_teamtest/teamlab` brings them back). teamlab repo: commit "rev gets its own detached worktree"
  on its `main`; dev's branch `dev` has `3ee4648` (countWords) on top of `5ffc6c3`, not merged (the
  person merges). teamlab's own ledger `ledger/ISSUES.md` has mon's entry #1 (D1 below).
- **Owner decisions this round (2026-12-02).** Push of r47 done. Read-only reviewer: **option (b)** —
  rev writes, in its own worktree, detached at the commit under review. Ledger analysis plan approved;
  #126 rail: change, then screenshots (no prototype). Two paid runs, separate (A: dev→rev; B: #128).
- **What changed (code).**
  - Playbook: members paste the test command + raw output; a reviewer checks out the exact commit
    detached in its own dir and runs the tests itself; front door names branch+commit when assigning a
    review, does not redo another asker's failed request, reports "to whoever asked (a person or an
    Agent)", and knows that wake-turn text reaches nobody without `cafe_reply`.
  - #126: offline team keeps its rail row (`0/4`) and the Teams count (screenshots
    `output/playwright/r48-offline-team-{1440,390}.png`).
  - Supervisor: async read-only probe (no daemon freeze), doubling retry deadline, honest timeout text.
  - Daemon restart respawns team members again (key-order-independent roster compare).
  - Recipients: "did you mean"; "no member or duty named X in team T"; "unknown target X".
  - **v4-22** (spec `docs/specs/v4-22-agent-asker-report.md` rev.2, plan `docs/plans/v4-22-…`;
    independent spec review "approve with changes", all 8 points folded in; code review found one
    medium defect, fixed): reports reach an Agent that asked.
  - Doctor: a slow `--version` is "did not answer within 3 s", not "not on PATH".
- **Live runs (paid, approved).**
  - **A — dev→rev with rev running tests: pass.** Thread `01M8S78PGCNN5WRC1XRYEFQMGV`: dev committed
    `3ee4648` on `dev`; rev checked it out detached in `worktrees/rev`, ran `node --test 'test/*.test.js'`
    itself (15/15, raw output pasted), did not commit; orch's 5-line report; `taskStatus done`,
    `reportedOrderId` = its Order.
  - **B — #128 monitor.** Two mistyped Orders (`--to revewer`, `01M8S7VZXC…`, `01M8S7W10S…`): mon
    judged them the asker's typo (not a defect), told orch, and orch **resent the review on its own**
    (D2). A single-sample failure (dev killed mid-Order, `01M8S7WDTA8BXHD83G9VA1DVNP`, "lost (missed
    heartbeats)"): mon and orch both said it happened once and could not be confirmed (#128 c2 / #127
    c3 met); orch again resent it to dev (D2, second time). Asked to assess the two pairs, mon found a
    real defect from the Thread records and wrote `teamlab/ledger/ISSUES.md` #1 (`issuemd check` 0
    errors): "orch closes delegated Orders as done but never relays the results" — root cause D1
    (report path was human-only; the asker stopped listening). Its entry cites ids/times/command but
    no raw command output, and its suggested fix ("keep the parent open") is the rejected v4-15 rev.3.
  - **C — live check of v4-22 (mon asks orch, orch delegates, report reaches mon): NOT run.** The
    auto-mode classifier refused a third paid run in the owner's absence. Needs the owner's OK.
- **Findings recorded (not product bugs).** Machine load was 30–170 from other processes (ffmpeg,
  python) during this round: four cross-Host tests in `team-sessions`/`escalate` fail at that load on
  `main` too and pass at normal load — not caused by this round, not "fixed" by loosening limits.
  `/opt/homebrew/bin/claude` is 2.0.19 and fails `test:claude-plugin` ("Unrecognized key 'network'");
  with the nvm Claude 2.1.332 it passes 6/6 — put a current `claude` first on PATH.
- **Verification.** typecheck; web check + build; full suite run twice — **1325 / 2 skipped**, then
  after the last two commits **1328 passed / 2 skipped (1330)**; `routing:eval` 67/67;
  `test:claude-plugin` 6/6 (Claude 2.1.332); `test:release` all ok (incl. the real pi/omp read-only
  probe). Independent review: spec v4-22 (8 points, folded in) and code (1 medium, fixed).
- **Needs the owner:**
  - Approve paid run C (verifies v4-22 live: mon → orch → delegate → report reaches mon).
  - Screenshots `output/playwright/r48-offline-team-*`.
  - Optional: should an Agent-asked delegated task show `awaiting_report` like a person's? (today
    never — §4 round 37/45; v4-22 keeps it).
  - Optional: when someone writes `to: <a person's label>` (orch tried `to: "r48"`), should cafe say
    "that is a person; reply on their Thread" instead of "no member or duty named r48"? (#275 only
    covers the parent-chain asker.)
- **Next session — start here.** (1) Ask for run C and run it (`cafe team start`, then ask mon to
  `cafe_ask` orch for a delegated re-test; check `order.reported` on the parent and a `cafe-reply`
  with `event: order.reported` in mon's log `~/.cafe/logs/barista-mon-*.log`). (2) Ledger: pass the
  recommendations below to the tester. (3) Scratch: `output/r48-seed.ts` (offline-team seed),
  `output/r48-rostercmp.ts`, run logs `output/r48-run*.txt`.
- **Suggested skills for the next agent:** `superpowers:using-superpowers`, `superpowers:brainstorming`
  before new behaviour, `superpowers:systematic-debugging` for flakes (check `uptime` first),
  `superpowers:verification-before-completion`, `issuemd` to read ledgers, `playwright` for Web shots.
- **Ledger retest recommendations (plain text, read-only ledger; ledger last reviewed at round 44):**
  - #200 → close: all criteria met (criterion 4 in round 47: unknown cafe tool parameters are refused with "did you mean").
  - #197 → close: criterion 5 met live in round 47 and again in round 48 run A (thread 01M8S78PGCNN5WRC1XRYEFQMGV: taskStatus done, reportedOrderId set).
  - #124 → close: criteria 1/2 met live (round 48 run A: rev checked out 3ee4648 detached in its own worktree, ran the tests itself, report names branch dev + commit, merge left to the person). Owner chose option (b) for the reviewer.
  - #127 → close: c1 (headless read-only is enforced by the probe; TUI access is the terminal's, stated), c2 playbook, c3 met live round 48 (single sample "can't confirm, only happened once"), c4 spec v4-11.
  - #128 → c2/c4 met; c1 met with a caveat: mon wrote teamlab/ledger/ISSUES.md #1 itself (issuemd check 0 errors, ids/times/command) after being pointed at two Thread pairs — the entry has no raw command output; c3 (Web/status shows mon's entries) only via its message to orch. Suggest close or narrow c3.
  - #126 → close: c2 now also for a fully offline team (round 48 fix: the rail and the Teams count use the roster; screenshot r48-offline-team-1440.png shows teamlab 0/4).
  - #176 → close: c1 met; c3 decidable rule in the playbook ("answer yourself only when it needs no file changes and no commands beyond reading"); c2 withdrawn by the owner.
  - #189 → close: c4 roster note names the publisher (`by`), c5 POST /api/baristas {members}.
  - #119 → close: c1 thread page moves the rail to the Thread's channel (round 47), c3 hide, c4 warning on a new channel.
  - #186 → close with revised c2: orphans reported by orphanArtifacts()/doctor; pendingPulls give up after bounded attempts; staged cleanup every 24 h.
  - #247 → close: cafe host invite prints one runnable command (round 47).
  - #266 → close: stale-tab banner verified in a real browser (round 47); doctor warns when Web source is newer than the build.
  - #271 → close with revised c5: long text is clipped once at send time with a cafe_result pointer (v4-21), verified live in round 47.
  - #277 → close as fixed by v4-20 with revised c1: the copy is "set aside" (leaves the active list), not cancelled.
  - #18 → 延后 (read-only token needs per-machine/per-person credentials). #27 → 延后 (fleet upgrade). #33 → 决定不改 (no virtual list). #39 → keep 观察. #73 → waits for the owner's choice of orca integration.
  - New for the tester to verify (round 48): (a) `cafe ask --to revewer --channel teamlab x` → "no member or duty named revewer in team teamlab (did you mean reviewer?)"; (b) `cafe daemon stop && cafe daemon start` with teamlab running → its headless members come back without `cafe team start`; (c) on a busy machine a read-only member start says "did not finish in time … retry", never "unsupported", and `cafe` stays responsive meanwhile.

### 2026-12-02 — Dogfooding round 47: ledger triage, Feed filter row, strict tool params, live team runs

- **Resume / state at hand-off.** Work on `fix/dogfooding-r47`, merged into `main` twice (batch 1 + review
  fixes). Check with `git status --short --branch` and `git rev-list --left-right --count main...origin/main`
  (no hash written here). **Not pushed** — push needs the owner's word for this round. The live Root was
  restarted on this code with a rebuilt Web; `cafe doctor` "all checks passed". teamlab members are
  stopped; dev's branch `dev` in `cafe_teamtest/teamlab/worktrees/dev` has commit `5ffc6c3` (reverseText),
  not merged (merging stays with the person).
- **Owner decisions this round (2026-12-01).** All r46 Web screenshots approved except the Feed filter:
  no popover, an inline row of filters (done). Three paid runs approved and run. Accepted edges from r46
  stand. Ledger triage plan approved as proposed; #200 criterion 4 = refuse (not warn).
- **What changed.**
  - Web: Feed "筛选" opens a row under the bar (status chips + participant + clear; applies at once);
    chips when closed; the filter count shows on a phone. A Thread page moves the rail to the Thread's
    channel (#119 criterion 1; spec v4-17 says which channel each page shows).
  - #200 criterion 4: cafe tools refuse unknown parameters with a did-you-mean.
  - #266: browser e2e done (old tab shows "界面已更新…" ~4 s after the daemon returns on a new build;
    Reload clears it); doctor `web` warns when Web source files are newer than the build (source checkout
    only; a branch switch can trigger it — rebuild clears it).
  - #247: `cafe host invite` prints a command that runs as-is.
  - #127 criterion 4: spec v4-11 says where `access` is enforced (headless only; pi/omp via the probe).
  - Test hygiene: probe fixtures write atomically (flake "probe document is not JSON").
- **Live runs (paid, approved).**
  - teamlab dev→rev: thread `01M8S5GFVPK16QGJNHFJE83GAZ` — orch delegated to dev, then dispatched rev as a
    second step after the parent closed; parent `done`/`taskStatus done`, `reportedOrderId` = its Order,
    "front door: delegated 2 sub-tasks"; dev committed on `dev`, `node --test` 7/7; report names branch +
    commit and leaves the merge to the person; orch/rev started read-only (preflight passed live).
  - Clipped result: thread `01M8S5MDTJGDTXAF907S594A6M` — rev's 150-line reply was clipped in orch's
    context; orch called `cafe_result` and quoted line 75 exactly as the journal has it.
  - #276 SIGSTOP: idle mon offline after 49 s, back in 2 s as `mon#1` after SIGCONT; frozen rev + an
    Order → `no ack` at 30.1 s, offline ~6 s later, back in 2 s as `rev#1`.
- **Verification.** typecheck, web check + build, full suite **1302 passed / 2 skipped (1304)**,
  `routing:eval` 67/67, `test:release` all ok, `test:claude-plugin` ok. Independent review of the branch:
  one real defect (doctor 500 on a dangling symlink) + three minor, all fixed.
- **Needs the owner:**
  - Push (not done).
  - Screenshots `output/playwright/r47-feed-filter-*` (1440/390) and `r47-thread-channel-1440.png`.
  - **New finding — a read-only reviewer cannot run tests.** In the live run rev said "could not run
    them (no shell)": pi/omp read-only has no bash, so verification fell back to dev's word and the
    person. Options: (a) keep it and have the playbook ask dev to paste the raw test output for rev
    (cheapest, no new power); (b) give rev `access: write` in its own worktree of the dev branch (it can
    run tests but also write); (c) a "run tests only" tool (new surface). Agent's recommendation: (a).
  - #128 criterion 1 (mon writes a reproducible anomaly into its ledger) did not get exercised: nothing
    went wrong in these runs. A deliberate anomaly scenario is a separate paid run.
- **Next session — start here.** (1) Ask the owner for the push and for a decision on the read-only
  reviewer (a/b/c above); (2) if (a), add the "paste raw test output" line to the developer/reviewer
  playbook in `packages/protocol/src/index.ts` (`renderTeamPlaybook`) with a test; (3) a paid #128 run
  needs a deliberately reproducible anomaly (ask first); (4) remaining open ledger items needing code are
  none — the rest are owner decisions (#73) or deferrals. Scratch helpers this round lived in `output/`
  (git-ignored: `r47-seed.ts` scratch daemon with Threads, `r47-stale-daemon.ts`); Python Playwright works
  with `executable_path` = the installed `chromium_headless_shell-1234`.
- **Suggested skills for the next agent:** `superpowers:using-superpowers` (session start),
  `superpowers:brainstorming` before any new behaviour (e.g. the reviewer-tests option),
  `superpowers:systematic-debugging` for any flake, `superpowers:verification-before-completion` before
  claiming done, `issuemd` only to *read* the external ledger (it is read-only for us), `playwright` for Web
  screenshots.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #271 → close: criterion 5 verified live (thread 01M8S5MDTJGDTXAF907S594A6M: orch read the clipped child result with cafe_result and quoted line 75 verbatim).
  - #277 → close as fixed by v4-20 with a revised criterion 1: the copy is "set aside" (leaves the active list), not cancelled; see round 46.
  - #186 → close: pendingPulls give up after bounded attempts; staged cleanup runs every 24 h; gc removes emptied directories. Revise criterion 2: orphans are reported by orphanArtifacts()/doctor, not an orphanDirs field.
  - #189 → close: criteria 4/5 met in round 46 (roster note by {host, dir}; POST /api/baristas {members}).
  - #119 → close: criterion 3 (hide) in round 46; criterion 1 now: opening #/threads/<id> without ?channel moves the rail to the Thread's channel and Back returns to the previous page.
  - #126 → close after one check: a fully offline team still counts in the rail.
  - #176 → close: criterion 1 met; criterion 3 met by the decidable rule; criterion 2 withdrawn by the owner (no switch). Live run shows "front door: delegated 2 sub-tasks".
  - #197 → close: criterion 5 met live (thread 01M8S5GFVPK16QGJNHFJE83GAZ: taskStatus done after a delegate-then-report run).
  - #124 → close: criteria 1/2 met live (rev reviewed git diff main...dev from "."; report names branch dev + commit 5ffc6c3, merge left to the person). Note the new read-only-reviewer finding above.
  - #127 → criteria 1 and 4 met (orch/rev start read-only after a live preflight; spec v4-11 states the rule). Criterion 3 still needs an observation sample.
  - #128 → criterion 4 met; criteria 1–3 need a run with a reproducible anomaly.
  - #200 → criterion 4 met: cafe_ask({ parent_order_id }) fails with "unknown parameter parent_order_id (did you mean parentOrderId?). Nothing was sent." Suggest close.
  - #247 → the CLI half: cafe host invite prints one runnable command (no placeholders). Suggest close.
  - #266 → criteria 1–4 met in a real browser; also doctor warns when Web source is newer than the build. Suggest close.
  - #276 → met live: idle freeze offline in 49 s; no-ack freeze offline ~6 s after the 30 s ack timeout; both back as #1 after SIGCONT.
  - #18 → close as 延后 (read-only token needs per-machine/per-person credentials). #27 → 延后. #33 → 决定不改 (no virtual list). #39 → keep 观察. #73 → waits for the owner's choice of orca integration.
  - #999 → a probe entry left in the ledger body (not in the index); suggest the tester remove it.

### 2026-12-01 — Dogfooding round 46: offline-owner copies, message budgets, Web filter/hide, reconnect backoff

- **Resume / state at hand-off.** Work was done on `fix/dogfooding-r46` and merged into `main`
  (subjects start with `fix(playbook)`, `test(e2e)`, `fix(client)`, `docs(spec)` ×3,
  `docs(prototype)`, `feat(mirrors)`, `feat(extension)`, `feat(web)`, `feat(teams)`,
  `docs(skill)`, plus review fixes and this hand-off). Check with `git status --short --branch` and
  `git rev-list --left-right --count main...origin/main` (this file's commit moves HEAD; no hash is
  written here). `main` was pushed to `origin/main` at the end of the round (owner authorized the push for
  this round). The live Root daemon was restarted on this code with a rebuilt Web bundle; `cafe doctor`
  ended "all checks passed". teamlab (`cafe_teamtest/teamlab`) changes are committed in that repo;
  its members are stopped (paid runs need approval each time).
- **Owner decisions this round (2026-12-01).** #272 closed (v4-19 withdrawn). v4-20 Q1 = 24 h,
  Q2 = Web entry built from a prototype. v4-21 Q1 = two budgets (1 200 general, 4 000 for the
  answer the session asked for), Q2 = fold automatically. #119 hide prototype approved; the Feed
  filter is "simple + Filter popover" (owner asked; built per the agent's proposal). #126 composer:
  team = one recipient. #176: no roster switch — a decidable playbook rule instead (owner asked for
  the default users want, least debt). teamlab: committed (`464f77b` in that repo) with the RUNBOOK.
- **Process.** Both specs got an independent review twice (v4-20: liveness signal, auth and child
  view reworked; v4-21: a `context` hook was replaced by send-time clipping because it breaks omp
  caching). Plan: `docs/plans/r46-mirrors-tiers-web.md`. Web prototype
  `docs/prototypes/web-feed-filter-mirror-2026-12-01.html`; real-browser screenshots
  `output/playwright/r46-*.png` (1440/390) — **owner review requested** (built without waiting).
- **What changed.**
  - **#154 step 2 (v4-20)** — a copy of an offline Host's open Order waits ("等待离线机器") instead of
    reading in progress; `cafe thread <id> --abandon-copy`, `cafe threads --owned-by <host>
    --abandon-copies [--yes]`, Web "搁置这份副本"; doctor `mirrors` warn; `host forget` names open
    copies; `--rm` deletes a set-aside copy; `?status=working` excludes copies.
  - **#271 (v4-21)** — send-time clipping with `details.fullText`; `cafe_result` tool (+ read-only
    allowlist); wait/collect caps; one injection per delegated child; interim rule in playbook/prompt.
  - **#119** — Web channel manager (rail "管理", phone sheet): hide/unhide, typo hint; Feed segments
    全部/进行中/需要关注 + 筛选 popover + removable chips; channel chips left the Feed.
  - **#126** — composer recipient: team (front door) first, members behind a link.
  - **#176/#124** — playbook: decidable "answer yourself only without file changes or commands";
    members name branch + commit; merging stays with the person.
  - **Reconnect** — refused re-registration backs off (was 500 ms forever); `bad_identity` registers
    once as a new Agent; pi status line shows why; a transient startup failure keeps the client.
  - **#189 criteria 4/5** — roster notes carry `by {host, dir}`; `POST /api/baristas {members}`.
  - **Test hygiene** — e2e "root down" uses a stable TCP front instead of re-binding a freed port.
- **Verification.** typecheck, web check + build, full suite **1296 passed / 2 skipped (1298)** on the
  final run (earlier runs surfaced a stale tool-list fixture and a 250 ms wall-clock assertion in
  `collect-all`, both fixed by removing the race), `routing:eval` 67/67, `test:claude-plugin` 6/6,
  `test:release` all ok (real read-only probe against installed pi/omp with `cafe_result` on the
  allowlist). Web checked in a real browser at 1440/390 on a scratch daemon. Reviews: both specs
  twice, the branch once plus a follow-up (findings folded in: a proof holder takes over its stale
  connection instead of getting a new ID, takeover only against a stored proof, legacy copies find
  their owner from the journal, set-aside delete keeps the tracking guard, replayed events are not
  fresh news, `members: []` refused, the set-aside button only on this machine's own page).
- **Not done / needs the owner:**
  - Review the Web screenshots `output/playwright/r46-*` (filter popover, channel manager, mirror
    banner/confirm, composer, phone sheet) — implemented on the agent's recommendation.
  - Paid live runs (each needs approval): teamlab dev→rev with write access (#120/#124/#128), the
    #276 SIGSTOP probe, a front door reading a clipped child result through `cafe_result`.
  - `forgotten` is in memory: after a Root restart a forgotten Host's copies wait only once 24 h
    pass again (accepted in v4-20).
  - `--full` per-Thread journal read (round 44 perf note) — still deferred.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #154 → on a Root, a child that started an Order and then stays offline > 24 h: the Thread shows
    under "等待离线机器" (not 进行中), `cafe thread <id>` says "copy: waiting on <host>",
    `cafe doctor` warns `mirrors`; `cafe thread <id> --abandon-copy` → "set aside", nothing closed;
    the child coming back → the copy shows its real state; `cafe thread <id> --rm` deletes a set-aside
    copy. Revise criterion 2: a copy is set aside, never cancelled here (v4-20).
  - #271 → a child conclusion > 4 000 chars: the front door's context has the start + end and
    `cafe_result({ threadId, orderId })`; the TUI transcript shows the whole text; five interims
    show as one-line progress notes and wake nobody. Criteria 1–4 held already; criterion 5 is now met.
  - #119 → Web rail "管理": hide a typo channel (confirm), it disappears from the selector and
    `cafe channel list`, shows under "已隐藏" with "重新显示"; a new message there brings it back;
    `#default` and a team's channel cannot be hidden. Criterion 3 met.
  - #126 → Web 提问: the team appears once as "团队 X（由前门 … 分派）"; members only after
    "直接找团队成员". Criterion 4 met in the Web (API hiding withdrawn by the owner).
  - #176 → `cafe team context orch` no longer says "unless it is small"; it says to answer alone
    only without file changes or commands (criterion 3 met).
  - #124 → a member's playbook asks for branch + commit and leaves merging to the person.
  - #189 → criteria 4/5: roster note "Published from <dir> on <host>"; `cafe team start` sends
    `members: [...]`.
  - #186 → the "pendingPulls never give up" symptom is fixed (bounded attempts, logged once).
  - #272 → close (owner agreed, v4-19 review).
  - Round-45 items (#120, #275, #268/#222/#200, #267, #274, #270, #273, #276) still await the
    tester's retest; see the round-45 entry below.

### 2026-12-01 — Dogfooding round 45: report wait, person recipients, agent liveness, freshness, specs

- **Resume / state at hand-off.** Work was done on `fix/dogfooding-r45` and fast-forwarded into
  `main` (find it by the subjects `fix: report wait, person recipients…`, `feat(liveness): a frozen
  Agent goes offline…`, `fix: review findings…`, `docs: hand off dogfooding round 45…`); `main` was
  pushed and matched `origin/main` at hand-off — check with `git status --short --branch` and
  `git rev-list --left-right --count main...origin/main` (this handoff's own commit moves HEAD, so
  no hash is written here). The live Root daemon was restarted onto this code with a rebuilt Web
  bundle; `cafe doctor` ended with "all checks passed". The global `cafe` links to this checkout.
  Outside this repo: `cafe_teamtest/teamlab` has uncommitted `.cafe` + `ledger/` changes and a
  `worktrees/dev` git worktree (see "teamlab" below); its members are stopped. Paid runs (starting
  teamlab members) need the owner's approval each time.
- **Verification.** typecheck, web check + build, full suite **1274 tests** green three times (one run
  hit a pre-existing port-reuse flake in `e2e.test.ts` "delivers locally while the root is down":
  root2 restarts on the same port, which a parallel worker can take — 5/5 green alone; fix later by
  not reusing the port), `routing:eval` 67/67, `test:claude-plugin` ok, `test:release` 18/18 with
  the stricter real-runtime gate (real pi via pi's managed launcher and real omp both ran).
  Two independent reviews: specs (v4-18/v4-19) and the branch diff; findings folded in.
- **Owner decisions this round.** A group (all, below). #276: owner asked for the overall-best,
  least-debt design → v4-18 (ping agent sockets, no "unresponsive" state) — approved. #272: approved
  a lease design, but the spec review showed the premise does not hold (one worker per directory,
  serial; sessions written before the turn) → **withdrawn, needs the owner** (recommend close).
  #271: spec only. #154 step 2: spec. #119: Web prototype. teamlab `.cafe`: changed by the agent at
  the owner's request (below).
- **#120 (residual from round 60)** — `cafe ask`/`cafe wait` wait for delegated work and the result
  report; `--report-wait` (120 s) once linked work is done; `--no-wait-report`; stopping never
  cancels; MCP waits for running linked work. **#275** — `recipient_is_person`. **#268/#222/#200** —
  process start only, unknown ≠ fresh, Bridges not judged. **#267** — doctor summary counts warnings.
  **#274** — clipped child conclusion marked (journal source), CLI/Web pointer. **#270** — remove
  releases leftover pins; prune skips pins to missing dirs. **#273** — real-runtime gate cannot pass
  by not running. **#187 criterion 4** — already covered: `tests/escalate.test.ts` "carries the
  original task through a second hop" (no change). **#276** — v4-18 (agent ping 15 s × 3, no-ack
  probe 5 s unless busy, client `cafe/ping` keepalive after 45 s quiet).
- **teamlab** (`cafe_teamtest/teamlab`, not this repo): `dev` → `access: write`, `dir: worktrees/dev`
  (a git worktree on branch `dev`, excluded via `.git/info/exclude`); `mon` → `access: write`,
  `dir: ledger`, description names `ledger/ISSUES.md` (an empty issuemd ledger, `check` 0 errors).
  Two write members cannot share a directory (supervisor rule), hence the separate dirs. Synced with
  `cafe team sync`; members not started; teamlab changes are uncommitted in that repo; its RUNBOOK
  still says "read-only by default" and needs a line.
- **Not done / needs the owner:**
  - **#272**: close as not reproducible under the supervisor (v4-19 "Review"), or name a scenario.
  - **#154 step 2** spec `docs/specs/v4-20-orphan-mirrors.md`: Q1 threshold 24 h vs "forgotten only",
    Q2 Web entry later.
  - **#271** spec `docs/specs/v4-21-message-tiers.md`: criteria 1–4 already hold (#152 test);
    Q1 injection budget, Q2 fold notes automatically or via a tool.
  - **#119 Web prototype** `docs/prototypes/web-channel-hide-2026-12-01.html`, screenshots
    `output/playwright/r45-119-hide-proto-{1440,390}.png`: approve before implementing (the "looks
    like a typo of #x" hint needs an edit-distance rule — optional).
  - Retry loop on `member_already_online`/`bad_identity` after a reconnect (review note, pre-existing).
  - `--full` per-Thread journal read (round 44 perf note) — still deferred, owner agreed.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #120 → `cafe ask --channel teamlab "<delegating task>"` with no flags: the command stays until
    the front door's `order.reported`, prints "linked task done" lines and `## orch… (result report)`
    with the summary, exit 0. `--no-wait-report` returns at the parent close (old behaviour). A
    front door that never reports: returns after `--report-wait` (120 s) with "no result report yet
    … cafe wait <id>". Ctrl-C during the wait cancels nothing.
  - #275 → `to: cli`, `to: cli@<host>`, `to: <connected customer>`, `to: <the asker>` from a member:
    `recipient_is_person` with the reportThreadId pointer; with a roster duty `cli`, `to: cli` is
    refused as "both a duty and a person's name" (never delivered); `to: developer` unchanged;
    `to: no-such-duty` still `unknown_duty`. Revise criterion 1 ("delivered or a person failure"):
    a person cannot receive an Order, so it is always the failure.
  - #268 → old extension + daemon restart: `cafe extension status`/`doctor` say "N member(s) run a
    client too old to report when it started … unknown; restart"; `team status` shows
    `[extension version unknown …]`; new extension: `started <process start>` and stale judged by it.
  - #222 criterion 3, #200 criterion 6 → same evidence as #268 (team status names headless "the
    daemon respawn loads it" vs TUI "restart this terminal").
  - #267 → `cafe doctor` with a warn ends with "N warning(s), no failures"; all ok → "all checks
    passed"; a fail → "N failure(s)…", exit 1.
  - #274 → a child reply > 600 chars: `cafe thread <parent>` shows "… N more characters — full
    result: cafe thread <child>"; the event has `lastReply.truncated: true, length`; Web shows the
    "only the beginning is shown" note. Old events at exactly 600 chars say "may be truncated".
  - #270 → `cafe team remove r33lab` (already removed) prints "released N directory pin(s)"; then
    `cafe team prune` clears it; a pin to a deleted directory no longer blocks prune.
  - #273 → `npm run test:release` fails if either real-runtime case did not run (unless
    CAFE_RELEASE_SKIP_RUNTIMES=1, printed); a launcher-script pi first on PATH is used, not skipped.
  - #276 → the SIGSTOP probe: member offline within ~45–60 s (production timing) and `team status`
    online count drops; an Order failing `no ack` takes an idle frozen member offline within ~5 s;
    after SIGCONT the member reconnects (team members keep their identity).
  - #187 → criterion 4 is covered by tests/escalate.test.ts (second hop keeps the root task).
  - #272 → suggest close (see v4-19 Review); #271 → criteria 1–4 met by #152, criterion 5 is v4-21.

### 2026-12-01 — Dogfooding round 44: reproducible suite, digest cursor, full answers, labels, channel hide

- **Resume.** Work was done on `fix/dogfooding-r44` and merged to `main` (find it by the subjects
  `test: reproducible full suite…`, `fix: full channel answers…`, `fix(web): one party label…`,
  `fix: front-door visibility…`, `fix(channels): a heartbeat does not unhide…`). Run
  `git status --short --branch` and `git rev-list --left-right --count main...origin/main`. The live
  Root was restarted onto this code; `cafe doctor` is green except a `freshness` warn: 3 terminal
  members started before the new pi extension (the digest copy changed) — they load it on restart.
- **Verification.** typecheck, web check + build, full suite **1253 tests** at the default
  concurrency, three consecutive green runs under machine load 55–77 plus two more per batch;
  `routing:eval` 67/67; `test:claude-plugin` 6/6; Web checked in a real browser (1440/390 px) on a scratch daemon (port 47901).
  `test:release` 18/18 (incl. the new real pi/omp probe check) on a rerun with `--skip-build`; the
  first attempt's `npm i <tarball>` hung 13 min at 0% CPU (the known TUN/proxy npm hang on this
  machine) and was killed. An independent review agent
  found no critical/high defects; its one real finding (heartbeat unhid a hidden channel) is fixed.
- **Owner decisions taken this round (2026-12-01).** #265: split the suite into groups, fall back to
  fewer workers (both were needed: in-process at 50%). #232: real pi/omp probe tests are opt-in.
  #128: an observer may write the issue ledger directly (no separate role). #119: hide only, no
  rename. #154 step 2: needs a spec (below). The "keep/reject" verdicts in the dogfooding review
  (#120 hold-open, #126 API hiding, #149 token = verified, #27 chat-triggered upgrade, #186 auto
  delete, #124 merge owner in `team status`, #128 ledger path in the shared playbook) were confirmed.
- **#265** — `vitest.config.ts` owns the isolation; two projects ("in-process" at 50% of cores, then
  "process" at 4 workers); a budget reporter prints duration vs timeout for each failure. Races fixed:
  intake-recovery, tls-child, #261 digest baseline, reconnect sampling, #238 (ack timeout AND the
  800 ms broadcast deadline), a 40 ms waitFor, a FAST lease without heartbeat in team-sessions.
  Product bug found by it: a stopped Daemon's late socket close failed Orders and threw "database is
  not open" (`onPeerClosed` now returns once stopped; `tests/stop-peer-close.test.ts`).
- **#232** — `CAFE_TEST_REAL_RUNTIMES=1` runs the real pi/omp probe cases (test:release sets it); a
  shell-wrapper `pi` is skipped with a reason. **#242** — `probeRetries`/`probeRetryLimit` and a
  "retrying" lastError; `barista ls` shows `waiting (probe retry n/m)`. **#257** — test: acked-only
  Order survives a client kill plus a daemon restart.
- **#123** — `?full=1` returns the journal's whole final reply over HTTP (was 160 chars with
  `repliesFull: true`). **#132** — composite oldest-first digest cursor; ties and >200 backlogs are
  delivered; "N more follow in the next digest". **#187** — escalation after a daemon restart keeps
  parentContext/rootContext via a journal-proven delivery (the target's own per-target variant).
  **#266** — `webEntry` in the snapshot; an old tab shows "界面已更新 … 重新加载" (checked: banner on a
  rebuilt+restarted daemon, gone after Reload; first upgrade still needs one manual refresh).
  **#149** — `as` labels cannot be Agent-shaped (`orch#1` → `orch_1`); residual: a local process can
  still label itself `web` and read as "you" (loopback = the person, #65).
- **#126** — `partyLabel()` everywhere in the Thread detail/Feed; unknown Agents drop `#n`.
  **#176** — front door from the roster; `cafe thread` prints the delegation line.
  **#125** — daemon.log rotates while running. **#186** — gc removes emptied dirs; doctor names the
  Threads and suggests restore or `cafe thread <id> --rm`. **#154 step 1** — `owned_elsewhere`.
  **#189** — plain error for a missing roster dir; not_in_roster names the Agent. **#127** — member
  playbook asks for command + raw output. **#128** — `access: write` observer records anomalies in
  the ledger named in its description, then tells the front door (TeamRosterEntry carries `access`).
  **#208** — e2e test through `teamResumeStore`. **#119** — `cafe channel hide|unhide`, `list --all`.
- **Real teamlab run (paid, approved).** `cafe team start` (4 headless pi), runbook task. Result:
  orch delegated to dev (child Thread), parent Order closed, dev reported it could not write (headless
  members are read-only by default) and drafted the code; orch was woken by the child close, did not
  dispatch rev (nothing to review) and filed a result report; parent `taskStatus` went
  awaiting_report → **done**, `delegatedChildren 1`, `delegationTarget delegated`. Team stopped.
  To exercise dev → rev end to end, give `dev` `access: write` in teamlab's `.cafe` (owner config;
  not changed by the agent), and for #128 give `mon` `access: write` plus the ledger path in its
  description.
- **Not done / needs the owner:**
  - **#154 step 2** (a mirror whose owning Host is gone for good): write a spec — a display-only
    "owner gone" state or an explicit person action "abandon this copy"; never a fabricated terminal
    event. Open a new ledger item for it.
  - **#119 Web entry for hide**: needs a prototype first (CLI only this round).
  - **Review perf note**: `?full=1` reads one journal per Thread (limit ≤ 200); cap or tail-read if
    it shows up.
  - **#18, #27, #33, #39, #73**: unchanged (deferred / owner decisions stand).
  - **#156**: suggest closing; the same-cwd session key for two plain Agents is a new item (design).
  - **#71**: suggest closing; "message tiers" is a new item for brainstorming.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #265 → run `npx vitest run` (no flags) 3 times on the same HEAD: same result each time; a failure
    prints "failed tests against their budget" with ms vs budget; `npm test` output shows the
    `in-process` and `process` groups. Under very high load use CAFE_TEST_TIME_SCALE=2.
  - #232 → default run skips the real pi/omp cases; `CAFE_TEST_REAL_RUNTIMES=1 npm test --
    tests/runtime-probe.test.ts` runs them (a shell-wrapper pi is skipped with a reason). Revise the
    criterion "3 green runs" to the default (hermetic) suite.
  - #242 → a transient probe failure shows `waiting (probe retry 1/2)` in `cafe barista ls` and
    `retrying` in lastError; it is not counted in `restarts`.
  - #257 → criterion 4 has an automated test now; live retest of criteria 2/3/4 still welcome.
  - #123 → `cafe channel threads <ch> --full` on a reply longer than 600 chars prints it whole.
  - #132 → 25+ Threads changed at once (or tied at one millisecond): every Thread appears in exactly
    one digest; the overflow line says they follow next digest.
  - #187 → escalate from a delegated member after `cafe daemon restart`: the new Order carries the
    parent task text (parentContext/rootContext).
  - #266 → open the Web, rebuild + restart the daemon, refresh ONCE (to load this build), then repeat
    rebuild + restart: the banner appears without refreshing; Reload removes it. Old tabs from before
    this build need one manual refresh.
  - #149 → POST /api/orders with `as: "orch#1"` records `orch_1@<host>`; revise criteria 1/2 per the
    review (unverified relays are already marked; a shared token is not an identity).
  - #126 → Thread detail, Feed preview and participants show `duty · team`, never `name#n@host`;
    criterion 4 (API hiding) withdrawn per owner decision.
  - #176 → `cafe thread <id>` shows "front door: delegated N sub-tasks" or "finished it alone"; an
    Order addressed to orch by name is labelled too.
  - #125 → daemon.log rotates (`daemon.log.1` appears) instead of going silent; worker-log criterion
    3 covered by an 800-delta test.
  - #186 → `cafe artifacts gc` leaves no empty `artifacts/<thread>/` dirs; doctor's artifacts warn
    names the Thread and suggests restore or `--rm`.
  - #154 → `cafe cancel` on a mirror says owned_elsewhere and names the owner Host; step 2 is a new item.
  - #189 → `cafe team start` in a missing dir gives a plain error; `to: <duty>` with only an
    out-of-roster holder names it.
  - #127/#128 → member playbook has the evidence line; an observer with `access: write` gets the
    ledger branch (needs teamlab `.cafe` changes to retest live).
  - #208 → retest through the extension (pi/omp team member restart), not a bare CafeClient script —
    a bare client without a resume store is a new identity by design.
  - #119 → `cafe channel hide nope` hides it; `cafe channel list --all` shows "(hidden)"; a new Order
    in #nope lists it again.
  - #120/#197 → real teamlab run reached `done` via the result report (above); dev→rev needs write
    access for dev.
  - Suggest close: #34, #134, #152, #71, #156, #208 (after retest). Keep deferred: #18, #27, #33, #39, #73.

### 2026-12-01 — Dogfooding round 43: intake, digest, doctor, TLS, team tombstones, join, capability, agents

- **Resume.** Everything below is on `main` (find it by the commit subjects `(#258)`, `(#260)`,
  `(#261)`, `(#262)`, `(#263)`, `(#264)`, `(#222, #200)`, `(#251)`, `(#259)`, `(#247)`, `(#244)`;
  plus an earlier `(#258)`-adjacent commit for the follow() extraction). Run
  `git status --short --branch` and `git rev-list --left-right --count main...origin/main`. The live
  Root was restarted onto this code and `cafe doctor` is green. Verification this round: typecheck,
  `npm test` **1231/1231**, `routing:eval` 67/67, `test:release`, `test:claude-plugin` 6/6, web
  check + build; the Web changes were checked in a real browser (1440 and 390 px) against a scratch
  daemon on port 47901, not the user's `~/.cafe`.

- **#258 — `cafe ask --timeout N` never exited (P0).** Root cause is narrower than the ledger said:
  not "reused connection plus redirect:error" as a rule, but an intermittent failure of undici to
  propagate `AbortController.abort()` into `for await (chunk of res.body)` on the daemon's real SSE
  stream (an in-repo reproduction hung only ~1 in 9 runs at 3 s, but every run at 9 s hung).
  - `follow()` moved to `packages/cli/src/follow.ts` with injectable deps and races the reader
    against a stop signal: a timeout or Ctrl-C always settles the promise, cancels on a real timeout
    (never on `--wait-timeout`), and calls `reader.return()` so no socket leaks.
  - The streaming request no longer carries `redirect: "error"` (that option belongs to unary calls).
  - Verified with the real binary: `--timeout 9/15/30` exit at N+0.3 s, print
    "gave up waiting on thread <id> after Ns; it is cancelled now", and the Order is cancelled.
  Tests: `tests/cli-follow.test.ts` (a reader that never yields and ignores the signal, plus the
  registry-address render), `tests/cli-follow-timeout.test.ts` (a real `cafe ask --timeout 2`
  against a scratch daemon).

- **#260 — one wake per delegated child close (P1).** `delegations` is now a `Map` keyed by
  `childThreadId` (bounded at 32, `trimDelegations()`); the delegation wake records the child's
  latest reply and includes it, then removes the child's `asked` entry so the regular path cannot
  wake twice. `cafe_reply({finalResult:true})` resolves the binding by child (explicit
  `reportThreadId`, else the child that just woke us). Tests in `tests/pi-extension.test.ts`: one
  close -> exactly one `triggerTurn` message with `CHILD-RESULT` and the parent IDs; two children
  each wake once with their own body and IDs.

- **#261 — a heartbeat no longer re-delivers an unchanged Thread (P1).** Chosen design (least debt,
  no display change): `ThreadMeta.contentActivityAt` moves only on content events
  (`CONTENT_ACTIVITY_EVENTS` in `daemon.ts`); `lastActivityAt` keeps its "any event" meaning, so Web
  ordering and card time are unchanged. `store.threads` gains `content_activity`
  (+ backfill from `last_activity`, + `threads_channel_content_activity` index);
  `listThreadsInByActivity(..., { content: true })` pages on it; `emitDigests` uses it and advances
  the #132 overflow cursor by it. Test in `tests/observer-digest.test.ts`: an ack-and-heartbeat,
  never-reply worker appears in exactly one digest across several intervals; a real reply still
  arrives later. (Design note: separating the two columns was preferred over making the digest
  cursor a set of seen ids, which would need a new table and a retention policy.)

- **#262 — `cafe doctor` no longer drops daemon checks (P1).** Every `/api/doctor` check is
  forwarded, de-duplicated by name; the more severe one wins, except a local `fail` is never
  softened (it is a fact only this machine can establish) and `root` stays local unless the CLI
  delegated it to the daemon (TLS uplink). Test in `tests/doctor.test.ts` uses a fake daemon that
  reports `config`/`web`/`host-auth` warns.

- **#263 — CA fingerprint backfilled for an upgraded Root (P2).** `bootstrapCa()`'s existing-CA
  branch returns `enroll` when the file has no `security.tls.caFingerprint`, so startup persists it
  exactly like a fresh CA; the permanent "hot change not applied" pending (which `cafe config apply`
  could never clear) is gone. Test in `tests/tls-bootstrap.test.ts` starts a Root with TLS, strips
  the fingerprint, and restarts.

- **#264 — idempotent team remove and `team prune` (P2).** DELETE `/api/teams` on a tombstone returns
  200 `{removed: 0, alreadyRemoved: true}`; `POST /api/teams/prune` and `cafe team prune
  [--dry-run]` clear tombstones with no open Thread in their channel and no rosterOwner pin, and
  report why each kept tombstone was kept. Tests in `tests/teams-api.test.ts`.

- **#222 / #200 — process start and tool capabilities (P1).** `AgentIdentity` gains optional
  `processStartedAt` / `clientVersion` / `toolFeatures`; `CafeClient` fills `processStartedAt` from
  its own process (stable across reconnects, so pi, omp, serve, bridges and MCP are all covered
  without touching call sites); pi declares `PI_TOOL_FEATURES`. `TeamRosterEntry` carries
  `toolFeatures`, `/api/teams` adds `toolFeatures` and `processStartedAt`, and `renderTeamPlaybook`
  names `delegate: true` only when declared (a member that declared capabilities without it gets an
  honest line; an older client that declared nothing keeps today's wording plus "confirm with
  `cafe_ask --help`"). `doctor` / `cafe extension status` judge freshness by `processStartedAt`
  (with `registeredAt` only as a fallback). Tests: `tests/agent-process-start.test.ts`,
  `tests/playbook-capabilities.test.ts`, `tests/team-tool-features.test.ts`.

- **#251 — rounded icon plate and a real touch icon (P3).** `icon.svg` plate is `rx="5"` again; the
  old "alpha 255 at the four corners at 16 px" criterion (#84) was the means, not the goal — the
  white plate already keeps dark strokes legible. `apple-touch-icon` now points at a generated
  180×180 `apple-touch-icon.png` (iOS ignores SVG). Tests updated in `tests/web-icon.test.ts` and
  `tests/web-favicon.test.ts`.

- **#259 — a sidebar member row opens that Agent's conversations (P2).** The row is now an `<a>` to
  `#/?agent=<id>` (keeping the current channel) with an aria-label; the `⋯` trigger keeps its own
  click via `stopPropagation`; right-click / Shift+F10 still open the menu. Test:
  `tests/web-nav-agent-link.test.ts`. Browser-verified on a scratch daemon (clicking dev set the
  route and showed the "参与者：dev" chip).

- **#247 — join block copy and one invite for one address (P2).** `joinCommandsFor()` (pure, in the
  daemon) puts the one-use invite on the FIRST address only; the response reports `inviteOneUse`.
  `joinCopyPlan()` makes the Web copy follow the state (runnable XOR template), names the first
  command as the one with the invite, and marks later commands as needing a fresh invite. Tests:
  `tests/join-commands.test.ts`, `tests/web-join-copy.test.ts`, `tests/settings-token-join.test.ts`.
  Remaining limitation (not fixed, needs an owner decision): the Root still mints ONE invite per
  visit for a list of addresses; a person who picks a non-first address must revisit the page.

- **#244 — one reachability predicate for the list and the answer (P1).** `answerClarification()`
  now accepts the same evidence `clarificationState()` uses: a plain delivery to the asker (or its
  roster successor) proves reachability; a `protectedIdentity` delivery with an `assignmentId` is
  no longer the only accepted form. The owner key remains the authorization. Test in
  `tests/clarification-restart.test.ts` rewrites a live journal to the pre-2026-11-28 shape.

- **Not done, with reasons (deliberate):**
  - **#187 `rootContext`**: I attempted the structured `{rootText, rootThreadId, rootOrderId}` change
    and wrote a third-escalation test, but the OLD code passed that test — I could not construct a
    case where the current code fails (a 639-char summary carried forward was still the root text in
    every chain I built). Per TDD ("no production code without a failing test") the change was
    reverted (`git checkout -- packages/daemon/src/daemon.ts packages/protocol/src/index.ts
    tests/escalate.test.ts`) and nothing of it remains in this batch. What is still true and unproven:
    a chain where the intermediate hop is NOT the creator and has no `parentContext` falls back to
    nothing. A real multi-process/4-hop harness is needed to show the failure before changing it.
  - **#119 channel lifecycle, #154 mirror-Thread cancel**: still need owner design; unchanged.
  - **Real teamlab run** (#176/#197/#230/#127): teamlab is 4 `headless` members, so `cafe team start`
    would launch 4 paid omp processes. Not started; needs the user's separate approval.

- **Ledger retest recommendations (plain text, read-only ledger):**
  - #258 → `cafe ask 'x' --to <a target that will not answer> --timeout 9/15/30`: each must exit
    within N+2 s, non-zero, print "gave up waiting on thread <id> after Ns", and leave the Order
    `cancelled` (not `working`). `--timeout 8` and `--wait-timeout 9` must behave as before.
  - #260 → delegate one child: exactly ONE `cafe-reply` with `triggerTurn: true`, containing the
    child's result text and the parent IDs. Delegate two children: each wakes once with its own IDs.
  - #261 → an observer's log growth with one unchanged `working` Thread should be near zero extra
    digests per interval; the same Thread must not appear in consecutive intervals, but a real reply
    must still arrive.
  - #262 → with a stale Web build or a pending config, `cafe doctor` must show `warn web` / `warn
    config`, not "all checks passed".
  - #263 → an upgraded Root's `cafe daemon status` must not keep reporting
    `security.tls.caFingerprint` pending; `config.yml` gains the fingerprint on first start.
  - #264 → `cafe team remove <already removed>` exits 0 with "was already removed"; `cafe team prune
    --dry-run` lists clearable tombstones and `cafe team prune` clears them.
  - #222 → a member started before the extension file gets a `freshness` warn from `cafe doctor`, and
    `cafe extension status` no longer says nothing after a reconnect.
  - #200 → a member that declares no `delegate` gets a playbook that does not tell it to use
    `delegate: true`.
  - #251 → the browser tab icon is crisp and rounded; iOS "Add to Home Screen" uses the PNG.
  - #259 → clicking a sidebar member row opens that Agent's conversations with a participant chip.
  - #247 → the join block never says both "placeholders" and "runs as-is"; only the first command
    carries the invite.
  - #244 → an old (pre-11-28) clarification whose asker is online is answerable, and its state is
    not stuck in "in progress".
  - Already-fixed, retest only: #244 (above), #249, #255, #132, #208, #242, #232, #244.

### 2026-12-01 — Dogfooding round 42: order intake recovery (#257), connect guards (#256), probe/observer semantics

- **Resume.** This round is on `fix/dogfooding-r42`, merged to `main` at the end of the session (find the
  round by the commit subjects `(#257)`, `(#256)`, `(#230)`, `(#189, #245)`, `(#222, #127)`). Run
  `git status --short --branch` and `git rev-list --left-right --count main...origin/main`. The live Root
  was **restarted** onto this branch's code (`cafe daemon start` → `/api/health` ok).

- **#257 — an Order is claimed only when dispatched (P0, TUI members lost Orders).** Root cause was
  three defects meeting: `drain()` gated only by `isIdle()`; `queue.claim()` fired inside `ack()` (so
  "acked" became "gone, even if the ack failed and even if never injected"); the watchdog only fired
  when `isIdle()` turned true. Fix, spec `docs/specs/v4-16-order-intake-recovery.md` (rev.2 after an
  independent review that corrected rev.1's "reconnect redelivers" claim and found the daemon does
  not dedupe *replies*, only delivery receipts):
  - `OrderHandle.markDispatched?()` (protocol); the client attaches `queue.claim()` to it, not to
    `ack()`. An acked-only row stays recoverable. `open()` clears the in-process dedupe maps.
  - pi/omp call it in `message_end` (proof the injection landed). The watchdog declines at a 4× hard
    ceiling even while the session reports busy, and `release()` stops the heartbeat there.
  - Bridges (`serve`, `barista`, `session-host`) mark at hand-off (no `message_end`).
  - **Daemon change:** a durable target that ACKED is no longer failed on disconnect
    (`daemon.ts` `unregister`), so the acked-only row can be redelivered after a restart; the lease
    still governs it. This is the one place this round touched the daemon beyond `resolveDuty`.
  - `drain()` reports a queued Order in the status line instead of returning silently.
  Tests: `tests/pi-extension.test.ts` (stuck-busy decline, busy-wait status),
  `tests/intake-recovery.test.ts` (acked-only redelivered after restart; dispatched-and-answered not).

- **#256 — `cafe connect` guards.** Refuses on a machine whose `config.mode` is `root` (was silently
  demoting a Root to a daemon pointed at itself), and refuses an un-enrolled machine without
  `--invite` (was writing `mode/root/token` with no leaf, a config that can never connect). Tests in
  `tests/cli.test.ts`; the TLS CA-pin test now uses an enrolled host.

- **#230 — probe honesty for omp.** Added `report_issue` to the omp read-only allowlist (it is
  read-only; without it a real omp 19.1 can never pass and every headless observer stays offline).
  The version gate now compares MAJOR only (a 19.0→19.1 bump no longer fail-closes once the isolation
  probe — which runs first — passed; a new major still does). Tests in `tests/runtime-probe.test.ts`.

- **#189 / #245.** `resolveDuty` returns a distinct `not_in_roster` failure when a duty exists in the
  roster but only an out-of-roster Agent holds it online (was `no_online_barista`, which reads as
  "nobody is online"). A cross-test now pins the observer sentence shared by `renderTeamPlaybook()`
  and `skills/cafe/SKILL.md` (`tests/playbook-skill-consistency.test.ts`).

- **#222 / #127.** `cafe doctor` now flags a Barista registered before the current extension file as
  stale (the status line already showed build time). v4-11 spells out which runs `access` applies to
  (headless pi/omp via the probe; TUI ignored; Bridges unaffected).

- **Verification.** typecheck, `npm test` **1198/1198** (one clean run; a first run showed one
  parallel-load timing flake, the known kind), web check + build, `routing:eval` 67/67, `test:release`,
  `test:claude-plugin` 6/6 — all green.

- **Ledger: already done before this round (verify in code, do not re-do).** #244 (clarification
  `expired` state + `clarification_expired` error + Web `expired` bucket — `clarification-restart.test.ts`,
  `escalate.test.ts`), #249 (loopback token in `/api/settings` + copy button — `settings-token-join.test.ts`),
  #255 (participant filter + `canonicalizeRoute` — `route.ts`), #132 (digest overflow: oldest-batch-first,
  `omittedThreadIds`, forward cursor), #208 (`teamResumeStore`), #242 (transient probe retry),
  #232 (probe echoes binary/version). The external ledger is behind the code on these; retest, don't reimplement.

- **Still open, needs owner or real multi-process (not done this round):**
  - **#119 channel lifecycle** (rename / hide a typo) — Web prototype + approval required (§4).
  - **#200 capability negotiation** (`toolFeatures`/`extensionVersion` at registration) — design decision.
  - **#176/197 the front door reading a child's result before reporting** — the projection and the
    report path exist; what is unproven is a real teamlab run where the front door uses the child's body
    (paid model run, needs approval).
  - **#187 multi-hop escalate across a restart / cross-Host** — single-hop is fixed and journaled; the
    second-hop non-creator summary relies on an in-process 2048-entry cache. A two-daemon harness is
    needed to prove the restart case.
  - **#154 mirror-Thread cancel** — a mirror open Order owned elsewhere still cannot be cancelled here;
    needs an owner-reconciliation design.
  - **#127 read-only for omp** now passes the probe *if* omp's real tool set is exactly the allowlist;
    confirm on the live teamlab (the probe is the gate).
  - **Real teamlab run** (`cafe_teamtest/teamlab`, 4 members) — still not started (paid).

- **Ledger retest recommendations (plain text, read-only ledger):**
  - #257 → retest TUI intake: ack a probe to orch/dev/rev and confirm it is processed (or, if the
    session is stuck busy, declined within ~4× the inject timeout, never a permanent `working`).
  - #256 → `cafe connect` on the Root must refuse; on a fresh machine without `--invite` must refuse.
  - #230 → `cafe team status teamlab` should now bring `mon` online (omp 19.1 `report_issue` allowed).
  - #189 → a duty held only by an out-of-roster online Agent reports `not_in_roster`, not "nobody online".
  - #245 → the SKILL observer paragraph and the runtime playbook stay in sync (a test fails if not).
  - #222 → `cafe doctor` warns when a running Barista predates the extension file.
  - Already-fixed, retest only: #244, #249, #255, #132, #208, #242, #232.

### 2026-12-01 — Dogfooding round 41: delegation continuation, duty visibility, orphan blobs, and the roster-visible set

- **Resume.** This round is on `fix/dogfooding-r41`, merged to `main` and pushed at the end of the
  session (confirm with `git status --short --branch` and `git rev-list --left-right --count
  main...origin/main`). Find the round by the commit subjects `(#117, #115, #176, #119, #186)`,
  `(#200)`, `v4-15 rev.4`, and this handoff commit. The live Root was **restarted** onto this code
  (backup `~/cafe-home-backup-*`; `cafe daemon start` → pid on the current build; `/api/health` ok).
- **#120/#197 — delegation continuation (the P0 multi-step path).** `docs/specs/v4-15-delegation-lifecycle-rev4.md`
  is the approved design (rev.3 was rejected by independent review — it proposed holding the parent
  Order open, which drops the heartbeat and risks an idle-deadline failure, and a child-only wake has
  no `current` to finalize). Implemented in `packages/pi-extension/src/index.ts`: a `delegate:true` ask
  records the parent binding; the child's `order.closed` wakes the session once with the exact parent
  IDs; `cafe_ask({delegate:true, parentThreadId, parentOrderId})` continues against the closed parent
  (authorized by the existing `parentAgentDelivery` branch — **no daemon change**);
  `cafe_reply({finalResult:true})` with no `current` reports via the idempotent explicit path. Test:
  `tests/pi-extension.test.ts` "delegation continuation" — dev→rev→report against one parent, parent
  ends `done`, exactly one wake, refusal without IDs. The live teamlab run (real models) is still an
  acceptance item (paid run; see below).
- **#117 — duty on the default channel.** `resolveDuty` now resolves a roster duty even when the Order
  carries no channel, so `--to developer` (no `--channel`) routes instead of failing as `unknown_team`;
  a `duty@host` miss on a real duty is `unknown_duty`; a name no roster holds and no scope can place
  stays `unknown_team`. **Verified live** after the restart: `cafe ask --notice --to developer` →
  `no_online_barista: nobody holding developer is online`. Test: `tests/team-sessions.test.ts`.
- **#115 — front-door handover names the new door.** `TeamRosterEntry.frontDoor`; one shared
  `describeRosterChange` (pi/omp, serve, bridge) appends "The front door is <name>." Test:
  `tests/orchestrator-handover.test.ts`.
- **#176 — delegation is observable.** `ThreadMeta.delegatedChildren` + `delegationTarget`; a
  front-door Thread reads "delegated to N" vs "finished alone" from a complete child view; the Web
  Thread summary shows it. Test: `tests/cross-turn-task-status.test.ts`.
- **#119 — channel context.** The Thread detail header shows `#channel`; `cafe ask --channel <new>`
  warns that the Order creates the channel, and caller warnings print in plain text (not only `--json`).
  **Still open:** the channel *lifecycle* (rename / hide a typo) needs a Web prototype + owner
  approval before UI work (§4).
- **#186 — orphan attachment blobs.** `doctor` reports blobs no row points at; `cafe artifacts
  report|gc --yes` lists/reclaims them; a staged row whose blob is already gone is dropped. Test:
  `tests/attachments.test.ts`.
- **#200 — stale tool surface.** `cafe team status` labels an online member started before the
  extension mtime as "[stale extension: restart this terminal]". The capability-negotiation half
  (`toolFeatures`/`extensionVersion` on registration + per-capability playbook rendering) is still a
  design decision — not done.
- **#73 / #124 / #128 — documentation, owner decision.** `docs/connector-vs-barista.md` (connector =
  Customer-only; to receive Orders use `CafeClient`/`cafe serve` = A1, or add a barista-connector kind
  = A2) and `docs/specs/v4-13-team-sessions.md` §20 (reviewer dir, who merges, independent
  design/testing, observer-ledger policy). These are guidance; the actual choices are the owner's.
- **Real-environment teamlab.** `/Users/biran/code/skills/orca/cafe_teamtest/teamlab` is a fresh git
  repo with a 4-member roster (`orch/dev/rev/mon`), synced and published on the live Root
  (`cafe team status teamlab` → 0/4 online until started). `RUNBOOK.md` there has the start / exercise
  / stop commands. **Not run:** starting members spends model tokens → needs separate approval.
- **Verification.** Core + Web typecheck, `npm run check --workspace @cafe/web`, `npm run build:web`,
  `routing:eval` 67/67, `npm run test:release`, `npm run test:claude-plugin` (6/6), `cafe doctor` (all
  pass) — all green. Full suite: **~1190 tests**; under full parallel load 1–5 multi-daemon timing
  cases fail and **migrate between runs** (`observer-digest` #109, `runtime-probe`, `team-sessions`
  "projects child work", `collect-all`, `mcp`, `tls-child`, `store-assignment-inbox`); each passes
  repeatedly in isolation (ran the suspects 3×). This is the known parallel-load flake, not a
  regression — use `CAFE_TEST_TIME_SCALE=2` under load or run the file alone.
- **Spec-first + review used.** v4-15 rev.3 was written, independently reviewed, and **rejected**; the
  review's verification (the daemon already authorizes a closed-parent child) became rev.4, which was
  implemented. Record this in any future round that touches delegation.

- **Ledger retest recommendations (plain text, read-only ledger):**
  - #120 / #197 → retest the real teamlab multi-step run (dev→rev→summary); the parent must end `done`, rev must be dispatched, and the front door must see the child body. Remaining acceptance: a **real Pi/OMP model** run (paid).
  - #117 → retest `--to <duty>` with and without `--channel`; a valid duty must not be `unknown_team`.
  - #115 → retest an orchestrator handover; the roster note must say "The front door is <name>".
  - #176 → retest a small team task; the Thread summary must say "delegated to N" or "finished alone".
  - #119 → retest the Thread detail `#channel` badge; keep the channel *lifecycle* open (needs a prototype + approval).
  - #186 → retest `cafe doctor` after deleting a Thread with attachments; `cafe artifacts gc --yes` reclaims.
  - #200 → retest `cafe team status` with a member started before an extension rebuild; it reads stale. Keep the capability-negotiation half open.
  - #73 / #124 / #128 → read the two guidance docs; these need an owner decision, not a code retest.

### 2026-11-30 — Dogfooding round 40: clarification answerability, paging, participant filter, Settings/join/token

- **Resume.** This round is on `fix/dogfooding-r40`, merged to `main` and pushed at the end of the
  session. Confirm with `git status --short --branch`, `git log --oneline -16`, and
  `git rev-list --left-right --count main...origin/main`. The live Root was restarted onto this
  round (see the last bullet of the round-39 note): `finalReplyAtBackfilled` ran on the real
  history after a backup at `~/cafe-home-backup-20261130-2139.tgz`.
- **Specs first, each independently reviewed.** `docs/specs/v4-16-clarification-answerability.md`
  (#244) and `docs/specs/v4-17-conversations-filter.md` (#255/#119) were written, reviewed by a
  separate agent, and corrected where the review found real defects (recorded in each spec's
  "Review outcome" section). `docs/specs/v4-15-delegation-lifecycle.md` was rewritten (rev.2) around
  the existing late-report path instead of holding the Order open; that rev.2 was **rejected** on
  review — see the last bullet.
- **Verification.** On merged `main`: full suite **201 files / 1183 tests, all passed** (`npm test`).
  Core and Web typecheck, `npm run check --workspace @cafe/web`, `npm run build:web`,
  `routing:eval` 67/67, and `npm run test:release` all passed. Known flake: `tests/runtime-probe.test.ts`
  can fail `supported: true` under full parallel load and passes in isolation (the probe is
  timing-bound, #221/#232).
- **#244.** A clarification could never be answered if its parent delivery predated
  `protectedIdentity` (2026-11-28): both the owner gate (`not_owner`) and the attestation gate
  (`assignment_pending`) demanded the protected form. Both now accept the plain delivery to the
  same asker; the owner credential still authorizes the answer and the attestation is still checked
  end to end. The answer Order is now addressed to the asker's **current** instance (a roster
  successor after a restart) — before, it was journaled and then dropped by the delivery guard,
  and the old test only checked HTTP 200. `clarification.state` (awaiting / accepted / expired) is
  derived on every read, so a member that comes back flips expired→awaiting with no repair job. The
  Web keeps an expired clarification out of In progress, gives it its own filter chip, and hides the
  form. Live pushes carry the state and the Web merge preserves it. Tests:
  `tests/clarification-restart.test.ts` (legacy journal, successor delivery actually received, expired
  reason), `tests/web-task-status.test.ts`.
- **#134.** `/api/threads?parent=` now pages by `(created_at, thread_id)` with `hasMore`/`nextCursor`;
  the Web detail page and `cafe thread --children --children-cursor` can reach past the first 200.
  Tests: `tests/thread-paging.test.ts`.
- **#255 / #119.** `#/?agent=<id>` is a shareable participant view (removable `duty · team` chip,
  states when only the loaded window is filtered). Empty hash canonicalises to `#/` on mount with
  `replaceState`. `GET /api/threads?agent=` answers from a `thread_participants` index keyed by
  journal-derived participation (**asked / replied / reported / declined**, not merely routed to);
  history before this release is indexed by a resumable startup backfill. Sidebar page links carry
  the workspace channel. Tests: `tests/web-route-agent.test.ts`, `tests/participant-index.test.ts`.
- **#126.** The rail shows one row per roster (online/total, busy when a member is working) instead of
  every member with its address; conversation participants render as `duty · team`. `cafe ask --to
  <member>` still works — the product rule is "hide the address in the Web, keep direct CLI addressing".
- **#246 / #247 / #249.** Settings is 560px with a section index; health and join are collapsed
  (health auto-opens on a failure); one Close instead of Cancel+Done. On this machine the Root returns
  a **runnable** join command (real token, fresh invite, minted because a loopback caller can already
  read the token); a non-loopback caller gets the template only. The same-machine Web shows and copies
  the real token; another device still gets only the mask. Tests: `tests/settings-token-join.test.ts`,
  `tests/join-hint.test.ts`.
- **#152 / #172.** An interim-only batch of replies is shown without waking a model turn; a final
  reply or decline still wakes exactly one turn. The v4-11 spec now states plainly that an ordinary
  observer digest is displayed without a wake.
- **#123 / #132.** `cafe channel threads <name> --full` returns each Thread's latest answer in full
  (the digest preview is 200 chars; the list clipped at 160). A digest batch with overflow carries
  `omittedThreadIds`. Tests: `tests/observer-digest.test.ts`.
- **#136 / #222 / #253 / #192.** `/icon-<hash>.svg` is served immutably and the HTML link is rewritten
  to it. `cafe extension status` separates "restart the terminal" (TUI members) from "the daemon will
  respawn it" (headless). The sidebar agent row has a real ⋯ menu button instead of a fake click
  target. A duty miss now says the holders are offline instead of a bare `duty developer`.
- **#120 / #197 — spec rewritten and REJECTED; NOT implemented.** `docs/specs/v4-15-delegation-lifecycle.md`
  rev.2 dropped rev.1's "hold the parent Order open" state machine (rev.1's review showed it needs
  active/suspended ownership, wake tokens and journal reconciliation) in favour of subscribing a
  child Order's creator to its child Thread plus the existing late-report path. **The independent
  review of rev.2 rejected it** (recorded in the spec's §7): after `finish()` clears `current`, a
  `cafe-reply` follow-up has no active Order, so `cafe_ask({delegate:true})` — which derives both
  parent IDs from `current` — cannot dispatch the next step; that is the exact round-46 failure.
  rev.2 also over-claimed restart replay (`recover()` skips remote mirrors and there is no
  creator re-subscription today) and its `finalResult` fallback cannot detect a closed Order. A
  rev.3 must hand the continuation the **exact original parent IDs** and a Pi/OMP path to delegate
  against them. The review did verify: creators are already subscribed while connected, cross-Host
  worker delivery reaches them, `acceptAgentFinal` is owner-Host-only and accepts remote finals,
  and `projectTaskStatus` already has a `done` exit after a report. Do not implement before rev.3.
- **Still waiting on a person or environment.** A second physical Host, mixed-version live traffic,
  real Pi/OMP model runs, a real teamlab journey (dev→rev→summary), npm publication, and the v4-15
  rev.2 review verdict. The participant backfill runs once at startup; on a large history confirm
  the log line "indexed participants for N thread(s)" appears and `/api/health` stays healthy.

- **Ledger retest recommendations (plain text, read-only ledger):**
  - #244 → retest: answer an old clarification from 2026-11-27 (legacy journal) on its original Host; it must be accepted and reach the asker. Kill the asker: the card must leave In progress and say it expired.
  - #134 → retest: a parent with >200 linked tasks; `cafe thread <id> --children` must offer the next page and the Web "load more".
  - #255 → retest: `#/?agent=<id>` opens only that agent's conversations; removing the chip clears the URL; `/` becomes `#/`.
  - #126 / #119 → retest: the rail shows one row per team; a Thread participant reads `developer · teamlab`; sidebar page links keep `#channel`.
  - #246 → retest: open Settings at 1920×993; the section index is visible without scrolling; health/join start collapsed.
  - #247 / #249 → retest on the Root: the join command runs as-is; the token is visible and copyable here but masked from another device.
  - #152 / #172 → retest a broadcast: an interim-only reply shows without a new model turn.
  - #123 / #132 → retest an observer: `cafe channel threads <ch> --full` shows the whole answer; a >20 batch names its omitted ids.
  - #136 / #222 / #253 → retest tab icon after a rebuild; `cafe extension status` with a stale TUI; the sidebar ⋯ button.
  - #120 / #197 → keep open; rev.2 is not approved for implementation.


### 2026-11-30 — Dogfooding round 39: join safety, delegation spec, probe/log/digest fixes

- **Resume.** This round is on `fix/dogfooding-r39`, merged to `main` and pushed at the end of the session. Confirm with `git status --short --branch`, `git log --oneline -14`, and `git rev-list --left-right --count main...origin/main`. The external issue ledger was read only.
- **Verification.** Full isolated suite passed **198 files / 1146 tests** (`npm test` exit 0, run without a masking pipe). Core and Web typecheck, `npm run check --workspace @cafe/web`, `npm run build:web`, `routing:eval` 67/67, `npm run test:release`, and `npm run test:claude-plugin` all passed. One `tests/team-sessions.test.ts` case ("projects child work…") timed out once under full parallel load and passed in isolation; treat as a flaky timing case, not a product regression, unless it recurs.
- **#247 / #249 (join flow).** `cafe connect` now rejects `<token>`/`TOKEN`/`<code>`/`CODE` placeholders before any write, so a pasted Web template cannot store a dead token. A Host already enrolled with the same Root reuses its enrollment instead of demanding a fresh one-use invite; a different Root identity is still refused. The Web template uses plain words (a shell would read `<token>` as a redirect), explains which machine to run it on, and where to get the token/code. **Regression fixed:** an over-eager guard briefly refused first-time `--invite` enrollment; a valid invitation must always enroll. A supplied `--ca-fingerprint` is validated against the CA this Host already trusts before it is written (a mismatched pin used to persist and then fail every restart). Tests: `tests/cli.test.ts` (placeholder + already-enrolled + contradicting pin), `tests/web-join.test.ts`.
- **#250.** `order.final-accepted` now renders in `cafe thread` (CLI text view) and in the Pi/OMP extension, so a delegating agent receives the delegated answer instead of only "Order closed". Tests assert exactly-once body and the hidden `awaitingOwner` pair: `tests/cli.test.ts`, `tests/pi-extension.test.ts` (`describeThreadEvent`).
- **#243.** `withChannel` now points Feed and Thread routes at the chosen channel (it previously returned the old hash). Tests: `tests/web-global-channel.test.ts`.
- **#242 / #230.** The read-only probe reuses a Cafe-owned warm `CAFE_PROBE_HOME` (no user credentials; only PATH passes through) — refusing a symlinked HOME/XDG path, since a planted profile would not be isolated — and retries transient `probe_timeout`/`probe_unavailable` with backoff; a confirmed `tool_leak`/`unsupported_runtime` is still final on the first attempt. Tests: `tests/team-worker-permissions.test.ts` (transient-then-pass, symlink refusal).
- **#125.** `WorkerLogFilter` (`packages/daemon/src/proc/logFilter.ts`) reduces the runtime's repeating stream snapshots (`message_update` whole-partial, `tool_execution_update`) to the delta / frame identity before they reach the worker log; stderr, unknown frames, and split trailing lines pass through verbatim. Each stream has its own buffer (an interleaved stderr line cannot splice a half-read stdout frame) and an unterminated frame is capped at 1 MiB. Tests: `tests/worker-log-filter.test.ts`; wired in `supervisor.ts` with flush on close.
- **#245 / #170.** `SKILL.md` now matches the runtime rule: an observer is excluded from normal routing but must answer an explicitly addressed Order. A `.cafe` roster member setting `collect` is now a parse error naming the asker-side `cafe ask --collect` (the field was accepted but never consumed); removed from the v4-11 spec example and the launch hash. Tests: `tests/cafe-file.test.ts`.
- **#154.** Startup recovery now counts open Threads **owned by another Host** (`recoverySkippedMirrors`) and exposes it with `recoveredOpenOrders` on `/api/health`, so a replicated mirror no longer looks like "nothing to recover". Cross-Host reclamation/cancel still needs an owner-reconciliation design. Test: `tests/followup-recovery.test.ts`.
- **#187.** A second-hop escalation now carries a bounded `rootContext` derived only from what the escalating agent was itself shown (its parent's `rootContext`/`parentContext`), and the parent's own body only when this caller created the parent (a per-target variant may have been the only text a delegated escalator received, so the stored body is never forwarded on its behalf); rendered in Pi/OMP and `serve` prompts. Tests: `tests/escalate.test.ts` (removing the change makes it fail). Remaining risk: a single-hop summary for a non-creator relies on an in-process 2048-entry cache; verify across restart and cross-Host.
- **#251.** The Web declares only the scalable SVG icon (`sizes="any"`); the single-size 32×32 `.ico` is no longer declared beside it (a browser could pick the soft raster), and `/favicon.ico` still ships for the implicit fallback (#136). Tests: `tests/web-favicon.test.ts`, `tests/web-icon.test.ts`.
- **#252.** The Teams drawer can remove a stale published roster when every member is offline (confirmed, calls `DELETE /api/teams`, explains it does not delete running members). Removal is scoped to `(host, team, channel)`: the endpoint refuses a remote Host (its owner must remove it) and an ambiguous same-name request, and a channel-scoped call tombstones only that roster. Test coverage: `tests/team-sessions.test.ts` (409 while online, channel scope, remote refusal). A Web interaction test is still worth adding.
- **#253 (partial).** The sidebar agent row no longer shows a navigation-style focus ring/hover promise; it still opens its menu on right-click / Shift+F10. Hiding team members from the rail (#126) remains a product decision.
- **#123 (partial).** Digest entries now carry `lastReplier`/`lastReplyAt`/`lastReplyText` (≤200 chars, `lastReplyTruncated`) and the Pi/OMP digest renders them. The "Pull returns full text" half is still open. Test: `tests/pi-extension.test.ts`.
- **#120 / #197 — spec written, NOT implemented.** `docs/specs/v4-15-delegation-lifecycle.md` proposes an extension-side "hold the parent Order open while a delegated child runs, wake the front door on child close". An independent review (`§9` in the spec) found blocking gaps that must be resolved before any code: active/held state-machine ownership, early-event registration order, real reconnect reconciliation (the client `recentEvents` ring does not fetch missed events), parent-terminal authoritative source, `subthread.closed` ID mismatch and same-Host limitation, the interim-reply/deadline wording (a heartbeat extends the default unicast idle only), strict-timestamp `done` projection, and every final path including `cafe_reply(finalResult:true)`. **Do not implement the draft as-is.** Revise the spec around a bounded continuation state machine, compare with the existing late `order/report` path, and get a second independent review before coding.
- **Still waiting on a person or environment.** **The live Root was NOT restarted onto this revision:** its startup backfills derived `finalReplyAt` metadata into the existing SQLite history (round 38 note), so restarting needs a confirmed backup + live migration first. Run `cafe daemon stop && cafe daemon start` (and re-check `/api/health`) after that. Also pending: physical second Host, mixed-version live traffic, real Pi/OMP model runs, a real teamlab journey (dev→rev→summary), npm publication, and the #120 revised-design review.
- **Ledger retest recommendations (plain text, read-only ledger):**
  - #247 / #249 → retest: paste the Web template unchanged (must fail cleanly, config unchanged), then a real token (enrolls), then re-paste on an already-enrolled Host (reuses enrollment).
  - #250 → retest: a delegating agent must show the delegated final body in `cafe thread` and in its wake.
  - #243 → retest: switching the channel from the sidebar on a Thread/Feed updates both the list and the URL.
  - #242 / #230 → retest on a cold OMP: first probe timeout must retry and reach `running`, and a leak must still stay refused.
  - #125 → retest a long-run worker: log growth is now proportional to deltas, not quadratic.
  - #245 / #170 → retest: an explicitly addressed observer answers; a roster with `collect:` is rejected with the asker-side hint.
  - #154 → retest: `/api/health` `recoverySkippedMirrors`/`recoveredOpenOrders` are non-zero on a mirror host with an owned elsewhere open Order.
  - #187 → retest two-hop escalation carries the original task; verify across restart and cross-Host.
  - #251 → retest at 16px on light/dark tab bars; #252 → retest removing an offline stale team from the Web.
  - #120 / #197 → keep open; the spec is not approved for implementation.

### 2026-11-30 — Dogfooding round 38: result history, reply delivery, and roster recovery

- **Resume.** Check `git status --short --branch`, `git log --oneline -16` and `git rev-list --left-right --count main...origin/main`. Find the round by commit subjects. The external issue ledger was read only.
- **#240 / #241.** The reviewed [result projection spec](../superpowers/specs/2026-11-30-result-projection-correction-design.md) amends the Thread view. Once prior children close, a final-answer follow-up without its own delegated work can show `done`. The earlier Order retains its own result. Known failures/cancellations survive a partial view and partial data cannot prove completion. Startup pages through terminal metadata missing `finalReplyAt`, derives it from the current Order journal and logs unreadable journals without blocking startup. The repair writes SQLite metadata only. `/api/health` reports `finalReplyAtBackfilled`. `cafe thread <id> --order <oid>` shows the selected Order's final replies and reports. Exact results use the same final reply for the displayed timestamp and task projection.
- **#238 / #152.** Non-text events leave the Pi/OMP reply buffer and its timer intact. The regression sends a final reply followed by another target's ack and verifies both answers reach the caller. Terminal handling and `collect: all` are covered by the existing extension suite.
- **#191 / #239.** Init gives Git ignore guidance and `--gitignore` works for a new `.cafe`. Team start/sync warn about tracked rosters. Implicit team status/start/sync can walk past a broken local copy to a readable parent. Doctor gives parse locations and the parent status command. Explicit paths remain strict. When implicit sync finds no readable roster, the daemon scopes its safety check to the nearest recorded owner directory. Retest inside real member worktrees and check that their files stay byte-identical. The live teamlab Git index is an external migration.
- **#188.** The [playbook spec](../superpowers/specs/2026-11-30-team-playbook-delivery-design.md) was narrowed after independent review. Presence now leaves orientation text unchanged. Real role and front-door changes still deliver updated instructions. Roster pushes preserve observer guidance and remove deleted duties. Retest same-session reconnect. Keep partial for compaction reminders and reconnect catch-up after missed structural updates. OMP can discard prepared prompts during retry and can queue messages during streaming.
- **#149 / #232.** Missing legacy provenance evidence now renders as an unverified claim in the Pi/OMP prompt, matching explicit `false`. Retest against mixed builds. The real-Pi test accepts a global npm symlink target and compares the resolved binary and reported major/minor against the probe. Local OMP 19.0.1 read-only `tool_leak(write)` is acknowledged and out of scope for this round.
- **Verification.** Final suite passed 197 files / 1127 tests. Core and Web typecheck, Web build, offline routing eval 67/67, release smoke and Claude plugin checks passed. Chromium captured the synthetic Q&A Feed at 1440 / 1920 / 3440 / 390 CSS px. The local `feed-*.png` files are under `.superpowers/sdd/2026-11-30-result-projection-correction/`. Real team data and the rest of the Round 37 Web journey still need tester acceptance.
- **Rollout.** The live Root was left running because starting this revision can write derived fields to the user's existing SQLite history. Confirm a backup and live migration before restarting onto this revision. A second physical Host, mixed-version live traffic, real Pi/OMP model runs, teamlab including `cafe report`, and npm publication remain external.
- **Ledger retest recommendations and next priorities.**
  - #238 → retest/close after confirming the extension delivers the first answer during later acks. Keep #152 broader wake counts separate.
  - #240 / #241 → retest/close against historic teamlab examples. Compare latest detail, list and snapshot with the historical `--order` result, and check that early-final/late-child still reads `awaiting_report`. First migration should report a positive count when eligible rows exist. Second start should report zero repaired rows.
  - #191 / #239 → retest/close product paths using a tracked roster and a malformed member copy. Keep real teamlab index cleanup separate. #188 remains partial under the revised scope above.
  - #149 / #232 → retest the narrowed claim evidence and Pi version criteria. Shared tokens do not verify an individual Agent identity.
  - #154 → keep partial. Local recovery already paginates past 1,000 Orders. Remote mirror state needs an owner reconciliation design. #187 → next code candidate if the existing parent context budget can carry an authorized root excerpt across a second hop.
  - #125 / #123 / #132 / #134 / #186 → remaining engineering includes worker-log write amplification, observer context and tied digest boundaries, child pagination, and orphan-blob diagnosis. Keep #170 open pending a decision on the unused roster `collect` setting. The larger deferred work listed in round 37 still stands.

### 2026-11-29 — Dogfooding round 37: result exit, progress deadlines, and the approved web batch

- **Resume.** Check `git status --short --branch`, `git log --oneline -22`, and `git rev-list --left-right --count main...origin/main`. This round is **on `fix/dogfooding-r37`** and, per the user's instruction, was merged to `main` and pushed at the end of the session (confirm; if not pushed, the branch is a fast-forward ancestor of `main`).
- **Verification.** Full isolated suite passed **194 files / 1102 tests** (baseline was 164/1030). Core and Web typecheck clean, `routing:eval` 67/67, release smoke 17/17, Claude plugin 6/6, `cafe doctor` all pass. The local Root was restarted on this code (root, TLS on :4778).
- **The core result-exit work is a design change with a spec** — read [`2026-11-29-team-result-exit-design.md`](../superpowers/specs/2026-11-29-team-result-exit-design.md) before touching task status, `order.closed`, or deadlines. The user approved Q1/Q2/Q3 as recommended; §4 "decisions you must not silently undo" has new entries below. **It was independently reviewed twice; Rev 5 of the spec lists the eight blocking findings and their fixes. Read Rev 5 before extending the timestamp rule, `subthread.closed`, or `armDeadline`.**
  - **D1 boundary:** same-Host only. A child that runs on a different Host than its parent is covered by the D2 projection, **not** by a `subthread.closed` event; a cross-Host system event is deferred. Do not let a non-owning Host append to a parent Thread.
  - **D1 (#194):** a linked child Thread's close appends one `subthread.closed` **system event** (no `agentId`, not a reply, not a report, with the child's status/summary/last reply) to the parent Thread — **only when the same Daemon holds the parent** (`parent.from.host === this.host`). A child on another Host is covered by the projection, never by writing to a Thread we do not own. `recordEvent`'s after-close guard now explicitly lets `subthread.closed` through. Deduplicated. CLI + Web render it as a system note.
  - **D2 (#237/#120/#219):** `awaiting_report` has a real exit. `ThreadMeta.finalReplyAt` records the latest final reply; a parent final reply **later than every linked child's `closedAt`** counts as a report (timestamp evidence, never guessed content). `taskReported()` in `packages/protocol/src/index.ts` is the single predicate. A partial child view still never yields `done`. `awaiting_report` is **no longer in the Web "active" bucket**; it gets a "needs report" filter and a "done but unreported" wording. A follow-up keeps the thread-scoped view instead of erasing it.
  - **D3 (#181/#156):** the **default** unicast deadline measures *no progress* since the last ack/heartbeat/reply (`deadline_idle`), with an absolute `deadlineHardMs` cap (6 h, `deadline_hard`). An **explicit** `deadlineMs` stays the caller's absolute bound (`deadline`). A target that never acks is still the **ack** failure, not a deadline. Recovery rebuilds `lastProgressAt` from the journal.
- **Deterministic fixes this round.** #121 (an answering agent may follow up on its own Thread; a fresh Order still excludes its sender), #196 (`loose_team` code + `cafe team sync` hint), #195/#189 (`removeTeam` clears the rosterOwner pin; the conflict names `cafe team relocate`), #205/#192 (offline observer named explicitly is `no_online_barista`, not `unknown_team`), #115/#116 (client re-derives the front door with `isOrchestratorDuty` and re-reads `self.duty`; Web/CLI renderers use the same helper), #165 (`member_already_online` for a second live copy of one roster member; ordinary same-named Agents untouched), #228 (`team_terminal_outdated` when the cwd is right and only the build hash differs), #140 (`inRoster` on `/api/agents` + a "removed from roster" pill), #183 (`memberDirMismatch` marker for a headless member started outside its dir — a diagnostic, not a refusal, because manual starts in a worktree are legitimate and #165 already blocks duplicates), #207/#130 (shared `currentThread`/`currentThreads` projection; `activeOrders` set with cancel fallback), #208 (a clarification stays answerable after the asking member restarts — resolved by roster identity), #222 (extension build time in `cafe extension status`), #202 (`/cafe-team` discovers the roster from the cwd), #106 (doctor `proxy` warning), #186 (doctor reports attachment records with no file; the gc command remains), #125 exposure (`logRotated` on the worker view), #157 (600-heartbeat escalate regression test), #153 (`hiddenHeartbeats` count in `cafe thread` and the Web Thread view), #143 (`cafe threads` marks a Notice), #235 (`CAFE_TEST_TIME_SCALE` scales `waitFor` and `testTimeout` too), #136 (`favicon.ico`).
- **Web (the approved prototype, implemented).** #122 one `<ObserverBadge/>`; #201 a separate `linkedTasks` i18n key + "this is a summary" line; #141 Teams/Agents no longer refetch on any Thread activity; #119 the channel is workspace-wide (`#/channel/<name>/<page>` prefix + a sidebar selector); #126 a team's members are one Agents card; #212 `repliesTruncated`/`repliesOmitted` and an "open for the full answer" marker; #207/#130 current-Thread links; #152 final replies join the coalescing window.
- **Still waiting on a person or environment.** Physical second Host, mixed-version live traffic, real Pi/OMP model runs, a real teamlab journey (including `cafe report` on a real Order), browser acceptance of the Web batch at 1440/1920/3440/390, npm publication, runtime upgrade. `assignment-relay-v1`, `assignment-receipt-v1`, `caller-auth-v1` and `team-roster-ack-v1` stay reserved.
- **Deliberately not done this round (design or external).** Web list virtualization (#33), snapshot paging (#34), a channel lifecycle (hide/rename — #119's second half), capability negotiation for a stale tool surface (#200), `cafe clone/decline` for an agent holding several Orders beyond the interim path (#209's fuller form), the `unreported` status + timer (the user chose the timestamp rule instead), #27 (network update orchestration), #73 (orca as a reverse connector), #124/#128/#176 (roster/observer product decisions), #221/#230 real OMP read-only (external: the probe honestly reports `tool_leak(write)` on omp 19.0.1).
- **Ledger recommendations (plain text, read-only ledger):**
  - Retest → closure: #180, #132, #206, #204, #205, #192, #196, #195, #189, #115, #116, #165, #228, #140, #183, #207, #130, #222, #106, #143, #136, #157, #153, #235. Evidence is the tests named per issue in the commit messages (`git log --oneline f35cef3..HEAD`).
  - #194, #237, #120, #219, #197, #121, #181, #156: the semantics changed; retest against the spec — a child close shows on the parent, a late final reply projects `done`, `awaiting_report` is out of "in progress", an answering agent can follow up, and a heartbeating Barista is not failed on the clock. Keep the real teamlab journey as the remaining acceptance.
  - #125: exposure half only (rotation already shipped); per-token log volume remains.
  - #186: doctor now reports attachment records with no file; an orphan blob with no row and a gc command remain.
  - #202: `/cafe-team` now finds the roster by walking up from the cwd; retest in a member worktree with no CAFE_TEAM_* set.
  - #208, #209, #200: still partial; scope notes are in the issues.
  - #33, #34, #119 (lifecycle), #126 (front-door-only addressing), #186, #221, #230, #27, #73, #124, #128, #176: unchanged this round; the reasons are above.

### 2026-11-29 — Dogfooding round 36: result closure, diagnostics, and a web prototype

- **Resume on `main`.** This round is merged into `main` but **not yet pushed** (see the closing note on the push). Check with `git status --short --branch`, `git log --oneline -16`, and `git rev-list --left-right --count main...origin/main`. Find this round's commits by subject; they are one batch of `fix:`/`feat:`/`test:` commits, not one squashed commit. The branch `fix/dogfooding-r36` is a fast-forward ancestor of `main`; delete it only after confirming the push.
- **Verification.** Full isolated suite passed 164 files / 1030 tests. Core and Web typecheck, `routing:eval` 67/67, release smoke 17/17, and `cafe doctor` all passed. The local Root was restarted on this code (root, TLS on :4778).
- **Result closure for humans and non-extension hosts (#197, #206, #199, #198).** A front door that drives `cafe ask` from bash, or a person, had no way to link a child Order or write a result back, so a team's taskStatus stuck at `awaiting_report`. Now:
  - `cafe ask --delegate --parent-thread <tid> --to <addr>` derives `parentOrderId` from the Thread's current Order and links a child as the human owner; it refuses `--thread`/`--broadcast`/`--escalate` (`--thread` would be a follow-up, not a child).
  - `cafe ask --parent` without `--parent-thread` now warns "provenance only" instead of silently linking nothing (#198).
  - `cafe report <tid> [--order oid] --as <member> "text"` writes the result of a closed human Order via `POST /api/threads/:id/orders/:orderId/report`; MCP `cafe_reply` accepts `reportThreadId` + `reportOrderId` and uses the CLI's `order-owner.key`.
  - `order.reported` gained `source: "agent" | "operator"`; the evidence check accepts an operator/human report without an agent assignment. This was the blocking review finding: without it, a human/operator report is silently dropped on any TLS/multi-Host network.
  - The design and its independent-review corrections are in [`2026-11-29-team-result-closure-design.md`](../superpowers/specs/2026-11-29-team-result-closure-design.md).
- **Task-status projection (#219, #236).** A follow-up after the child work finished used to drop taskStatus entirely; it now keeps it only when the parent Order actually recorded a report, so a merely-latest question never reads `done`. `pendingChildren` is a real count from the same linked-child evidence (integer only on a complete view, excluding unanswered clarifications), replacing the Root's `?? 0`.
- **Read-only runtime (#230, #232).** `probeReadonlyRuntime` runs the isolation probe before the version gate, so a runtime that leaks a write tool is reported as `tool_leak` with the tool names; only a clean isolation on an untested MAJOR.MINOR becomes `unsupported_runtime` (and that message names both binaries). OMP 19.1.x now reads `tool_leak (report_issue)` instead of an opaque version error — still fail-closed, but honest. `ProbeResult` echoes the resolved binary and version; the real-Pi regression pins the first pi outside `node_modules/.bin`, so a shadowing local dep no longer makes it a stable red. Enabling OMP still needs a runtime/flag that removes `report_issue` (external).
- **Deterministic fixes this round.** #227 (hints tick after stop no longer throws "database is not open"; the periodic task is wrapped and gated on `stopped` — the source of the intermittent `Errors 1 error`). #231 (`cafe init --gitignore` on an existing `.cafe` now only appends `.gitignore` and exits 0). #234 (team status shows failed/done Thread counts; `cafe stats` renames its per-agent `failed` to `undelivered` and adds a terminal failed/done column). #159 (a notice closes as soon as its targets are terminal). #117/#116/#192/#205 (unknown_duty reaches the caller, explicit `to:<duty>` reaches an online observer, one `isOrchestratorDuty()` normalization, an offline roster member is `no_online_barista` outside its channel). #166 (`cafe thread <id> --rm` / `DELETE /api/threads/:id`, and `deleteThreads` now cascades search index, sessions, artifacts). #132 (digest covers overflow instead of dropping it). #157 (unknown_parent distinguishes "exists but unreadable" from "missing"). #235 (`CAFE_TEST_TIME_SCALE` scales every FAST timer + heartbeat). #125 (worker logs rotate at the cap instead of going silent). #186 (pull-later gives up after ~2 h). #204 (YAML quoting hint + a test parses the shipped README/SKILL `.cafe` examples). #202/#222 (full `CAFE_TEAM_DIR`+`CAFE_TEAM_MEMBER` hint, no `/reload-plugins`). #149 (an unverified `via` is delivered as a claim). #214 (a guard test fails if any event has no producer and is not on the pending list). #153 (a Thread's default page hides old persisted heartbeats; `--heartbeat` opts in).
- **Web (#167, #126 data layer).** `#/feed/channel/<name>` now selects that channel (was falling back to `#default`); the Teams nav badge counts distinct teams instead of a hard-coded 0. **Visual web changes are prototyped, not applied:** see [`docs/prototypes/web-visual-2026-11-29.html`](../prototypes/web-visual-2026-11-29.html) covering the global channel switcher (#119), team grouping/counts (#126), observer icon (#122), truncation/summary markers (#201/#212), the current-task display (#130/#207), and the broadcast wake cost (#152). §4 requires the person to approve the prototype before UI changes; the data-layer parts already shipped.
- **Still waiting on a person or environment.** Physical second Host, mixed-version live traffic, real Pi/OMP model runs, a real teamlab journey (including `cafe report` on a real Order), browser acceptance of the web prototype, npm publication, and runtime upgrade. The CLI/MCP `report` runs on the Order-owning Host only and shares the `order.reported` shape with agent reports (not visually distinct on every surface yet — documented in the spec's deferred list). `assignment-relay-v1`, `assignment-receipt-v1`, `caller-auth-v1` and `team-roster-ack-v1` stay reserved.
- **Ledger recommendations (plain text, read-only ledger):**
  - #227, #231, #234, #159, #166, #117, #116, #192, #205, #204, #202, #222, #149, #214, #153: recommend retest → closure against the tests in `tests/` named above; none needs a person.
  - #197, #206, #199, #198: the CLI/MCP/human report path and `--delegate` now exist and are covered by `tests/result-closure.test.ts` and the CLI delegate test; retest the real teamlab journey as the remaining acceptance.
  - #219, #236: retest a follow-up after a finished child; expect a kept taskStatus only when the parent reported, and a real `pendingChildren`.
  - #230, #232, #221, #127: omp still fail-closed but now reports `tool_leak` honestly; keep partial until a real read-only omp exists or the person accepts prompt-level enforcement.
  - #119, #126, #122, #201, #212, #130, #207, #152: keep open until the web prototype is approved and implemented.
  - #235: retest the full suite warm; `CAFE_TEST_TIME_SCALE=2` is the escape hatch under load.

### 2026-11-29 — Dogfooding round 35: probe, cancellation, cross-turn status

- **Resume on `main`.** This round is merged and pushed. Check with `git status --short --branch`, `git log --oneline -12`, and `git rev-list --left-right --count main...origin/main`. The branch `fix/dogfooding-r35` is a fast-forward ancestor of `main`; delete it only after confirming the push.
- **#221 — production probe is real now, Pi enabled, OMP still fail-closed.** `scripts/readonly-runtime-probe.mjs` speaks the runtimes' actual RPC (`{"id":1,"type":"get_state"}`) and reads the JSON document the Cafe extension writes at `session_start` under `CAFE_PROBE=1` + `CAFE_PROBE_OUT`. A pass requires the active *and* registered tool sets to equal the version table, with no `bash`/`write`/`edit`/`apply_patch`/`mcp__*`. The fake-write-call criterion is retired because no RPC command invokes a tool directly. The probe gets the worker's exact argv (including `spec.args`), runs in a sanitized `HOME`/`XDG_*` environment with no token or `NODE_OPTIONS`, kills the whole group, caps output and validates the document. One table (`READONLY_RUNTIMES`) drives launch flags, expected tools and the cache digest; the cache also keys probe-script, argv and extension hashes, and a swapped binary discards the result. Unknown read-only binaries are refused rather than launched with the default tool set. `runDaemon` passes `defaultProbeScript()` (packaged `dist/` first, repo `scripts/` for source); the release ships the script and `test:release` asserts it. **Local no-model evidence:** Pi 1.6.0 passes and reports exactly the allowlist; OMP 19.0.1 still registers `write`, so its probe returns `tool_leak` and it stays blocked. Enabling OMP needs a runtime/flag combination that actually removes `write`; the probe will accept it once it does.
- **#139 — parent cancel cascades to linked children.** `daemon.cancel` walks linked child Threads breadth-first and cancels the current open Order of each child this Host owns (live `tracking`, `order.from.host`). Terminal child Threads are still walked so an open grandchild is not orphaned; dedupe is `(threadId, orderId)`, depth-bounded. Children on another Host are reported in `notInThisDaemon` with their Host, never impersonated. Derived events carry `reason: "parent_cancelled"`. A second parent cancel stays `stale_order`; a cancelled parent refuses new linked work and a late clarification answer. A follow-up child is in scope; the parent's own follow-up Orders are not. The cancel handler stays synchronous, so the HTTP route is unchanged. Tests: `tests/cancel-cascade.test.ts`.
- **#219/#220 — delegated work survives a follow-up.** New `projectThreadTaskStatus` keeps `working` while any linked child (any turn) is open and lets the latest turn decide `awaiting_report` vs `done`; `projectTaskStatus` stays exact-Order for `/result?orderId=` and `cafe thread --order`. The daemon uses a thread-scoped, durable-SQLite child query; the never-written restored-status fallback is removed. The Web store now requires a merge source: raw event metadata preserves the last projection, a complete projected response clears it, an incomplete one preserves it or reports `unknown`, and snapshot/detail update the Feed row. A follow-up refreshes the projection. Tests: `tests/cross-turn-task-status.test.ts`, rewritten `tests/web-task-status.test.ts`.
- **Batch A.** #223 has a dedicated `tests/host-event-auth.test.ts` (no assignment → rejected, wrong Host → rejected, unknown assignment → staged). #143: a notice is its own bucket and reads "notice sent" instead of red "no answer received". #188: re-registering with the same playbook no longer re-renders the full team card (roster revision goes to the compact note). #152: interim replies share one 250 ms coalescing window, so a burst wakes at most one turn.
- **#191 — git-tracked `.cafe`.** `cafe init` detects a tracked `.cafe` and prints an explicit next step; it appends to `.gitignore` only with `--gitignore` and never duplicates the entry. Versioning a roster stays a deliberate choice.
- **#216 — operator key recovery.** A 0644 key is tightened to 0600 and logged instead of refusing to start. `cafe operator rotate` replaces the key via loopback `POST /api/operator/rotate`; the old key stops working immediately. `--reset --yes` is the explicit recovery when the key is lost. Host invitations are a separate trust root and stay valid.
- **#190 — failure visibility.** `/api/teams`, `/api/channels` and the Teams page now carry terminal Thread counts by outcome (`failedThreads`, `doneThreads`) from one grouped SQL query.
- **Verification.** The isolated suite passed 157 files / 1005 tests. Core and Web typecheck, the Web build, `routing:eval` 67/67, the release smoke (17 checks, probe script in the tarball), and the Claude plugin (6 tests) all passed. The local daemon was restarted on the new code and `cafe doctor` passes every check.
- **Still waiting on a person or environment.** OMP read-only support needs a runtime that stops registering `write` (or an accepted alternative flag). Physical second Host, mixed-version live traffic, real Pi/OMP model runs, a real teamlab journey, browser acceptance, npm publication, and runtime upgrade remain external. `assignment-relay-v1`, `assignment-receipt-v1`, `caller-auth-v1` and `team-roster-ack-v1` stay reserved.
- **Ledger recommendations (plain text, read-only ledger):**
  - #224, #225: recommend retest → closure; code and tests already on `main` before this round.
  - #221: keep partial. Acceptance is now "active and registered tool sets equal the allowlist"; validate the new clause with the tester.
  - #139: recommend retest → partial/close per the cascade rules above; note the deliberate non-cascade of an earlier turn when the latest follow-up is cancelled.
  - #219, #220: recommend retest → closure with a follow-up-while-child-runs scenario.
  - #223: add the dedicated regression as evidence; keep the physical-Host acceptance.
  - #143, #188, #152, #191, #216, #190: recommend retest; scope notes are in the bullets above.
  - #222: the `--team-dir` guidance for TUI members is correct; the stale advice was for sessions without `CAFE_TEAM_DIR`. Recheck wording rather than closing blind.
  - #202/#206/#204/#161/#144/#180/#207/#167/#226/#172: still recommend tester re-verification against the current code before changing status.

### 2026-11-28 — Host relay, roster and team acceptance checkpoint

- **Resume on `main`.** Verify the fast-forward and push with `git status --short --branch`, `git log --oneline -16`, and `git rev-list --left-right --count main...origin/main`. Read the [Host relay gates design](../superpowers/specs/2026-11-28-host-relay-gates-design.md), [Host relay plan](../superpowers/plans/2026-11-28-host-relay-gates.md), the [TUI compatibility design](../superpowers/specs/2026-11-28-tui-roster-compatibility-design.md), and Task 4 of the [Worker plan](../superpowers/plans/2026-11-27-team-worker-permissions.md).
- **Verification.** Final isolated `npm test` passed 151 files / 970 tests. Core and Web typecheck, `routing:eval` 67/67, offline package smoke 17/17, and the Claude plugin (6 tests, existing timer-typing + icon warnings) passed. Earlier runs found a `direct-links.test.ts` backfill ordering failure, now covered by a deterministic regression. The intermittent `escalate.test.ts` failure did not recur on isolated and baseline runs. Its cause remains unclassified. Real second physical Host, mixed-version live traffic, and real-runtime browser acceptance remain open.
- **#223 — partial.** Owner-only lifecycle events require the canonical Order owner. An early close waits for creation. A close already on Root does not discard exact recipient delivery proof needed to replay an earlier accepted result. Same-machine TLS tests cover two enrolled children working directly during a Root outage and replaying on restart with the owner ahead of the recipient. Strict TLS fixtures negotiate body-free Host and exact Agent readiness before assignment commit and acknowledge private relay requests. A missing Host capability or durable Agent rejects the dispatch. Keep `assignment-relay-v1`, `assignment-receipt-v1` and `caller-auth-v1` reserved. Physical Host and mixed-build setup remain release acceptance.
- **Inbox.** New assignment references preserve owner-issued deadlines across restart. Capacity recovery retires expired receipts and inbox rows together and durably fences reclaimed deadlines against rollback. Local clock skew can still affect availability. Retain pre-upgrade entries without expiry until a migration can obtain authoritative retirement evidence. Owner status and recipient queue admission can race, and compatibility notifications rely on timeout/fallback for transient status failure.
- **#184, #183, #208 — partial (Worker Task 4 local slice).** `cafe team sync` now reconciles managed workers against the last committed local roster: removed members, narrowed permissions, changed launch config, revoked path grants, and invalid rosters all trigger safety-stop before unrelated preflight; new members and intentionally stopped members are not auto-started. A durable `team-sync.json` intent fences a stopped worker group across restart, so restore never resurrects a removed member, old directory, or old access level. `cafe team relocate <old> <new>` moves local ownership atomically, persists a relocation intent before stopping, marks old TUI reservations stale, revokes source grants, and refuses the source path until committed; an interrupted relocation resumes and commits idempotently. Tests: `team-sync-recovery.test.ts` (15 cases), `team-relocate.test.ts` (4 cases). Keep `team-roster-ack-v1` reserved; full Worker reconcile remains open for real-Pi/OMP runtime compatibility preflight-before-stop.
- **Root roster CAS — fixture-gated, not production-enabled.** `packages/daemon/src/daemon.ts` gains `team/rosterState` and `team/rosterAck` RPCs (Root) plus durable Child pending/acknowledged/desired state and byte-identical retry (`syncTeamRosterCas`), all keyed by an authenticated Host ID and a stable per-path `rosterRootId`. The Root fsyncs `teams.json` before acknowledging, treats equal revision+hash as idempotent success, rejects stale base/hash and cross-owner collisions, tombstones renamed rosters atomically, and refuses legacy `team/upsert`/`team/remove` for CAS-managed records. `team-roster-ack-v1` stays out of `CURRENT_FEATURES` and is exposed only via test fixtures (`rosterAckFixture`/`testTeamRosterAckFeature`), so production Child hosts still use the existing `team/upsert` path. Tests: `team-roster-cas.test.ts` (2 cases incl. restart+lost-ack), `team-roster-cas-child.test.ts` (pending/rebase/conflict across reconnect). Open for production enablement: Root-to-Child legacy `team/upsert` replication currently uses older revision guards that can drop a lower CAS revision; mixed-version replica handling must be resolved before advertising the capability in production.

- **#226 — retest for closure.** `init --force` preserves team bytes and gives a copyable `cafe team status --dir ...` command with the team name and member count. Doctor gives the status command for the roster it actually found. Tests cover another target directory, quoted paths and running Doctor from a subdirectory. Keep the original destructive-overwrite fix #203 closed.
- **#132 and #172 — partial.** Digests keep 20 visible Threads and include failed Orders omitted within the bounded 200-entry scan. Pi/OMP keeps the 64-order observation queue, 60-second wake interval and explicit Order priority. Tests cover 100 failures while busy. Broader digest paging, stalled work and real Observer runs are open.
- **#199, #197, #120, #121 and #194 — partial.** A real Chromium browser submitted a team-channel Order to the front door, displayed the linked completed child, opened its detail and showed the final report in the parent. Scripted Agents exercised the protocol without models. Real Pi/OMP delegation and report acceptance, durable report-retry behavior, and standalone CLI/MCP Barista authorization remain open.
- **#208 and #215 — retest.** Scratch CLI processes issued and redeemed an invitation and the Child connected using the pinned Root identity. A managed fixture Agent exited after durable acceptance and before the receipt response, then a separate process resumed the same Agent and executed the queued Order once. Physical and mixed-release acceptance and real-runtime recovery remain open.
- **#221 — partial, rollout blocked.** Pi 1.6.0 and OMP 19.0.1 failed the isolated read-only registry probe. Keep their production launches fail-closed. Runtime upgrade and npm publishing remain blocked by real-runtime, physical second Host and mixed-release verification.

### 2026-11-28 — TUI roster layout and upgrade compatibility

- **#224.** Recommend tester retest. The same roster can reserve its root TUI orchestrator and TUI members in separate nested worktrees. Same-directory and unrelated TUI overlaps, managed writers, other rosters, and new scopes overlapping stale terminal reservations still fail validation. Removing a nested TUI retains its old reservation for explicit release. `tests/supervisor-team.test.ts` and `tests/team-roster.test.ts` cover both member orders, bootstrap from saved roster state, the sync and start endpoints with a real supervisor, TUI registration, and a model-free headless worker fixture. Retest on the actual teamlab roster. Verify real Pi/OMP read-only readiness under #221 separately.
- **#225.** Recommend tester retest. The TUI launch hash ignores legacy `access`. The existing normalized hash stays stable. Tests cover both legacy access values, a live terminal surviving sync and reconnecting, and rejection after changing the configured directory. The previously reported field-bearing hash was produced by a synthetic probe. The original launch-hash reader refused those fields, and the tester recorded no completed sync or causal offline incident on real teamlab. For live retest, add or remove the ignored field for a supported running TUI and confirm continued registration across sync and reconnect.
- **#218.** Recommend retesting start and sync with the preserved roster bytes after #224. Keep real Pi/OMP read-only launch acceptance under #221.
- **Verification.** Final isolated suite passed 145 files and 926 tests. Focused roster checks passed 33 tests, and core typecheck passed. One earlier full run failed `tests/escalate.test.ts` when the remote clarification answer returned a non-success response. The clarification file passed on its own, and both the isolated `main` baseline and the final full run passed. The intermittent failure remains unclassified. (Superseded: see the newer checkpoint above for the final 151-file / 968-test count and the resolved backfill ordering case.)
- Continue the Host Auth relay and replay work and Worker Task 4 below. The [TUI compatibility design](../superpowers/specs/2026-11-28-tui-roster-compatibility-design.md) amends the earlier worker permissions rules. Physical Host, mixed-version, and browser acceptance remain on the rollout checklist.

### 2026-11-28 — Dogfooding upgrade fixes and Team result checkpoint

- **Resume from local `main`.** Use `git status --short --branch`, `git log --oneline -8`, and `git rev-list --left-right --count main...origin/main` to check integration and push status. See the reviewed [upgrade safeguards](../superpowers/specs/2026-11-28-dogfooding-upgrade-safeguards-design.md) and [Team result and observer follow-up](../superpowers/specs/2026-11-28-team-result-observer-followup-design.md) for the behavior shipped in this checkpoint.
- **#223.** New authenticated Agent results require the recorded assignment, target Host, actor and delivery. The receiving daemon supplies the exact assignment for a registered legacy local Agent. Legacy reports can use authenticated delivery evidence. Backfill keeps rejected records at the sender and proceeds with other records. Scratch TLS tests cover legacy local replies, cross-Host report attribution, receipts, and ordinary reply arbitration. Recommend isolated retest and keep mixed-version backfill, pending replay and real two-Host acceptance open. Finish relay capability negotiation, owner-event authority checks and bounded inbox reclamation before rollout.
- **#218 and #203.** Recommend tester retest for closure. Valid legacy TUI `access` fields are ignored in the effective roster. CLI team status identifies terminal-managed permissions and start, sync and Doctor give migration guidance. The YAML stays byte-identical. Standalone `init --force` publishes an exclusive, flushed sibling backup of the original bytes before replacing it and prints the path. Valid roster and malformed file replacement are refused. The parser, CLI and backup regressions cover these paths.
- **#221.** Keep partially resolved. Runtime lookup checks executable files on the daemon PATH, and CLI start reports observed worker state and the failure reason when available. Production Pi/OMP read-only launch stays fail-closed. A packaged, real-runtime probe must verify the effective tool registry and rejection of write access before production can enable it. The release smoke covers the package and an explicitly write-enabled scratch Pi fixture.
- **#199, #197, #120, #121 and #194.** Keep the real Team journey acceptance open. Updated CLI help and playbook direct Agents to registered runtime tools for delegation. Pi/OMP can submit the active human Order's result with `cafe_reply({ finalResult: true, text })`. The tool uses the exact original IDs. Lost reply confirmation is reported as uncertain, and the extension suppresses a duplicate automatic reply. Slow close confirmation can require the existing exact-ID report action. Standalone CLI/MCP Agent delegation and report authority, durable pending reports and real Pi/OMP runs remain open.
- **#172.** Recommend partial progress. Pi/OMP observers coalesce failed Orders present in digests and wake at most once per 60 seconds per session, with explicit Orders taking priority. Regular digest activity stays display-only. Tests cover multiple failures while busy. Failure coverage beyond the digest cap (#132), stalled-work signals, and real observer/runtime acceptance remain open.
- **Remaining engineering.** Worker restart intent, safe roster relocation and Root compare-and-swap acknowledgment are in the [Worker permissions plan](../superpowers/plans/2026-11-27-team-worker-permissions.md), Task 4. Continue #184 there. Keep #183 open for unsupported registration paths and #208 scoped to managed Worker identity. Reserve `caller-auth-v1` and `team-roster-ack-v1`. The external ledger was checked read-only.
- **Verification and rollout.** Isolated full suite passed 145 files and 919 tests, including the final legacy local Agent compatibility case. Core and Web type checks and rules routing 67/67 passed. Offline package smoke passed 17 checks including the Web build. Claude plugin passed six tests with existing timer typing and icon warnings. Runtime rollout still needs the second physical Host, real cross-process invite and receipt checks, mixed-version exercise and browser acceptance. The active daemon and npm distribution stay on their previous release for that validation.

### 2026-11-28 — Authorization, worker and dogfooding checkpoint

- **Resume here.** Start from `main`. The authorization and worker checkpoint and the remaining local branch histories are merged, and the user pushed the integration to `origin/main`. `git rev-list --left-right --count main...origin/main` returned `0 0` before this documentation update. Use `git status --short --branch` and `git log --oneline -8` to check the current state. The four older agent-worktree branches were merged for ancestry because their implementation was already incorporated or superseded. The historical dogfooding handoff was preserved. The user approved a commit per phase.
- **Assignment and results.** Owner-specific payloads and routing variants live in owner-local SQLite, while the shared journal carries assignment metadata and a digest. Live TLS forwarding preserves canonical creation and assignment evidence. The receiving Host persists the assignment before delivery. Missing assignment, delivery and reply evidence stages durably and replays when evidence arrives and at startup. Agent final replies on authenticated assignment paths require an owner-authored final acceptance. The Root and owner converge in the test where the operator commits first and an Agent reply reaches Root first. Secure human clarification answers include the human actor and the exact parent assignment attestation. Keep the Host/Agent assignment capabilities and `caller-auth-v1` reserved pending mixed-version and recovery validation. Read the [Task 4 gap plan](../superpowers/plans/2026-11-28-host-auth-task4-gap-closure.md), [assignment privacy plan](../superpowers/plans/2026-11-28-private-assignment-payload.md), and [owner arbitration plan](../superpowers/plans/2026-11-28-owner-final-result-arbitration.md).
- **Caller transport and state transitions.** CLI/MCP use same-host endpoint discovery and pin the Root CA and Host ID per remote HTTPS connection. Remote cancellation still requires its reserved capability. An `order.replaced` append commits the old closure and the new Order. Recovery repairs lagging metadata and retries an undelivered committed replacement. Tests cover a new target on a previously uninvolved TLS Host. Operator results use `order.overridden`. Conversation shows later replies separately and credits the actual override targets. Further rollout work includes capability checks on every relay hop, bounded assignment inbox retention and complete compatibility checks for projections and old journals.
- **Agent resume and queue.** Managed Pi/OMP and native bridges receive a protected local state path from the supervisor scoped to the worker. A fresh client can reuse the exact Agent ID, report on an earlier Order, and resume a queued assignment after the first receipt response is lost. The recipient confirms assignment status with the owner before returning a receipt and `order.delivered` reflects durable acceptance for the managed path. The queue persists the assignment before requesting a receipt and records that execution has started when the handler acknowledges it. Verify real cross-process recovery and receipt behavior under multi-Host outage, retention and mixed-version scenarios. Local tests model a fresh client and real disk state.
- **Worker scopes and roster.** The supervisor retains configured writer scopes across partial starts, persists process-group retirement scopes, checks identity before signalling, and migrates saved local rosters at startup. TUI registration checks the committed launch configuration and canonical cwd. A stale terminal directory keeps its own reservation until `cafe team release-tui <id> --closed`. `team revoke-path` persists revocation, disconnects relevant registered sessions and requests managed worker shutdown. `team sync` stops workers removed from the roster or no longer authorized and waits before publishing. Work remains on complete worker reconciliation and restart intent, path revalidation during runtime, safe relocation and acknowledged Root roster CAS. Keep `team-roster-ack-v1` reserved. Real Pi 1.6.0 and OMP 19.0.1 tool isolation did not meet the reviewed probe requirements. Keep their production read-only launch paths fail-closed.
- **User-facing dogfooding changes.** `cafe team status <team>` and `--all` read published teams without a local roster directory. `--host` and `--channel` narrow same-name matches. Legacy child certificates retain local service and `cafe doctor` gives both steps for invited enrollment. The bilingual README files cover the new commands and migration. Feed creation-time pagination uses `(createdAt, threadId)` across the snapshot and subsequent pages. `/api/threads?before=<timestamp>` retains its timestamp-only semantics. Child listing still has its separate pagination gap.
- **Running tests in Claude Code.** The user approved `Bash(npm test)` in the ignored Cafe-local `.claude/settings.local.json`. `npm test` calls the installed Vitest using a fresh scratch `CAFE_HOME`, unreachable loopback default, discovery off, no inherited Cafe token and a scratch attachments directory. `npm test -- <filters>` can trigger a separate Auto Mode decision. The RTK hook rewrites direct `npx vitest` invocations. The dedicated entry point was used for full suite verification and leaves the scratch directory available for troubleshooting.
- **Ledger recommendations for the tester.** The external ledger has 84 open entries and was reviewed read-only. Recheck #158, #203, #210, #211 and #213 for closure of the original symptoms. Recheck #217 for closure with the CLI test for named, offline, missing and same-name teams. Recheck the activity window in #185 and the Feed cursor case in #134 for closure. Keep #134 child paging as a separate open item. Split the fixed zero-target follow-up case from broader #212 result consistency. #215 now has an automated old-certificate migration and Doctor test. Retain the real old-child upgrade acceptance check. #183 and #184 have targeted TUI binding and sync-stop coverage. Keep full runtime and reconciliation acceptance visible. #208 can narrow to tested and supported managed-worker restart scope. Retain #197 for the complete user-result reporting journey and #216 for operator-key recovery.
- **Verification and remaining access.** Final isolated `npm test` exited zero. The recorded run before the last receipt and Feed regressions covered 145 files and 909 tests. Core and Web type checks passed. Rules routing passed 67/67. Offline package smoke and the embedded Web build passed in scratch after the managed-receipt implementation. Auto Mode denied the package-smoke rerun after the last receipt changes because `test:release` is outside the exact permission for `npm test`. The plugin suite was left for the release check.
- **Next work.** Follow the [worker permissions plan](../superpowers/plans/2026-11-27-team-worker-permissions.md) for full worker reconciliation and relocation, then complete Root roster acknowledgements. Verify relay negotiation and bounded inbox reclamation against the [assignment privacy design](../superpowers/specs/2026-11-28-assignment-privacy-and-authority-design.md). Validate cross-process invitation and receipt replay, a physical second Host, mixed-version traffic and browser behavior in the appropriate environments before rollout. The Git push completed source integration. Runtime rollout and npm publication remain pending, and the workspace daemon was left on its previous release during these protocol changes.
- **Suggested skills.** Use `superpowers:systematic-debugging` to investigate regressions, `superpowers:test-driven-development` for fixes, and `superpowers:verification-before-completion` for release checks. Use `issuemd` to inspect the external dogfooding ledger and prepare recommendations for the tester.


### Follow-up UX and worker checkpoint

- Continue on `fix/cafe-onboarding-authorization-2026-11-27`. Check `git status --short --branch`, `git log --oneline -8`, and the local and remote `main` refs. The local `main` fast-forward includes the narrow `.claude/worktrees/` and `.claude/settings.local.json` ignores. It leaves tracked `.cafe` and the worktrees intact. The user authorized pushing `origin/main` after all planned work is complete. That condition is still open.
- `team stop` identifies the recorded roster directory through a live symlink and can stop workers with the recorded path after `.cafe` disappears. Both team and standalone managed writers check canonical paths and filesystem ancestry. The live supervisor holds a retiring writer's scope while the process group exists and revalidates identity on relaunch. Durable reservations, TUI binding and release, grant revocation, `team sync`/relocation, and Root CAS acknowledgements are still open. Standalone readiness matches the worker cwd. Binding readiness to an exact launched Agent remains open.
- The [follow-up outcome spec](../superpowers/specs/2026-11-27-conversation-followup-outcomes-design.md) and [plan](../superpowers/plans/2026-11-27-conversation-followup-outcomes.md) cover #211/#212. The Feed and search preserve the last eligible answer when a later follow-up had no target. The historical preview derives from pre-close finals in journal append order and is separate from exact-Order status. Legacy data uses bounded background recovery. See `followup-outcome.test.ts`, `followup-outcome-recovery.test.ts`, and `web-followup-outcome.test.ts` for coverage.
- The [Team result journey spec](../superpowers/specs/2026-11-27-team-result-journey-design.md) and [plan](../superpowers/plans/2026-11-27-team-result-journey.md) were independently reviewed. CLI/MCP receipt copy and runtime guidance were corrected. An accepted clarification can contribute to the exact parent Order's progress and awaiting-report state. A scratch integration covers reporting after same-process reconnect, a denied namesake, and an idempotent retry. Cross-process resume proof and completed authenticated cross-Host acceptance still depend on Host Auth Task 4. Additional fixes cover `/cafe-team` start guidance (#202), `init --force` help (#203), and encrypted-port troubleshooting (#158).
- Host Auth Task 3 now has isolated tests for the same Root identity at a changed endpoint and a legacy-style handshake missing the capability. Task 4 still needs the exact assignment/receipt path, durable Agent identity and queue, pending replay, event authorization and clarification attestation. An owner-only journal prototype was withdrawn after review found that linked detail could export its payload and recovery could bypass it. In the next implementation, audit journal export and recovery together with relay. Task 5 remote pinned TLS selection and Task 6 atomic replacement/override remain open. Keep `caller-auth-v1` and `team-roster-ack-v1` reserved.
- Real isolated runtime checks used Pi 1.6.0 and OMP 19.0.1 with no model calls. Pi's effective list matched the allowlist. OMP's list included unexpected write tools with the proposed flags. Neither RPC dispatcher exposed direct tool invocation for proving the fake write request was rejected. The managed Pi launcher hash alone does not bind the loaded payload. Keep both production paths fail-closed until the runtime and payload checks meet the worker plan.
- Verification used a fresh OS scratch `CAFE_HOME`, unreachable default loopback address, discovery disabled, and `CAFE_TOKEN` unset. The checkpoint passed 144 files / 884 tests, core and Web type checks, rules routing 67/67, offline package smoke 17/17 including Web build, and Claude plugin 6/6 with validation warnings. The workspace Root was restarted with `cafe daemon stop` and `cafe daemon start`. `cafe doctor` passed all checks. Legacy follow-up projections appear on a fresh Feed load or search request after backfill. Browser interaction was not tested. Real cross-process invitation, second physical Host, mixed-version traffic, and npm publishing remain external acceptance items.

### 2026-11-27 — Safe onboarding and mutual TLS implementation in progress

- Work is on `fix/cafe-onboarding-authorization-2026-11-27`. Check `git status --short --branch` and `git log --oneline --decorate -8`. The owner authorized a push to `origin/main` after the planned work is complete. Keep incomplete work on its local branch. `main` is the earlier enrollment baseline. Read the [Host and caller authorization plan](../superpowers/plans/2026-11-27-host-and-caller-authorization.md) and its [reviewed design](../superpowers/specs/2026-11-27-host-and-caller-authorization-design.md).
- First-use fixes are in the local branch. `cafe init --force` preserves team and malformed files, validates its generated YAML before replacing standalone files, and Doctor advises in-place repair. CLI and Web Root hints include a one-use invitation and favor the reachable TLS listener. The three starter `.cafe` examples parse as YAML. `.vitest/` is ignored.
- Host authorization Task 3 implementation covers the shared TLS listener, certificate-free UI and Agent connections, authenticated inbound/outbound Host links, Root-pinned ID, Root binding refresh, and closing connected peer links when a binding changes. CLI enrollment persists exact retry inputs and adopts the assigned slug. Child startup preserves the enrolled key during temporary local TLS fallback. Address pins are legacy configuration. Complete the Task 3 acceptance checks before marking its plan checkboxes done, especially old-version behavior, real re-key, and routing to an address that changes without changing Root ID.
- Task 4 started. New events carry the issuing Host ID on enrolled transport, and Agent events carry actor identity. Authenticated ingress checks source Host and backfill sends locally authored events. The Store now supports recipient assignment and receipt persistence and exact assignment lookup. The 5,000-entry inbox limit fails closed, with retirement/reclamation still to be designed. Relay, durable Agent queues, pending replay, assignment-level authority and human clarification attestations still need end-to-end wiring.
- Task 5 now has authenticated HTTP caller principals, per-caller idempotency, unverified provenance labels, an operator credential gate, MCP opt-in and stable MCP ownership, and local connector provisioning/revocation. CLI support for automatically discovering a remote pinned Root TLS endpoint is still pending. Task 6 has exact owner/operator/connector cancellation and exact operator request IDs. Replacement routes and rechecks the current Order before closing it, but still needs the single durable `order.replaced` transition and recovery. Operator overrides still use a labeled legacy event and need the dedicated transition plus late-event arbitration. `caller-auth-v1` and `team-roster-ack-v1` remain reserved and unadvertised.
- Team Worker Permissions has local path grants, operator-only `team trust-path` and `team paths`, canonical validation before roster publication and headless launch/restore, and overlap checks for write-enabled members in one launch and against active writers. Pi/OMP allowlist flags and the test probe adapter exist. The production probe stays fail-closed until the real Pi 1.6.0 / OMP 19.0.1 isolation test proves the effective tool registry and fake MCP write rejection. Finish durable reservations across partial starts and stopped members, TUI launch binding, safe grant revocation, and sync reconciliation with Root acknowledgements. Read the [worker permissions plan](../superpowers/plans/2026-11-27-team-worker-permissions.md) and [design](../superpowers/specs/2026-11-27-team-worker-permissions-design.md).
- Verification on the integrated checkpoint passed in an isolated OS scratch directory: 141 test files / 846 tests, core and Web TypeScript checks, Web production build, and rules routing eval 67/67. The fixture run used an unreachable default loopback daemon address, disabled discovery, and left `CAFE_TOKEN` unset. Scratch under the repo inherits its tracked `.cafe` and invalidates missing-identity tests. Offline package build, pack, install and 17 smoke checks passed with explicit `--write` in the disposable Pi startup fixture. This exercises packaged extension loading. Real read-only tool isolation still needs its own acceptance test. The Claude plugin passed 6 tests and validation reported the existing timer typings and missing icon warnings.
- No live enrollment, live daemon restart, or external ledger update. Physical second-Host enrollment, mixed-version traffic, and npm publishing remain pending. One MCP fixture run may have created `~/.cafe/mcp-owner.key` before its CAFE_HOME was isolated. The file was left intact and its contents were not inspected. Version is 0.2.0.

### 2026-11-27 (later) — Host identity enrollment and caller authorization, in progress

- **Read first.** [Host and caller authorization design](../superpowers/specs/2026-11-27-host-and-caller-authorization-design.md) and its [plan](../superpowers/plans/2026-11-27-host-and-caller-authorization.md); [team worker permissions design](../superpowers/specs/2026-11-27-team-worker-permissions-design.md) and its [plan](../superpowers/plans/2026-11-27-team-worker-permissions.md). Both designs passed repeated independent builder checks and multiple rounds of security review; the latest review rounds are reflected in the documents.
- **Done and pushed this session** (tasks 1–2 of the authorization plan): protocol primitives (`HostIdentity`, `EventActor`, `eventHostId`/`actor`, `OrderAssignment`, `assignmentId` on agent events, `order.assigned`/`order.replaced`/`order.overridden`, `parentOwnerAttestation`, `replaceOrderId`, `TargetState` including `overridden`, feature flags `host-auth-v1`/`caller-auth-v1`/`team-roster-ack-v1`); durable pending-event journal and replacement indexing under both Order IDs; Store tables for Host identities, Host invites, invite redemptions (with supersession tombstone) and caller principals; dual-use Host certificates with a `spiffe://cafe/host/<hostId>` URI SAN; Root-assigned Host identity persisted at startup; `/api/host/invites` (loopback + local `operator.key` only) and invite redemption at `/api/tls/leaf` (TLS + token + one-use invite, idempotent by invite/requestId/SPKI/SAN hash, replacement compare-and-swap, superseded tombstone); renewal by signed key-possession challenge (`/api/tls/challenge` → signed nonce → `/api/tls/leaf`), so an expired leaf renews without a new invite; children without an invite stay local-only instead of silently joining; `/api/tls` and `/api/health` expose `hostId`/`rootHostId`; `cafe host invite` and `cafe connect --invite` CLI.
- **Verification:** `npm run typecheck` passed; full `npm test` passed (136 files / 808 tests). The TLS suites were rewritten from the pre-invite "child auto-joins" contract to invited enrollment (`tests/tls-bootstrap|join|peer-pin|accept|addresses|multi-address|child`), matching the spec's fail-closed rule.
- **Unverified / blocked here:** the cross-process CLI path (`cafe host invite` → `cafe connect --invite`) has no automated test in this session: the sandbox auto-reviewer refuses a spawned process that sends an invite/token to a live Root (treated as data exfiltration). `tests/connect-host-invite.test.ts` was written and then removed for that reason; verify manually on a real machine (see the plan's Task 2). The daemon-side invite/redemption/renewal path is covered by `tests/tls-host-enrollment.test.ts` and `tests/host-invite-store.test.ts`.
- **What remains of the authorization plan:** Task 3 (mutual TLS admission: optional client cert on the shared listener, binding `initialize.kind=daemon|peer` to the certificate hostId/SPKI, outbound pinning to `rootHostId`, handler binding only after verification), Task 4 (durable `order.assigned` before relay, recipient inbox/Agent receipt replay, type-specific event authority, Root pending-event staging and source-only backfill, owner-authored clarification attestation), Task 5 (owner/connector first-use credentials, operator credential on `replyAs`, caller-scoped idempotency, HTTP provenance/`provenanceVerified`), Task 6 (exact `orderId` cancel, `replaceOrderId` with one durable `order.replaced` transition, `order.overridden` with serialized target transitions, CLI/Web/MCP wiring), Task 7 (verification + docs). Do not expect `cancel`/`replyAs`/idempotency authorization to hold until tasks 5–6 land: today's code still accepts them as before.
- **Not started:** the whole team-worker-permissions plan (read-only Pi/OMP allowlists + binary-hash probe, path grants, write-scope reservations, TUI launch hash, sync reconciliation, Root roster ack) and the CLI's truthful `done` vs `working` output fix.
- **Rulings made** (also in the plan ledger): `stagePendingEvent` keys the missing authority as `{kind, id}`; Host/invite/caller persistence stays in Task 1; tests assert the new fail-closed contract for uninvited children; renewal is key-possession, not invite-based.
- **External blockers unchanged:** no real second physical Host, no mixed-version network trial, no npm publish, external issue ledger untouched. Package version still 0.2.0.

### 2026-11-27 — 补报读路径与 dogfooding 回归（历史记录）

- **接手。** 用 `git status --short --branch`、`git log --oneline -6` 和 `git rev-list --left-right --count main...origin/main` 核对代码、交接提交和推送状态。下节的任务生命周期批次已上 `main`。本轮沿用其设计与计划，新增的是已知缺陷的回归修复。
- **补报。** CLI JSON 的 `reports` 与直接 `replies` 分列，CLI 文本和 MCP `cafe_wait` 显示 `result report`。选定 Order 的 SSE 仍在该轮终态关闭，随后通过 `/api/threads/:id/result?orderId=…` 读取已经落地的补报和该 Order 的任务状态。等补报的人在前门提交之后可以再次读取。`cafe wait <threadId> --order <orderId>` 支持旧轮次，错误的 Order 返回 404。Root 与请求者 Host 的同步沿用已有的 `thread/reports`，有效范围以精确 Order 为准。旧 daemon 的 CLI 回退读取最新 Thread 状态。
- **搜索。** `order.reported` 可走 FTS 和短查询回退。同一 Thread 即使已有旧索引，也会在升级时补扫一次。回填按旧到新，每次启动最多处理 4,000 条 Thread，完成标记持久化，更多记录会在后续启动继续处理。
- **体验。** #118 支持 `cafe thread show <id>`。#146 历史有更早事件时给出可直接运行的 `--before <eventId>` 命令。#133/#134/#185 的频道路径使用 `(last_activity, thread_id)` 游标与 `limit + 1`，同毫秒边界不漏项，子 Thread 和通用列表游标仍是独立范围。#135 频道活跃度取最后活动。#150 Pi/omp 无正文时发 operational decline。#115 更新客户端前门名称与 playbook 并拒绝陈旧名册版本，已运行进程热切换自己的职责和 Claude 会话内的提示刷新仍待验证。
- **心跳与追问。** #153 心跳续租，仍可通过协议与全局实时事件观察。新的心跳跳过 JSONL 和逐 Thread SSE，保留落盘游标的重放语义。旧 JSONL 与其中的游标继续可读。#155 追问向前读取最近 12 条问题与最终答复，心跳不占条数。#129 daemon、Pi/omp 和 `cafe serve` 共用 1,500 字符的首尾节选，标示截断并保留结论。极长的旧日志仍可能需要同步扫描。#131 列表标明创建时间或该轮关闭时间。
- **台账判断。** 外部 dogfooding 台账是独立工作区资料，本轮只读。#111、#120/#121/#194、#147/#148、#154/#156/#162/#181 的修复证据见历史节与测试。建议按实现、跨 Host 验证和实际用户判据分开确认。#160 的 `cafe connect` 地址用于发现 TLS 端口和公开 CA，HTTPS Web 地址用途不同。仅开放 TLS 端口的部署及说明可单独核验。
- **仍需处理。** Release 门槛包括跨 Host 独立身份、#137 cancel/replace 归属、#138 HTTP `replyAs` 调用者认证、#149 HTTP 订单来源、#180 幂等调用方作用域。#182 的 JSON 上限已落地，请求超过 1 MiB 返回 413，附件继续走上传路径。下一批优先统一 CLI、Web、MCP、连接器和 relay 的身份及兼容交互，先做 spec 的独立 builder review，再写 plan。团队目录与权限 #127/#144/#161/#183/#184，以及 #139 级联取消和 #176 派单预期仍待设计或实现。
- **验证。** 最终代码通过全量 Vitest（131 文件、786 项）、TypeScript、Web check/build、routing 67/67、隔离打包冒烟 17/17。Claude 插件测试通过 6/6，校验仍有既有的 `setTimeout` 类型环境与缺图标警告。独立审阅覆盖补报、分页、请求体、心跳回放和历史截断，已处理发现的行为回归。
- **运行与环境。** 工作区本机 Root 使用 0.2.0，最终代码已 stop/start，`cafe doctor` 全绿。第二物理 Host、混合版本实网与 npm 发布仍待 operator。`.vitest/` 保留为未跟踪目录，首轮 RTK 默认 reporter 更新了其中的 JSON，后续走 `rtk proxy` 与隔离的附件路径。


### 2026-11-27 — Order reports and conversation history

- Start with `git status --short --branch` and `git log --oneline -6`. The [lifecycle design](../superpowers/specs/2026-11-26-task-lifecycle-and-event-auth-design.md) and [implementation plan](../superpowers/plans/2026-11-26-task-lifecycle-and-event-auth.md) explain the Order and task contracts.
- `cafe wait <threadId> --order <orderId>` reads status for the selected historical Order. CLI JSON includes completed result reports in `reports`. CLI text and MCP `cafe_wait` show the report text. The Order stream ends at the terminal event. A subsequent wait can read reports that arrived afterward.
- Reports are searchable through FTS and the short-query fallback. A bounded upgrade scan indexes older reports in batches. The scan handles up to 4,000 Threads per startup and records progress.
- Thread history can page backward by event ID. Channel activity pages use `(last_activity, thread_id)` to preserve entries with matching timestamps. Thread listings label creation and closure times. Follow-up excerpts retain the start and end of long messages. Heartbeats still renew leases and appear on live feeds. The resumable Thread stream sends journaled events and can replay legacy heartbeat entries.
- JSON request bodies are limited to 1 MiB. Large content can use the artifact upload route. Pi and omp send an operational decline when a run produces no answer. The protocol client refreshes the team front door from roster updates and ignores stale revisions.
- Verification for this batch passed across 131 test files and 786 tests, TypeScript, Web check/build, routing evaluation (67/67), package smoke (17/17), and Claude plugin tests (6/6). The local workspace Root passed `cafe doctor` after restart.
- Before release, continue the authorization work described in the lifecycle design. Review the caller identity spec independently before writing its implementation plan. Physical second-Host and mixed-version deployment tests remain pending. The package version is still 0.2.0.

### 2026-11-27 — 任务生命周期与事件授权（历史记录，已合入 main）

- **接手入口。** 设计 [task lifecycle and event auth](../superpowers/specs/2026-11-26-task-lifecycle-and-event-auth-design.md)（经独立 builder check 两轮，“nothing important left”），计划 [implementation plan](../superpowers/plans/2026-11-26-task-lifecycle-and-event-auth.md)，逐任务记录在 `.superpowers/sdd/2026-11-26-task-lifecycle-and-event-auth/progress.md`（该目录被 git 忽略，仅本地）。用 `git status --short --branch`、`git log --oneline -5` 核对现场；`.vitest/` 是既有未跟踪目录，本轮未触碰，测试统一用隔离的 `--attachmentsDir`。这批提交已经合入并推送。以本节上方的最新记录为准。
- **任务时限（#181/#156/#154）。** unicast 默认硬上限从 10 分钟改为 2 小时；ack/heartbeat 仍按 lease 判“没进展”；`deadlineMs` 必须是 1–2147483647 的整数，否则 `bad_request`；硬期限按 `createdAt + deadlineMs` 绝对时刻执行，路由耗时会消耗同一期限，到期前不再投递；恢复沿用同一绝对时刻。`recover()` 改为 `(createdAt, threadId)` keyset 分页直到空页，不再只恢复最近 1000 个 open Thread。
- **串行容量。** 单个 Cafe 会话固定只启动一个 worker，`.cafe` 配 `concurrency > 1` 时 `barista start` 打印一条 warning；pi/omp 扩展与 codex/claude bridge 注册时一律报 `concurrency: 1`。真正的并行需要不同的成员身份和目录（#144 的共享目录问题仍单列）。
- **父任务状态。** `ThreadMeta` 新增可选 `reportedOrderId`（由 `order.reported` 事件写入的唯一索引值）与派生的 `taskStatus`（`working` / `awaiting_report` / `done` / `failed` / `cancelled` / `unknown`）。父 Order 自己的 `status` 与直接回复数不变。判定只使用与该 `parentOrderId` 精确匹配、且经投递或人类所有者证明的子 Thread；澄清子 Thread 不计入。Root 用本地全量子项索引；非 Root 列表用一条批量 `thread/task-statuses` 请求取 Root 结果，Root 不可用时只对本地已知的关联工作标 `unknown`（普通会话不因此变成 unknown）。详情页可单独向 Root 取完整视图。子 Thread 也可以是父（嵌套委派），详情对任何发单在本机的 Thread 都投影。
- **授权边界。** 协议的 ack/heartbeat/reply/decline 先核对 `AgentRecord` 对端身份，再按精确 `(orderId, threadId, agentId, host)` 的持久化 `order.delivered` 记录放行；非 target 返回 `not_a_target`。Order 结束后只保留“已投递 target 的最终回复（审计）”和 `order.reported`，其余迟到 ack/heartbeat/decline 丢弃；仍 open 时，已失败 target 的迟到最终回复可恢复该 target，迟到 decline 不再触发下一个 fallback。`AgentRecord.activeOrderId` 与 `activeThreadId` 成对，旧 Order 的迟到答复不能清掉同一 Thread 的新任务。`parentThreadId` 必须对应真实 parent Order；父子链接需要已注册 peer 的实际投递证明，或原人类 Order 的所有权凭据（CLI）；链接一经建立不可在后续 turn 改挂，未链接的 Thread 不能事后补挂；越权 follow-up（含 `replace`）在取消任何 Order 之前就被拒绝；escalate 同样要求已注册 peer 的真实投递证明。agentId 续用需要匹配的 resume proof（本机从未记录 proof 时要求本次提供 proof，裸声明不再继承投递权限）。
- **操作员代答。** HTTP `replyAs`（`cafe reply`/MCP `cafe_reply`）标记为 `source: "operator"`，CLI、MCP wait、Web 详情/Feed/Live 与 pi 事件流都显示为“operator override”，且不计入 Barista 路由统计；daemon 传给后续 agent 的历史里也显式标注。它仍不是经过认证的 Barista 身份。
- **验证。** 最终全量 `vitest run` **129 文件 / 770 项**（修复后最后一轮见下方“仍待你本人”的前提）；`tsc`、Web check/build（56 modules / 388 kB）、`routing:eval` 67/67、隔离打包冒烟 17/17 通过。Claude 插件 validate 通过，但 `claude plugin test` 被本进程的 rollout 开关挡住（提示需另启带网络的 claude 刷新），未执行；这是环境限制，不是代码失败。
- **独立复核已处理。** 三类 reviewer（整枝、安全、React）发现并已修复：`order.reported` 被 closed-guard 丢弃的 Critical；子项展示分页把完整视图说成完成；Leaf 在 Root 断线/未同步时的状态优先；搜索结果的 taskStatus；嵌套委派被跳过；Feed 用分页行覆盖权威状态并丢失 operator 归属；operator 来源在 MCP/CLI JSON/Pi/历史中丢失；未授权 `replace` 先取消再拒绝；escalate 绕过投递证明；跨 Host 迟到 decline 触发 fallback；远端迟到最终回复进入 follow-up 路由候选；拉取附件期间对端断开仍写 `order.delivered`；`--wait-timeout` 超 Node 上限。React 专项 reviewer 的独立派遣被自动审查拒绝一次，后由整枝复核覆盖 UI。
- **Deferred minor（未修，记录在案）：** 会话页 header/rail 仍显示最近 Order 结果，与正文“Task status: …”并存（已加前缀和常驻 live region）；`restoredTaskStatuses` 只在内存，重启后 Leaf 脱离 Root 时可能退回本地视角；结束后到达的迟到最终回复仍会进 agent 回答统计（只做了路由候选过滤）；`localTaskChildren` 上限 10,001 行，超过即按 partial 处理；`cafe ask --timeout` 超过 Node 上限的旧行为未改。
- **发布阻塞（未变）。** 共享 token + 自报 Host 的跨 Host 身份仍未迁移；HTTP `replyAs` 调用者认证、cancel 归属、幂等键作用域、普通 HTTP 订单的 `origin`/`via` 自报、JSON 请求体上限未在本批处理。真实第二物理 Host、混合版本实网、生产 Root 重启、npm 发布仍由 operator 决定。外部 issue 台账本轮未改。
- **仍需你本人：** 审核上面的行为变化；决定是否在本机 `cafe daemon stop/start` 让新代码生效（本 session 已按既有偏好重启并跑 `cafe doctor`，见本轮结束语）；发版；真实第二 Host dogfood；在带网络的 claude 进程里重跑 `npm run test:claude-plugin`。

### 2026-11-26 — 人工澄清与父会话汇报（本地功能分支）

- 接手 `feat/team-clarification-live-reporting`，从 `git status --short --branch`、`git log --oneline origin/main..HEAD` 核对现场。设计和验收清单见 [team delivery](../superpowers/specs/2026-11-26-team-delivery-design.md) 与 [parent loop plan](../superpowers/plans/2026-11-26-team-parent-loop.md)。上一批已推送的名册工作见下节。
- #171。人类 CLI/Web 新单保存客户端所有权凭据的摘要。被投递的成员使用 `escalate` 发起澄清，父会话显示待答，答复由原发单 Host 核验，随后在澄清 Thread 创建只给原成员的续单。收到确认后显示已送达。成员在受理前离线时保留待答。同一答复重试复用原 Order。原始凭据不会复制到其他 Host。老 Order 没有所有权凭据，沿用 `parent_not_agent`。
- #120/#121/#194。父会话按父 Order 投影子 Thread，自身保留逐 Order 结束语义。CLI 在原 Order 已结束且有待办时显示 `working`、`orderStatus` 和 `pending`，可用 `cafe thread <id> --children` 看结果。前门可用 `CafeClient.report()` 或 pi/omp `cafe_reply` 的 `reportThreadId`／`reportOrderId` 补报。同机三 daemon 测试覆盖在线收件、远端任务完成、原 Host 回连后查询和打开子会话。浏览器用隔离 daemon 实测 Web 发单、澄清答复、收件确认和前门补报。
- **发布阻塞。** daemon/peer 握手仍以共享 token 和自报 Host 为基础，Web 管理凭据没有与 Host 身份分开。已实现的所有权证明约束原发单 Host 上的答复入口。跨 Host 的转发和事件仍依赖现有信任边界。建议单独设计 Host 准入，区分 daemon 与 Web/CLI 凭据，将 Root 握手和直连绑定到经批准的 Host 身份，并在接收答复、收件确认和补报时核验原 Order 与发送 Host。现有叶证书面向服务端，且签发接口接受共享 token，迁移时须一起处理准入。这个分支尚未合入或推送。当前生产 Root 未重启。
- 验收新增了三条恢复路径。已受理答复在重启后复用原 Order，前门补报在发报端和请求端重连后可读，原 Host 漏收澄清发布后仍能打开并答复。还需真实第二物理 Host 与混合版本验证。Root 查询按固定上限补回子任务和近期报告。外部 issue 台账未改，npm 发布仍由 operator 执行。
- 全量 128 文件、724 项测试通过。TypeScript、Web check/build 与 routing 67/67 通过，隔离打包冒烟 17/17，Claude 插件 6/6。独立设计与代码审查已跑。外部台账结构检查为 0 错误，保留 6 条既有警告。

### 2026-11-26 — Team 派单与反馈收口

- **接手入口**。设计见 [team delivery](../superpowers/specs/2026-11-26-team-delivery-design.md)，实施与剩余范围见 [plan](../superpowers/plans/2026-11-26-team-delivery.md)。设计经独立审查，已实现批次也做了两轮独立代码审查。用 `git status --short --branch` 和 `git log --oneline -5` 核对现场。
- **名册与运行器**。`team start` / `team sync` 从首次显式发布的 canonical 目录更新权威名册，目录绑定存本机 KV。现有无绑定名册在首次显式发布时认领。成员注册只会更新在线信息或维护 loose roster。仓库中的 `agent` 限 pi/omp/codex/claude，兼容 `bin: pi|omp`。恢复托管进程时也通过 `TeamLaunchSpec` 校验。名册目录迁移、工作目录授权范围（#144/#161/#183）和同步后停止已移除进程（#184）仍待处理。
- **寻址**。仅显式发布的团队有前门。团队 duty 和广播按团队名册限收件人，共用 channel 且无法确认团队时提示歧义。只有 loose roster 的普通 channel 仍可广播。无显式 channel 的团队或成员点名首单继承目标 channel。前门自投递被拒。多人团队回合后的追问要求点名。新单直达地址也会排除已移除成员。
- **派单与消耗**。pi/omp 的 `cafe_ask` 支持 `delegate: true`、`broadcast: true`。通过本机真实投递记录附有界父任务摘要，同机双 daemon 测试覆盖跨 Host 的委派。投递记录是有限的内存记录，重启或淘汰后摘要可能缺失。团队追问投送当前收件人自己的历史答复。`collect: all` 异步结果合并唤醒一次，pi/omp 通过 exact Order replay 恢复连接断开期间的结果。pi/omp digest 只展示，Claude digest 用 `/cafe-barista digest` 查看最近一份。
- **用户入口**。`dutyAliases` 是前门参考短语。任意自然语言仍先进入前门，确定性测试显式派了开发、测试两类子单。`cafe team start` 给出 TUI 启动命令。`cafe thread <id> --children` 可查看本机能见到的关联任务和结果摘要，子机提示到 Root 查跨机任务。#179 的 JSONL 追加保留原有半行并分隔下一条完整事件。
- **下一轮优先**。#171 目前仅区分 `parent_not_agent`，人工回问与答复送回 agent 尚未接通。#120/#121/#194 目前有 CLI 按需查看，父会话的跨机实时结果及前门最终汇报仍待做。审核 [可点击原型](../superpowers/specs/2026-11-26-team-clarification-preview.html) 后，用明确的请求者身份绑定实现答复，再验证断线、重启和跨机。另有 #16/#27/#39 等既有 backlog，本批未逐项核验。
- **验证**。TypeScript、128 文件 / 712 测试、routing 67/67、Web check/build、隔离打包冒烟 17/17、隔离 Claude 插件测试 6/6 全过。插件校验仍报告既有的 `setTimeout` 类型环境和缺 icon 警告。未跑真实浏览器或付费模型回归。
- **运行态与外部操作**。本机 Root 仍用 0.2.0 workspace link，已 stop / start，`cafe doctor` 全绿。外部 issue ledger 只读，`issuemd check` 无结构错误。npm 发布归 operator。真机第二 Host、混合版本实网和付费模型 dogfood 待测。需要打包时从当前代码重新构建，本批冒烟用的是独立 scratch checkout。

### 2026-11-26 (follow-up) — v4-13 team dogfood + 0.2.0 local release candidate

- **用户已同意的方向**：团队是显式派单/回报协议，不是共享聊天室或内建任务引擎。保留一个 orchestrator 前台、成员显式派单、子 Thread、显式 broadcast；Cafe 不管理 DAG、git/worktree 或合并策略。
- **本轮修复**：`cafe thread show` 的 `order.declined { skipped: true }` 现在按原因分别显示：deadline 为 “did not respond before the deadline”；grace skip 为 “was skipped: another Barista answered first”。普通 decline 文案不变。`tests/cli.test.ts` 两例先 RED 后 GREEN；CLI 测试文件 39/39。独立 TypeScript review 无剩余 finding。
- **新增 team 设计/计划**：`docs/specs/v4-14-team-dogfood.md` 经独立 builder check（nothing important left）；执行计划为 `docs/superpowers/plans/2026-11-26-team-dogfood-and-release.md`。新增 Root + child 集成测试：child roster 更新同步到 Root、在线成员收到恰好一条 `team/roster`、更新不创建 Thread、Root 的远程 Customer 将 `to: <team>` 送到 child orchestrator；相同内容重发保持 revision 和通知数不变。team/session + roster 测试 15/15；observer digest handover 5/5（覆盖 Root 静默期、child 接管和旧活动不重放）。
- **Scratch dogfood / 浏览器**：本轮在隔离 `CAFE_HOME`（端口 47917）用确定性 Baristas 走了 team front door、developer assignment/sub-Thread、`broadcast + collect: all`；Web Feed 显示团队 channel、父 Thread 显示子任务链接、目标状态将无回复的 tester 标为“截止沉默”。fake agents 退出后的历史详情把离线 tester 显示为短 ID，而非名字；这是当前可见性限制。scratch daemon 已停止，未触碰 `~/.cafe`。
- **验证**：`npm run typecheck` 通过；`npm test` **127 文件 / 693 测试全过**；`routing:eval` 67/67；Web check/build 56 modules / 380.00 kB；release smoke 17/17（包版本 0.2.0）；Claude plugin 5/5。Plugin validator 报两条 `setTimeout` 类型环境警告和缺 icon 警告，但 validation passed。
- **独立整枝 review**：reviewer 指出的两项重要测试缺口已补齐：identical roster 重发的 revision/通知 no-op；Root 在线期间 child 不发 digest、安静期不重复、接管后不重放旧 Thread。Deferred minor：还缺 old-daemon CLI `cafe ask --to <known team>` 专项拒绝用例，以及两个以上本机 team members 各收一条 roster note 的 cardinality 用例。
- **0.2.0 与本机 Root**：根 package / lockfile 已升至 0.2.0，打包产物确认含 `team-sessions`。`npm view @blrbiran/cafe version` 仍为 0.1.5，**没有 npm publish**。本机 `cafe` 已是指向本仓库 `packages/cli` 的 workspace link；更新后 `cafe --version` 为 0.2.0。按授权执行 `cafe daemon restart`；Root pid 4087、版本 0.2.0；`cafe doctor` 全项通过，6 项 features 已公告，TLS links 正常。
- **真实多机边界**：完成的是同机 Root/child Daemon 网络模拟和 browser dogfood；当前网络列表只有本机 Root，没有可用的第二物理 Host，因此 ssh1/多物理机团队场景仍待后续实测。没有进行付费模型调用。
- **外部 issue ledger**：`/Users/biran/code/skills/orca/cafe_dogfooding/issue-20261119.md` 在仓库外，本轮未改动；其中 #107–#114 的状态可能落后于当前代码。下一位若要同步台账，使用 `issuemd` 核对当前实现后再关闭，不要直接照抄旧判据。
- **仍待处理**：operator 执行 npm 发布（建议从已验证的 `release/` 执行 `npm publish ./release`）；真实第二 Host team dogfood；#71 自然语言职责匹配仍非确定性保证，显式 `to: <duty>` 可用；检查已登录用户是否希望把 offline target 短 ID 改善为稳定名称。

---

### 2026-11-26 (later) — v4-13 团队会话：一个前台 + playbook + 名册生命周期；#107/#111/#112/#114（已推送 main，未发版）

> 下方历史记录描述的是 v4-13 刚合入 main 时的状态；后续 dogfood、0.2.0 本机候选和未完成的外部操作见本节上方的 follow-up。

- **一句话**：按用户逐条拍板把 team 从 v4-11 的“频道里一堆 agent”改成 **一个 orchestrator 前台**：`to: <team>` 和 team channel 的默认收件人都只到 orchestrator，全员必须显式 `broadcast`；成员注册时收到 playbook，名册变化推一条 `team/roster` 注记；同时修掉 #107/#108/#109/#110/#111/#112/#113/#114。设计经独立 subagent 审阅（5 个 must-fix 全部折进 spec）。**未发版**（建议 **0.2.0**，因为 team 路由语义是破坏性变更）。
- **Spec/plan**：`docs/specs/v4-13-team-sessions.md`（rev 2，含审阅修正）、`docs/superpowers/plans/2026-11-26-team-sessions.md`。v4-11 的 team 路由章节被取代；roster/channel/escalate/collect 原语保留。
- **团队语义（用户 2026-11-26 拍板，勿悄悄推翻）**：
  - `.cafe` 必须有且只有一个 `duty: orchestrator`；0/多个硬失败。没有老 roster 需要兼容，**不保留 legacy 组播回退**。
  - `to: <team>` = 只发给 orchestrator；fresh team-channel 消息无 `to:` 也发给 orchestrator；`broadcast: true` 才是全员；`to: <member>` / `to: <duty>` 是显式派单（同名 agent 优先于 duty；多人 duty → `ambiguous_duty` 列名字）。
  - 追问只发给上一轮最终回复者 → 上一轮 `targetStates` 的 targets → `responders_offline`；**绝不回落 rules/LLM**。显式 `to:`/`broadcast` 覆盖。
  - 注册结果带 `teamContext`（playbook + roster + revision）；`team/roster` 是 daemon→agent 通知，不创建 Order、不触发 turn；`cafe team context` 可打印同一份。
  - 名册：`publishRoster` 发完整 `.cafe` 名册并设 `authoritative`；`teams()` 不从 registry 给 authoritative 名册补人；`contentHash` 让相同内容重发是 no-op；`removed: true` tombstone 持久化，延迟 upsert 不会复活；`cafe team sync` 只发布不启动；`cafe team remove` 有在线成员时 409。
  - 混合版本**硬拒绝**五项：`escalate` / 非 default `channel` / `to: <team>` / team 身份 / `collect: all`；`duty` 只警告。新增 `team-sessions` feature flag（`teams` 不够）。
- **#109**：Root 在线时由 Root 给所有 observer 发完整摘要；child 只在 Root 离线时发 `partial`；`digestId` 改 `host:seq`；客户端按 id 和 `(publisher,channel,since)` 去重；child 接管时游标设为 now，避免回放。
- **#108**：roster key 改 `(host, team, channel)`；同主机同名 team 不再合并；发送方按自己的 `teamChannel` 选，否则 `ambiguous_team`。**#113**：`team/remove` 实现、tombstone、channel 冲突 warning + `/api/channels.conflict`。
- **#107**：Codex TUI `candidates()` 按 id 去重（保留最新行）。**#114**：store 读取路径统一补 `channel: "default"`（`getThread`/`listThreads`/`listThreadsIn`/`listThreadsInByActivity`/`openThreads`）。**#111**：`cafe thread show` 打 `targets:` 行，Web 显示最近一轮 targetStates。**#112**：`/api/threads?parent=` + Web 父/子链接，`threads.parent_thread_id` 列 + 索引。
- **验证**：`vitest run` **127 文件 / 690 测试全过**（两轮全量：第一轮 686/686 后补了 4 个新测试；最后一轮 690/690）；`build:web` 56 modules / 380.00 kB；`routing:eval` **67/67**；`test:release` **17/17**；`test:claude-plugin` **5/5**。`tsc` 在主体实现完成时通过；**最后一次 tsc 被 sandbox classifier 拒绝**（理由与本轮改动无关），之后只改了 daemon 的 `team/roster` 转发、follow-up 的 `broadcast` 条件、测试与文档，全量 vitest（会编译所有文件）仍全绿。
- **行为变化（请审核）**：① `to: <team>` 不再组播，只到 orchestrator；② team channel 新消息默认到 orchestrator；③ 追问不再回落 router；④ 混合版本对五项硬拒绝（不再只是警告）；⑤ `.cafe` 团队必须有且只有一个 orchestrator；⑥ `team start`/`team sync` 发布完整名册且相同内容不 bump revision；⑦ 名册变化会给在线成员一条 `team/roster` 注记；⑧ `team remove` 是 tombstone；⑨ #109 摘要发布者从“注册所在 daemon”改为“Root 在线时 Root 全量”；⑩ `cafe thread show`/Web 新增 targetStates 与子 Thread 链接。
- **诚实边界**：
  - Claude session-host 没有静默系统注记，`teamContext`/roster 注记会拼在**下一个 Order** 的前面；从名册变化到下一个 Order 之间它的视图是旧的，playbook 要求大任务前 `cafe team status`。
  - Web 的 targetStates/子 Thread/Teams orchestrator 徽章只过了 `build:web`，**没有在真机浏览器 dogfood**。
  - `team/roster` 的跨 daemon 转发（Root→child、child→uplink）已实现但只有同机测试覆盖；多机 team 需要真机验证。
  - Root 在线时 Root 给远端 observer 发摘要依赖 observer 在 Root registry 里的记录；child 刚注册、registry 还没复制到的窗口内可能晚一个周期。
  - `digestId` 从 number 变 string；`ChannelDigest` 接受两者，老客户端忽略 id 不受影响，但第三方脚本若把 id 当 number 会需要适配。
  - 台账 `issue-20261119.md` 在仓库外，sandbox 拒绝了我执行 `issuemd close`；**状态未改**。下一轮可跑：
    `issuemd close <file> 107 --criteria "…"` …（#107/#108/#109/#110/#111/#112/#113/#114；#71 保持“部分解决”，判据 1 现在可由 `to: <duty>`/orchestrator 完成，但 rules-router 的自然语言职责匹配仍未做，属 #39）。
- **仍需你本人**：审核上面的行为变化；`cafe daemon restart` 后 `cafe doctor` 看 `team-sessions`；用真实 `.cafe`（一个 orchestrator + dev/tester）跑一次 `cafe team start`、`cafe team sync`、`cafe ask --to <team>`；发版 **0.2.0**；Discord 实测；ssh1 复核 #91；证书安装（你说先不做）。
- **下一步候选**：#39 路由精度（含 duty 语义）、#27 全网升级、#18 只读 token、#33/#34 规模、#73 orca 反向 connector、#106 代理；真机多机 team（#108/#109 的跨机路径）。

### 2026-11-26 — v4-11 实现自审修复 + v4-12 混合版本能力声明（已推送 main，未发版）

- **一句话**：独立 subagent 对已推送的 v4-11 实现做了代码审阅（20 条：4 P1 / 12 P2 / 4 P3），
  确认并修复了全部 P1/P2；随后按 `docs/specs/v4-12-capabilities.md`（经独立 subagent 两轮审阅后修订）
  实现了混合版本能力声明；验证全绿并推送 origin main；**未发版**（建议 0.1.6）。
- **v4-11 安全/授权（批 1）**：
  - `bindAgentMethods` 移到 `initialize` 成功之后：修复了任意网络 socket 在握手前就能
    `agent/register` / `order/create` 的鉴权绕过。
  - `/api/baristas` 的 `team` 分支只接受成员名，channel/agent/bin 一律从磁盘 `.cafe` 读取
    （修复 #65 的嵌套绕过）。
  - `escalate` 改用**该 Order 自己的** `tracking.targets` 证明投递，不再用跨轮累积的
    `ThreadMeta.targets`。
  - 合成 roster 保留 `observer`；裸名字跨主机同名时优先发送方主机，否则 `ambiguous_address`。
- **名册/托管（批 2）**：supervisor `save()` 持久化“实际在管的成员集合”（部分 start 不再缩小、
  stop 一人不再复活）；启动前校验成员目录，spawn error 走正常退避；presence 只看本机且失败 worker
  视为缺失；native session 以 team/member 为键（同 cwd 的两个成员不再互相 resume）；权威 `.cafe`
  替换成员集合、revision 严格递增、equal 忽略、forget host 清 teams；子机重连后重发本地 roster；
  `team start` 对 Claude 不再提示 pi 才有的 `/cafe-team`。
- **摘要/查询（批 3）**：只有 observer 注册所在的 daemon 发布摘要；游标按 channel 持久化
  （重启不再回放）；channel 历史/摘要按 `last_activity` 查询（新增列 + 索引），旧 Thread 的新回复
  不再落在“最新 500 条创建时间”之外；CafeClient 按 digestId 去重并在重连时清空；Claude 的 digest
  改为队列；恢复的订单重新按同一策略上 deadline。
- **诚实失败/Web（批 4）**：pi/MCP/CLI 对 `parent_offline`/`unknown_team`/空 channel 立即报错
  （CLI exit 1），空池给 `no_channel_members` 或 `no_online_barista`；Web/MCP 把
  `order.declined {skipped}` 显示为截止沉默；子机 team 视图始终 `partial`，`hostOnline` 用 registry；
  切 channel 不再卸载 Feed（保留草稿）；`loadOlder` 用 channel generation，不再被同 channel 重连卡住。
- **v4-12 混合版本（批 5，`docs/specs/v4-12-capabilities.md` + plan）**：
  - daemon 在 `initialize`、`/api/health`、`/api/snapshot`、`/api/daemons` 声明
    `features: ["teams","channels","escalate","collect","digests"]`；子机记录 `rootFeatures`。
  - **absence = 未确认，不是“不支持”**（v4-11 的 0.1.5 构建不声明）：客户端再用
    `agent/register` echo 证明身份字段、`cafe team` 用 `GET /api/teams` 探测。
  - 语义降级 warn-and-continue（owner 2026-11-26 决定）：channel/escalate/collect/team 身份；
    文本含 host、版本、观察到的去向与“先重启再升级”提示。CLI stderr + `--json` warnings、MCP/pi
    工具结果、pi 启动 notify。
  - observer：确认不支持时**发送前拒绝**；未声明时注册后比对 echo，被剥离则立即断开并拒绝。
  - **注册表发布按 peer 过滤**：旧 daemon 不会收到 observer 或只在非 default channel 的 agent，
    因此它的 `eligible()` 选不到它们（修复审阅的 P1）。
  - `cafe team *` 与 `barista start --member` 在**任何写操作前**探测 teams（旧 0.1.5 会把
    `DELETE ?team=1` 当普通 `stop(dir)`）。
  - 子机的 Root 不支持 channels 时，channel 订单本地路由；roster 无法上送时
    `rosterShared: false` 并只记一次日志。
  - Web：snapshot 无 features 且 `/api/channels` 探测失败时进入 legacy 视图（强制 default、隐藏
    chips、banner）；Teams 端点缺失显示“unavailable”而不是空名册。
- **验证**：`npm run typecheck`；`npm test` **两遍 675/675（126 文件）**；`routing:eval` 67/67；
  `build:web` 56 modules / 376.25 kB；`test:release` 17/17；`test:claude-plugin` 5/5；本机 Root 已
  重启，`/api/health.features` 与 `/api/snapshot.features` 均为五项，`cafe doctor` 全绿
  （含新增的 `features` 检查）。
- **行为变化（请审核）**：① 握手前不再有任何 agent RPC；② `team start/stop` 在旧 daemon 上直接
  失败且不发写请求；③ supervisor 重启只恢复实际在管的成员；④ 摘要有唯一发布者且游标持久化；
  ⑤ channel 历史/摘要按活动时间排序；⑥ 立即路由失败时 `cafe ask` 非零退出；⑦ 切 channel 保留
  草稿；⑧ 混合版本会给警告（observer 会被拒）；⑨ 旧 peer 收不到 observer/非 default channel 的记录；
  ⑩ 子机 team 视图始终 `partial` 且带 `rosterShared`。
- **诚实边界**：Claude session-host 目前只把混合版本警告写日志（hook 没有 warning 消息类型）；
  旧 daemon 的模拟来自测试里的 protocol-1 假 daemon，没有打包 0.1.5 tarball 的端到端对比；注册表
  过滤只影响升级后新连上的 peer，升级前已缓存的记录仍可能留在旧 peer 上；Web legacy 视图只在
  自定义新 bundle + 旧 API 时出现（daemon 通常服务自己的 bundle）。
- **仍需你本人**：审核上面的行为变化；发版（建议 0.1.6）；真机 team dogfooding；Discord 实测；
  ssh1 复核 #91；证书安装（你说先不做）。
- **下一步候选**：Claude hook 的 warning/refusal 消息；Web 子 Thread 导航（escalate 的父/子链接）；
  pi/Claude 的 `/cafe-team` 运行时重新注册；#34 snapshot 分页 / #33 虚拟列表；#18 只读 token；
  #27 升级通知；#73 orca 反向 connector。

### 2026-11-25 — v4-11 team/channel 全量落地（批次 A–E，已推送 main）

- **一句话**：team/channel 从设计到实现全部完成（#71/#72）：显式 escalate 子 thread、channel 路由、`collect: all`、`.cafe` 名册、`cafe team`、observer digest、Web Teams 页；验证全绿并推送 origin main；**未发版**（建议 0.1.6）。
- **设计**：`docs/specs/v4-11-agent-teams.md`（rev 2；经独立 subagent 两轮对抗审阅后改定）；实现计划 `docs/superpowers/plans/2026-11-25-agent-teams.md`。v4-5 已标 superseded。
- **关键决定（与 v4-5 不同，勿悄悄推翻）**：
  - 子单 = **新子 thread**（`parentThreadId` 关联），不是同一 thread 的并行 order；`ThreadMeta` 保持单 order 聚合。
  - `escalate` 是显式字段；单独的 `parentOrderId` 仍是旧的 provenance，不被重新解释。
  - channel 参与路由过滤；显式 `to:` 可跨 channel；已注册 agent 的新单默认 home channel（`channels[0]`）。
  - `collect: all` 无 grace；deadline 的沉默 target 记 `skipped`（不算 decline），`ThreadMeta.targetStates` 可查。
  - 一个 `.cafe` 一个 team；roster 经 `team/upsert` 汇总到 Root，持久化 `teams.json`；supervisor 每个 headless member 一个 worker、各自 cwd。
  - observer 永不被路由；每 interval 一条 digest（Root 全网络、子机 `partial`）；digest 唤醒一个 turn（不是每条消息）。
  - Web：Teams 页 + roster drawer；channel 是 Feed 的全局维度，URL 带 channel，store 按 channel 重置。
- **实现批次（均已在 main）**：
  - **A** 协议/daemon：`escalate`、sub-thread、`unknown_parent`/`not_a_target`/`parent_offline`、显式地址绕过 chain。
  - **B** channel/duty/collect：AgentIdentity/Order/ThreadMeta `channel`、duty 路由信号、`collect: all`、`targetStates`、`threads.channel` 列、`?channel=` 过滤、CLI/MCP 参数。
  - **C** 名册/托管：`TeamSpec`/`CafeDocument`、`loadAgentIdentity`/`teamDir`、supervisor `startTeam`/`stopTeam`（每 member cwd、日志含 roster hash）、`/api/teams`、`team/upsert`、`to: <team>`、`cafe team start/status/stop`、`/cafe-team`。
  - **D** observer：`channel/digest`、`onDigest`、`/api/channels`、channel history `after` 游标、`cafe channel`、pi/Claude digest 处理。
  - **E** Web：Teams 页/drawer、channel chips、composer 目的、per-channel store、channel 路由。
- **验证**：`npm run typecheck`；`npm test` **两遍 641/641（120 文件）**；`routing:eval` **67/67**；`build:web` 56 modules；`test:release` 17/17；`test:claude-plugin` 5/5；本机 Root 已重启（0.1.5），`/api/teams`、`/api/channels`、Web `/` 均 200。
- **行为变化（请审核）**：
  1. 只有 `escalate: true` 才回上级；旧的 `parentOrderId` 行为不变。
  2. 子单创建新 thread，不再加入父 thread；父 thread 的 replies/history/turn 不受影响。
  3. channel 过滤路由；显式地址可跨 channel；team member 新单落 home channel。
  4. `collect: all` 的 deadline 沉默记 `skipped`；`ThreadMeta.targetStates` 新增。
  5. `.cafe` 新增 `team:` 块；成员进程用 `--team-dir`/`CAFE_TEAM_DIR`；同一 `.cafe` 一个 team。
  6. supervisor 日志名含 member + roster hash；`team stop` 只停托管成员。
  7. Web 默认 Feed 只显示当前 channel（默认 `default`）；旧客户端/旧 URL 不带 channel 仍看全部。
- **诚实边界**：
  - 混合版本没有 capability 拒绝：旧 daemon 会 strip `channel`/`escalate`，按旧语义处理；升级两端再用 team。
  - 子机的 `/api/teams` 指标是本地视角；Root 在线时 Web 通常跑在 Root。observer 请放 Root 或 team 所在机。
  - Codex bridge 没有 cafe 工具面，不能 escalate；pi/Claude/CLI/MCP 可以。
  - TUI `/cafe-team` 只记录选择，**重启会话**才真正换身份（TUI context 无法隔离）。
  - 子机在 Root 离线期间新建的 team，重连后不会自动重发；等成员重新注册或重启 daemon。
  - `routing:eval` 的 3 条 blocked team case 已移除（escalate/collect all 由 daemon 测试覆盖），不是“悄悄跳过”。
- **仍需你本人**：审核上面的行为变化；真机跑一次 team（`cafe team start` + TUI 成员）；发版（建议 0.1.6）；Discord 实测；ssh1 复核 #91；真机证书安装（你说先不做）。
- **下一步候选**：#39 路由精度、#34 snapshot 分页、#33 虚拟列表、#18 只读 token、#27 升级通知、team dogfooding 反馈。

### 2026-11-25 — 台账第十三轮补充复核之后：三批（#98 #103 #105 / #99 #104 / #100 #101 #102）

- **一句话**：测试者第十三轮（含补充复核）新开的 #103/#104/#105 与仍开着的 #98/#99/#100/#101/#102 全部处理完，分三批提交并推送 origin main；**未发版**（建议 0.1.5）；§4 新增 5 条不可悄悄推翻的约定，§8 新增 4 条陷阱。
- **批 1｜地址与诊断（#98 #103 #105）**：
  - `resolveDaemonUrl()` 保留原始错误为 `cause`，`describeFetchError()` 在没有 code 时读 `cause.message`（`bad port` 不再变成 `fetch failed`）。TLS 网络 + 裸 `host:port` 这条**唯一**能由人手输入的路径现在返回 `ECONNREFUSED` 之类的 code。
  - `discoverTls()` 在明文端口拒绝时，会再试同一主机的默认 TLS 端口（4778）——只发布 4778 的容器能被发现；两个端口都失败时错误里同时含两个端口号。**loopback 不做这个回退**（127.0.0.1 上的端口名指某个具体实例，4778 可能是另一个 daemon；测试里也避免了误连本机真 Root）。
  - `setHostAddress()` 改成**先探测再落盘**：探测失败不写 `config.yml`、不改在线机器的显示地址，返回 `verified:false` + code。不在线的主机仍可预先保存（这是修 Docker 地址的用法），但未验证的 pin 不会再盖住一个能用的地址（`daemons()` 只在已验证或主机离线时采用 pin）。
  - `webStale` 改为比较 `index.html` 的**内容哈希**：同样的字节重新构建（新 mtime）不再提示重启。
  - Web 的 `ECONNREFUSED` 文案补了“也可能只发布了加密端口（4778）”。
- **批 2｜链路存活与 Root 换址（#99 #104）**：spec `docs/specs/v4-10-link-liveness.md`，实现前由独立 subagent 审阅，审阅的 16 条意见全部处理（连接中的 socket 不 ping、Root 身份校验、不改写 `config.root`、轮换顺序、定时器清理、loopback 候选过滤、mDNS 退避上限、CLI 输出等）。
  - **#99**：Daemon↔Daemon 链路（child 上行、Root 侧的 child 链路、直连 peer）加 ws ping/pong，默认 30 s、连续 2 次无 pong 则 `terminate()`，走既有 close 路径（child 记 `root connection lost` 并重连；Root 走 `onPeerClosed()`）。**只在 socket OPEN 后开始 ping**（CONNECTING 上 ping 会抛，黑洞 SYN/慢 TLS 发现不能被误杀）；agent/UI socket 不 ping；watcher 在 close 与 `Daemon.stop()` 时清理。
  - **#104**：Root 在 child 注册时和每次 `emitDaemons()` 发 `root/moved {addresses}`（去掉无可路由地址时的 127.0.0.1 回退）。child 把地址存入 kv `rootAddresses`（≤8），重连候选依次为 `config.root` → 上次成功地址（kv `lastRoot`）→ 学到的地址；每次失败/掉线才前进一格。**不改写 `config.root`**（可能是人手设的 ssh 隧道）；候选成功只记 `lastRoot`。**身份校验**：非 `config.root` 的候选若 `initialize` 回来的 host 与已知 Root 不同，拒绝（`answers as root 'x', but the Root was 'y'`）；只有人手设的地址能改变归属。mDNS 在全部候选失败后重试，30 s 起翻倍到 5 min、最多 6 次。
  - `/api/health`（child）新增 `root` / `rootOnline` / `rootConnected` / `rootLastSeenAt`；`cafe status` 与 `cafe daemon status` 显示 `(online via <addr>)` 或 `(offline, last heard Ns ago)`。
  - **诚实边界**：mDNS 再发现、TLS 跨叶子续期的换址没有自动化测试；换到从未见过且不在同一 LAN 的地址仍需人工（日志给 `cafe root set` 提示）。TLS 网络换址有分钟级窗口（每个候选先 `discoverTls`、Root 叶子最多 5 分钟才写到新地址、新 `host:port` 要重新 TOFU pin）。
- **批 3｜三个小修（#100 #101 #102）**：
  - **#100** `barista run/start --agent codex --tui` 不再“挑目录里最新的会话”（那往往是你正在打字的那个）：目录里只有一个会话就直接用并打印 id + dir + 换法；多个会话则**拒绝并列出候选**，要求 `--thread <id>`；多选时跳过“正在跑 turn”的会话（另一进程看到的是 `interrupted` 且无 `completedAt`）。`--tui` 的帮助文案明确“接入已存在的会话，本命令不开界面”。README/README_zh 同步。
  - **#101** `order.declined` 新增可选 `skipped: true`：grace 窗口跳过仍发事件（可审计），但不再计入 outcome 与 `meta.declines`，晚到的回复不会让同一个 agent 同时出现在 replies/declines，`cafe stats` 不再把“没赶上”算成“婉拒”。
  - **#102** worker 日志名改为 `barista-<叶子名>-<sha256(dir) 前 8 位>-<slot>.log`，两个同名叶子目录不再交错写一份日志。
- **验证**：`npm run typecheck`；`npm test` **两遍各 606/606 全绿**；`routing:eval` 67/67；`build:web` 55 modules；`test:release` 17/17；`test:claude-plugin` 5/5。本机 Root 已用 `cafe daemon stop/start` 重启，`cafe daemon status` 与 `cafe status` 都正常。
- **flake（非本次改动）**：机器高负载时（本机同时 20+ 个 Claude 会话）并行全量跑曾见 `tests/connector.test.ts` 的 install（20 s 超时）与 `tests/cli.test.ts > prints the port-in-use reason…`（5 s 计时）超时；单独跑 45/45 通过，未改动的树上也会复现。
- **行为变化（请审核）**：① 失败的地址不再落盘（离线主机除外）；② `barista --tui` 多会话时必须 `--thread`；③ grace 跳过不再计入 declined；④ 日志文件名变化（旧的 `barista-work-1.log` 不再更新）；⑤ `root:` 不被自动改写，换址走 `lastRoot`。
- **仍需你本人**：发版（0.1.5，含 #91–#105 相关批次）；Discord 实测；Root 换新代码后在 ssh1 上复核 #91；真机证书安装（你说先不做）。
- **下一步候选（先 brainstorm/spec 再拍板）**：#34 snapshot 分页、#33 虚拟列表/脉冲动画剩余开销、#39 路由精度、#18 只读 token、#27 Root 推送升级通知、#71–#73 team/channel、v4-10 的 mDNS/TLS 换址自动化。

- **给测试者的复核清单**（纯文本，可直接转发）：

```
cafe 台账复核建议（2026-11-25 第十三轮补充复核之后）

1. #98/#103：TLS 网络下对裸 host:port 的不可达地址 POST /api/hosts/test → 响应含 code（ECONNREFUSED 等），
   不再是 "fetch failed"；只发布 4778 的容器可被发现（loopback 地址不做 4778 回退）。
2. #103：对**在线** Host 保存一个不可达地址 → verified:false + code，/api/daemons 仍是原可用地址，
   config.yml 的 pinnedDaemons 不含它；离线 Host 仍允许预存（但不会被广播）。
3. #105：不改源码重跑 npm run build:web（字节相同）→ /api/snapshot 不再带 webStale。
4. #99：把 child 与 Root 之间的 TCP 代理断开一半（半开）→ 90 s 内 child 日志出现 root connection lost 并重连；
   agent/UI 连接不受心跳影响；/api/health 的 eventsSinceStart 不因心跳增长。
5. #104：改 Root 的地址/端口后，child 通过 root/moved 学到的候选重连；cafe daemon status 显示
   root: <configured> (online via <connected>)；学到但答成另一个 Root 的地址会被拒绝；mDNS 只在前述都失败后重试。
6. #100：同一目录两个 Codex 会话 → barista run --agent codex --tui 拒绝并列出 id，要求 --thread；
   只有一个会话时 ready 文案给出 threadId 和目录；有 turn 在跑的会话会被跳过。
7. #101：broadcast 里慢 worker 在 grace 后交活 → meta.declines 不含它，cafe stats 的 declined 不增长；
   事件里仍有 skipped:true 的 order.declined 可审计。
8. #102：两个不同路径的同名叶子目录 → supervisor 日志路径不同（barista-<name>-<hash8>-<slot>.log）；
   旧的 barista-<name>-<slot>.log 不再更新。
9. #61 判据 5：仍建议把 "<10%" 改成绝对值（perf:tls 同时打印两者）。
```

### 2026-11-25 — 台账第十一轮：#97 Web token 走请求头、v4-9 加密访问 Web、`perf:tls`、测试地址

- **一句话**：测试者第十一轮新开 #97（P1）和一条测试缺陷；用户裁定 Q126–Q128 全按推荐（token 存 localStorage +
  设置里可忘记；401 时页面要 token、支持 `#token=` 链接；范围 = #97 + 测试地址 + `perf:tls`，之后做局域网 https），
  并在离开前授权「按建议做完、推送 origin main、最后报审」。三批均已提交并推送；**未发版**（建议 0.1.5）。
- **#97**（`packages/web/src/auth.ts`）：token 只从 `#token=` / `?token=` 链接或输入页读一次 → 存 localStorage
  （`cafe.token`）→ `history.replaceState` 清地址栏 → 只发 `Authorization: Bearer`（fetch、上传 XHR；附件下载在有 token
  时改为带头 fetch → blob）。401 或 WS initialize `unauthorized` → `TokenGate` 输入页（错 token 有提示）；设置里
  「在此浏览器忘记 token」。服务端口径未变（`?token=` 仍 401）。局域网地址 + 临时 daemon 浏览器实测通过。
- **测试地址**：`tests/tls-multi-address.test.ts`、`join-hint.test.ts` 把测试者机器的真实 VPN 地址 `30.251.51.85`
  换成 TEST-NET-1 `192.0.2.85`（之前在测试者机器上必挂一条）。
- **`npm run perf:tls`**（`scripts/perf-tls.ts`，报告不当门槛）：同一临时 TLS Root 的明文口与 TLS 口，交替 3 轮取中位数。
  新建连接 TLS **+2~6 ms p95**（判据 <10 ms，每次达标）；常驻往返两边 p95 都是 0.05–0.1 ms，差值 **±0.04 ms 以内**，
  但「<10%」在这个量级上 −14%～+55% 来回跳——建议测试者把 #61 判据 5 改成绝对值（如 <0.1 ms）。
- **v4-9 加密访问 Web**（`docs/specs/v4-9-lan-https.md`，独立 subagent 审阅 11 条全部采纳，见 §7）：发现 **TLS 口本来就
  提供同一套 Web**，缺的是信任与提示。新增：`GET /ca.crt`（两个口，只在已入网时）；`/api/tls.web`（公开）与
  `/api/settings.web.https` = 叶子证书里确有的 `https://地址:TLS口/`（不含 loopback）；Web 在「经网络的明文页」显示
  横幅 / 输入页警告，链接用 `#token=` 把 token 带过去；设置「加密访问」：本页是否加密、地址、证书下载、指纹（**要求在终端
  用 `cafe root show` 对照**）、各平台信任步骤、信任 CA 的含义；`cafe daemon status` 多一行 `web:`；Host 白名单缓存
  未命中时重建（≤1 次/秒，VPN/DHCP 新地址之前要重启才能写）。没有单独写 plan 文档：规模小，spec §4 + §7 即实现清单。
- **改了一处旧测试**：`web-auth.test.ts` 的守卫从「源码不得出现 `token=${`」收窄为「`#` 之后的除外」——片段不会发给
  服务器，v4-9 有意用它；查询参数里的 token 仍被禁止。
- **验证**：每批 typecheck、web check、`build:web`；最终 **588 tests ×2**；`routing:eval` 67/67；`test:release` 17/17；
  `test:claude-plugin` 5/5。本机 Root 已重启：`web:` 行给出 `https://192.168.3.129:4778/`，`/ca.crt` 200，doctor 全绿。
  截图（scratchpad，不入库）：token 输入页 1440/390、横幅、设置「加密访问」。
- **请你审核**：① 加密访问的文案与位置（设置抽屉最上面一节、横幅可「知道了」关闭）；② 真机上的证书安装：iOS 下载
  `content-disposition: attachment` 是否弹出描述文件、Android 的安装路径（模拟器/真机都没测）；③ Firefox 步骤。
- **仍需你本人**：发版（0.1.5 带上 #91–#97、#31/#33/#84、v4-8、v4-9）；Discord 实测；Root 换新代码后 ssh1 复核 #91；
  上面三项审核。
- **台账对照**：#95/#96 已在上一轮修（测试者只复核到 `c3f3955`）；#34 里「registry 全删全插」「announceRoot 串行」早已
  修（差量写、8 路并发 1.5 s），只剩 snapshot 固定 200 与 prune 内存（等规模）；#33 剩判据 5/6（虚拟列表，建议收窄）；
  #61 剩判据 5 的口径（上面）。
- **下一步候选（都要先 brainstorm/spec，并要你拍板）**：#18 只读 token（你之前推迟）；#27 `update/announce` 协议
  （涉及「升级只走 CLI」的既有裁定）；#71–#73；#34 snapshot 分页（等规模）；v4-9 之后可选「非 loopback 的 4777 自动
  跳到 4778」（spec §3 B，等大家都会装证书再说）。

- **给测试者的复核清单**（纯文本，可直接转发）：

```
cafe 台账复核建议（2026-11-25 第十一轮之后）

1. #97：从局域网地址打开 http://<ip>:4777/ → 出现「需要 token」页；粘贴 token 后各页 200；DevTools 里没有 URL 含 token
   （除你自己输入的旧式 ?token= 导航本身）；地址栏被清掉；curl "…/api/snapshot?token=…" 仍 401；附件下载带 Authorization。
   tests/web-auth.test.ts。
2. 测试地址：tests/tls-multi-address.test.ts 改用 192.0.2.85，你机器上那条失败应消失。
3. #61 判据 5：npm run perf:tls。新建连接 +2~6 ms p95；常驻往返差值 ±0.04 ms，但百分比在回环量级上不稳定，建议改成绝对值判据。
4. v4-9（#61 判据「局域网 Web 明文」）：https://<ip>:4778/ 就是同一套 Web；http://<ip>:4777/ca.crt 下载 CA（未入网的机器 404）；
   /api/tls.web 只列叶子里有的地址、无 127.0.0.1；明文页横幅的「打开加密地址」带 #token=，跳过去不再要 token；
   新的 VPN 地址不重启也能写（Host 白名单缓存未命中会重建）。tests/lan-https.test.ts、web-security.test.ts、web-line.test.ts。
5. #95 / #96：上一轮已修（复核清单见下一条 2026-11-25 记录）。
6. #34：registry 已按差量写、announceRoot 已 8 路并发；剩 snapshot 固定 200 与 prune 内存。
```

### 2026-11-25 — 台账第十轮：#95 多地址入网、#31 SSE 游标、#33、#84、#16 关闭；v4-8「移除离线机器」

- **一句话**：按 `../cafe_dogfooding/issue-20261119.md` 第十轮复核，用户裁定 Q121–Q125 全按推荐：批 A（#95 #31 #33 #84）+
  批 B「移除离线机器」（Q125 A，spec → 独立 subagent 审阅 → 修订 → 实现）+ #16 用真 Codex 跑行为回归。两批均已提交，
  **未推送、未发版**（`git log origin/main..main` 查看；#91–#94 已在 origin 上，但还没发版）。
- **#95**：`joinAddresses()`（`daemon.ts`）——没设 `advertise` 时给出本机所有 IPv4 的 `host:port`，设了只给那一个；
  `/api/settings.join` 多了 `addresses`/`advertised`（`address` 保留给旧客户端）；`cafe root show` 用 `join-text.ts`，多地址时
  每个地址一条命令 + 「用对方能连到的那条」+ `advertise` 提示；Web「加入另一台机器」每条命令一个复制按钮（截图 1440/390 已看）。
  本机实测给出 `192.168.3.129` 与 `198.18.0.1` 两条。
- **#31**：`/api/threads/:id/stream?after=` 改为 `store.readEventsAfter(file, after, 5000)` 从游标往后读，不再切默认 200 条的页；
  找不到游标（或其后超过 5000 条）先发命名事件 `event: gap`，再重放最近一页。目前没有客户端传 `after`（CLI/connector 的
  解析器只取 `data:`，将来传 `after` 的客户端要跳过带 `event:` 的块，已写进 v4-3 spec）。`putThread` 整份序列化不改（理由：
  replies/declines 各 ≤50 且 150ms 合并）。`tests/sse-after.test.ts`。
- **#33**：进行中卡片只有「已用时」那段每秒刷新（`<ElapsedText>`），卡片本身 30 s；虚拟列表仍不做（300 条上限，不是瓶颈）。
- **#84**：favicon 白底去掉 `rx`，16px 四角不透明（`rsvg-convert` 实测四角 RGB 白、无 alpha 通道）。
- **#16**：`codex exec --json --ephemeral -s read-only` 5 次（用户 provider，约 5 次小调用），提示「$cafe 问 cafe 负责人 SSE after…」：
  **5/5 首个工具调用是 `cafe agents`**；只读沙箱里连不上 daemon（EPERM）时 5/5 停下并请用户选择，没有回落去读本地代码。
  按判据（≥4/5 软约束）可关闭。注意：`zsh -lc` 会重置 PATH，所以桩没被调用、跑的是真 `cafe agents`（只读、被沙箱挡住，
  没有产生任何 Order）。脚本与输出在 session scratchpad（不入库）。
- **v4-8 移除离线机器**（`docs/specs/v4-8-forget-host.md`，含审阅后的修订记录）：Root 上 `forgetHost(name)` / `POST /api/hosts/forget`
  / `cafe host forget <host>` / Network 页离线卡片「移除」（行内二次确认，非弹窗）。按 id、显示名、别名解析，也能删只剩配置的
  主机（Root 重启后）。删 `daemonRecords`、该主机的 Registry Agent（delta 广播）、`knownDaemons`/`pinnedDaemons`/`hostNames`、
  `reportedUrls`、`refusedPlaintext`；`forgotten` 标记挡住正在进行的地址探测写回；`uplinkAlive` 之后不再 await，期间重连的子节点
  不删（409）；ping 不回的连接先关掉再删。子节点收到 `cafe/hostForgotten` 后丢掉 `peerUrls`、直连和该端点的 pin（别的 peer 或
  Root 还在用的 pin 保留）。**不是封禁**：还有 token 的机器再连会重新出现；文案写明换 token 的命令。在线 → `409 host_online`。
  审阅发现并已修：pin 实际在子节点（Root 没有）、探测竞态、若干对现有代码的错误描述。12 条新测试。
- **验证**：批 A：typecheck；545 tests ×2；`routing:eval` 67/67；web check + `build:web`；`test:release` 17/17；`test:claude-plugin` 5/5。
  批 B：typecheck；**559 tests ×2**；`routing:eval` 67/67；web check + `build:web`；`test:release` 17/17；`test:claude-plugin` 5/5。
  本机 Root 已重启，doctor 全绿（多地址 join 已生效）。
- **纠正上一轮复核清单**：ssh1 的 Test 显示「Reachable from this machine」是**对的**——那是 Root 直连 ssh1 成功；黄色提示只在
  「直连不通但 ssh1 的上行链路活着」时出现。而且那台 Root 是测试者的机器（#91–#94 尚未推送）。#91 真正要复核的是反方向：
  ssh1 经 VPN 地址 `30.251.51.85:4778` 连 Root（需要 Root 换上新代码，叶子含 VPN 地址）。
- **仍需你本人**：推送与发版（建议 0.1.5 带上 #91–#95、#31/#33/#84、v4-8）；Discord 实测（附件私信、`/new`、6h 新 thread、稳态
  重启去重、回答途中重启）；Root 换新代码后在 ssh1 上复核 #91（经 VPN 地址入网）；看一眼 v4-8 截图/文案是否满意。
- **下一步候选（先 brainstorm/spec）**：#18 只读 token；#27 Root 主动推送升级通知；#71–#73；Web「哪段加密」标注 + 局域网 https
  原型（Q120）；#34 snapshot 分页（等规模）；#61 `perf:tls` 基准。

- **给测试者的复核清单**（纯文本，可直接转发）：

```
cafe 台账复核建议（2026-11-25 第十轮之后）

1. #95：多网卡 Root 上 cafe root show 每个地址一条 cafe connect；/api/settings.join.addresses 含全部地址；
   设 advertise 后只剩一条。Web 设置抽屉「加入另一台机器」同样。tests/join-hint.test.ts、join-text.test.ts、web-join.test.ts。
2. #31：GET /api/threads/<id>/stream?after=<比默认页更旧的 eventId> 返回该游标之后的全部事件；未知游标先出
   event: gap（data {"after","reason":"unknown_cursor"}）再重放最近一页。tests/sse-after.test.ts。putThread 整份序列化维持现状。
3. #33：有进行中卡片时只有用时文本每秒更新（Feed.tsx <ElapsedText>）；虚拟列表不做，建议收窄判据 5。
4. #84：icon.svg 白底无 rx；rsvg-convert 16px 四角不透明白。
5. #16：codex exec 5 次，5/5 首个工具调用是 cafe agents，连不上 daemon 时不回落本地搜索 → 建议按软约束关闭。
6. 新功能 v4-8：Root 的 Network 页离线机器「移除」/ cafe host forget <host>；在线时 409；被拒的明文卡片不显示按钮；
   再连会重新出现。tests/forget-host.test.ts、forget-host-cli.test.ts。
7. 上一轮清单第 2 条更正：Root 上 Test 显示「Reachable」= 直连成功，是正常结果；黄色提示只在直连不通、上行活着时出现。
```

### 2026-11-25 — 测试者第九轮的 #91–#94（TLS 部署），两批均已提交

- **一句话**：台账第九轮新开的 4 条在代码里都成立，用户裁定 Q116–Q120：两批都做（批 1 #91 #92，批 2 #93 #94），
  #91 每 5 分钟比对地址，#92 Test 用「经上行链路在线 + 直连地址不通」，#93 只做按时间降级、不加清除命令，Web
  上「哪段加密」的标注推迟到和 #61 尾巴一起出原型。
- **#91**：叶子证书只含 `lanAddress()` 的第一个地址，VPN 后的子节点握手失败而 doctor 报 ok。现在 SAN = host +
  advertise + **所有**非 internal IPv4（`localAddresses()`）+ `security.tls.sans`；daemon 每 5 分钟
  （`leafCheckIntervalMs`，原 6h）检查到期和缺失地址并原地重签（保留密钥）；doctor 点名缺失地址；
  `cafe daemon renew-cert --san <名字>` 记进配置、运行中免重启，子节点也能用（`/api/tls/renew` 不再限 Root，
  子节点向 Root 申请）。本机重启后叶子含 `192.168.3.129` 和 `198.18.0.1` 两个地址。
- **#92**：TLS 网络里 pin 不再显示成 `ws://`（解析出 TLS 端点后显示 `wss://`，`knownDaemons` 也存 `wss://`）；
  `ws://` 的历史 `knownDaemons` 视为过期，不再广播给子节点；清除 pin 回到子节点握手时自报的地址；Test 在直连失败
  但上行链路能往返（`uplinkAlive()` 真发一次请求，不看 `children` 表）时返回 `online, via: "uplink", address,
  error`，Web 显示黄色「在线（它连到中心节点的链路正常）· 但中心节点直连它的地址 x 不通」。旧测试
  `host-address.test.ts` #83 的期望随之改为 `online: true, via: "uplink"`。
- **验证（批 1）**：typecheck；**520 tests ×2**；`routing:eval` 67/67；web check + `build:web`；`test:release` 17/17；
  `test:claude-plugin` 5/5。本机 Root 已重启，doctor 全绿。
- **#93**：被拒的明文连接按时间老化（`timing.refusedRecentMs` 10 min / `refusedForgetMs` 24 h）：还在反复尝试 →
  doctor `fail`（文案改为 "refusing plaintext links from …"）；停止尝试 → `warn` + 「N m ago」，`doctor.ok` 不受影响；
  24 h 后删除，连同仅由拒绝产生的 Network 记录。`/api/health.tls.refused[]` 多了 `recent`。`cafe daemon status` 的
  tls 行（抽到 `packages/cli/src/tls-line.ts`）与 doctor 同口径。按用户裁定不加清除命令。
- **#94**：`CONFIG_KEYS` 递归到叶子（`security.tls.port|ca|caFingerprint|pins|sans`）；`isConfigKey()` 也接受 map
  条目（`security.tls.pins.<host:port>`，`configKeyPath()` 让带点的条目名保持一段）；`config get` 与 `config set`
  用同一校验，拼错给 did-you-mean，`set` 不再「保存成功但什么都没写」。`cafe root show` 在子节点尚未入网（无 ca.crt）
  时打印 `security.tls.caFingerprint`（expected）。
- **文档**：两份 README + SKILL：多地址 SAN / `--san` / 5 分钟检查、Test 的「经上行链路在线」、拒绝老化、重启后
  `router: loading`（0.1.5 原来缺的那一条）；spec v4-6 SAN 段。
- **验证（批 2）**：typecheck；**531 tests ×2**；`routing:eval` 67/67；web check + `build:web`；`test:release` 17/17；
  `test:claude-plugin` 5/5。本机 Root 已重启，doctor 全绿，`cafe config get security.tls.port` → 4778，三个会话已重连。
- **改了旧测试的两处期望**（行为按用户裁定改变，不是放松）：`host-address.test.ts`（#83 用例，上行链路在时 Test 为
  `online: true, via: "uplink"` 且仍带 `ECONNREFUSED`）、`doctor.test.ts`（"refusing plaintext links from"）。
- **仍需你本人**：推送与发版（建议 0.1.5 带上 #91–#94）；Discord 实测（附件私信、`/new`、6h 新 thread、稳态重启去重、
  回答途中重启）；ssh1 现场复核 #91/#92（Root 叶子已含所有本机地址；在 Root Network 页点 ssh1 的 Test 应显示黄色
  「在线（链路正常）· 直连 x 不通」）。
- **下一步候选（先 brainstorm/spec，没动）**：#18 只读 token（spec）；#27 Root 主动推送升级通知（Network 页的版本落后
  标注**已经有了**：横幅 + 警告色）；#71–#73；Web 标注「哪段加密」与局域网 https 一起出原型（Q120）；「移除一台离线
  机器」（Q119 B，未做）。

- **给测试者的复核清单**（纯文本，可直接转发）：

```
cafe 台账复核建议（2026-11-25，#91–#94）

1. #91：Root 重启后 openssl x509 -in ~/.cafe/tls/<host>.crt -noout -ext subjectAltName 应含本机所有 IPv4（en0 + utun）。
   不重启验证：cafe daemon renew-cert --san <名字>（会写进 security.tls.sans）；doctor 在缺地址时点名报 warn。
   回归测试：tests/tls-multi-address.test.ts。注意：你手工热换发时补的 SAN 不在配置里，以后的自动续期以「本机地址 +
   security.tls.sans」为准，VPN 地址只要在 utun 上就会自动带上。
2. #92：/api/daemons 里 TLS 子节点为 wss://；ws:// 的历史 knownDaemons 不再广播；清除 pin 回到子节点自报地址；
   Root 上 Test 一台「上行在、直连不通」的机器返回 online:true, via:"uplink", address, code。tests/tls-addresses.test.ts。
3. #93：明文探针一次后：10 分钟内 doctor fail，之后 warn「refused … Nm ago」且 doctor.ok 为 true，24 小时后消失；
   cafe daemon status 的 tls 行同口径。持续重试的明文 child 一直 fail。按 owner 裁定不加清除命令。tests/tls-refused-age.test.ts。
4. #94：cafe config get security.tls.port / caFingerprint / pins 可读；拼错给 did-you-mean；config set 用同一套 key；
   未入网的子节点 cafe root show 打印 expected 指纹。tests/config-keys.test.ts。
5. #27：Network 页的「版本落后」标注早已存在（横幅 + 警告色），剩余是 Root 主动推送升级通知，建议收窄。
```

### 2026-11-25 — 台账复核后三批：#90 乱码、#31 关、端口/后台会话、#33 Web 空转、#18 收窄、daemon 启动

- **一句话**：按 `../cafe_dogfooding/issue-20261119.md` 重新核对开放项（以代码为准），用户裁定「先修 #90、发版时机
  他定；#31 按同步写关闭；#18 去掉 Web 改 token；做批 1–3」。全部做完并提交，**未推送、未发版**（`git log
  origin/main..main` 查看）。上一轮的提交在本轮开始时已经在 origin 上。
- **#90（P1 数据损坏）**：`store.ts: scanBackward` 先把 64 KiB 块解码成字符串再拼半行，跨边界的中文/emoji 变
  `U+FFFD`。**比台账写的更早更广**：`f327922`（11-20）起 `readEventsPage` 就是这样读，所以 Web/CLI 详情首页、SSE 首页、
  追问的 history（交给 agent 的上下文）都受影响；`c607bd1` 又把它带到回填（**会把乱码写进 Root**）、recover、
  closingEvent。修法：携带原始字节、按 `0x0A` 切、整行解码。测试覆盖 64 个相位 × 四条读路径（修前 256 处损坏）。
  100k 中文事件 `readEventsPage(50)` 0.51ms。本机 `~/.cafe` 只有 2 个小 Thread，没触发。
- **#31**：补了判据 2 的回归测试：100 events/s 时 meta 每秒最多约 7 次（150ms 合并），变异检查（每事件写 meta）165 次被抓到。
  同步 append 按用户裁定不改 → 台账可关。
- **端口冲突**：`EADDRINUSE` 变成「TLS port 4778 is already in use … `cafe config set security.tls.port`」；
  `cafe daemon start` 不再等满 5s 只说 see log，而是立刻打印 daemon 的原因。
- **后台会话**：session-host 检测祖先进程 `claude[.exe] --bg-pty-host`，注册 `background: true`（可选字段，旧
  daemon 会丢掉）。Agents 页显示「后台会话（没有打开的终端）」+ 下线办法，`cafe agents` 显示 `claude·bg`。实测本机
  后台 orca 会话判为 true、前台为 false；**已在跑的 session-host 要等会话重载后才带上这个标记**。
- **#33（Web 空转）**：用 CDP 实测空闲页的主线程耗时。最大头是「进行中」小圆点用 `box-shadow` 动画，每帧重绘：
  Feed 174 → ~6 ms/s，活跃 Thread 207 → ~10 ms/s，Live 2.6 → 1.4。改成 `::after` + transform/opacity；
  Conversation 只让「已处理 X 秒」那段每秒刷新（`OutcomeText`），Live 的「X 秒前同步」独立刷新，搜索结果 30s。
  测试 `web-pulse` 保证无限动画只用 transform/opacity。虚拟列表没做（DOM 规模目前不是瓶颈）。
- **#18 收窄**：Web 不改 token。Root 的设置抽屉新增「加入另一台机器」（`cafe connect <主地址> --token <token>
  --ca-fingerprint sha256:…` + 复制），`cafe root show` 在 Root 上打印同一条命令；token 从不出现在 API。顺带修了
  `tokenHint`：≤4 字符的 token 原样显示，现在 12 位以下全遮。截图 `output/playwright/settings-join-1440.png` /
  `-390.png`（**待审**，这次没先出原型）。
- **daemon 启动（本轮实测发现）**：pi 模型运行时加载偶尔要 26–47s（平时 <1s），期间 daemon 不开端口 → Web/Agents/CLI
  全断。现在先开端口，router 后台加载，加载中到达的 Order 等它（路由结果不变）；`/api/health.routerLoading`、
  `cafe status`/`router status` 显示 loading，doctor 为 warn；加载中切换模型以新的为准。CLI：spawn 出的 daemon
  还活着就继续等（最多 60s，`CAFE_DAEMON_START_WAIT_MS`）；锁被另一个活进程持有（还在启动，或 session-host 抢先
  自动启动）就等它，不再报「did not start / already running」。实测 stop+start 连续两次都成功。
- **验证**：typecheck；**506 tests ×2**；`routing:eval` 67/67；web check + `build:web`；`test:release` 17/17；
  `test:claude-plugin` 5/5。本机 Root 已重启到新代码，doctor 全绿，三个会话都已重连。
- **仍需你本人**：审 `settings-join-*.png`；推送与发版（建议 0.1.5，说明见下）；Discord 实测（附件私信、`/new`、
  6h 新 thread、稳态重启去重、回答途中重启）；ssh1 升级后 `security.mode: tls` 并重启。
- **发布说明要点（0.1.5）**：#90 修复（中文/emoji 长对话的乱码，含跨机回填）；TLS Root 会拒绝明文连接的子节点；
  端口占用/daemon 启动的报错与等待；后台会话标记；Web 空闲 CPU 大降；Root 设置页「加入另一台机器」。
- **需要讨论 / brainstorm（没动代码）**：Web 局域网用 `http://…?token=` 仍是明文（#61 尾巴；https 要处理浏览器信任
  CA）；#27 全网升级提示（Network 页标出版本落后的机器）；#18 只读 token（需 spec）；#71–#73。
- **给测试者的清单**（纯文本，可直接转发）见本节末尾的代码块。

```
cafe 台账更新建议（2026-11-25）

一、请落状态
1. #16 → 已修。判据：按软约束接受（owner 5 次付费回归 5/5 首个工具调用是 cafe 命令）。
2. #84 → 已修。判据放宽为「白底 + 深棕线在 Chrome 深色标签栏下可辨」；圆角导致四角透明属于设计取舍。
3. #39 → 观察。domain guard 和 multicast 子任务暂不做，有误投实例时再记录。
4. #31 → 决定不改（写侧）/ 关闭。读侧判据已达成；判据 2 由 tests/metrics.test.ts「metadata writes under an event burst」覆盖（100 events/s 时 meta ≤ ~7 次/秒）；appendFileSync 同步写是有意的取舍。
5. #90 → 请按判据复核后关闭。修复提交 "fix(store): backward reads keep multi-byte text intact"。

二、#90 复核要点
1. 本条比原文更广：f327922（11-20）起 readEventsPage 就按块解码，Web/CLI 详情首页、SSE 首页、追问 history 都受影响，不只是 c607bd1 的三条路径。
2. 判据 1/2/3：tests/store.test.ts「keeps CJK and emoji text intact whatever byte the read boundary falls on」覆盖 64 个相位 × readEventsSince / readEventsPage / readOrderEvents / findLastEvent，修前 256 处损坏，修后 0。也请用你的 /tmp/utf8-real2.ts 复跑。
3. 判据 4：100k 中文事件 readEventsPage(50) 实测 0.51ms。
4. 你的机器上若已有被回填污染的 Thread（Root 上），请只读扫一遍：grep -rl $'\xef\xbf\xbd' ~/.cafe/sessions/ （正文本来就含 U+FFFD 的会误报）。

三、#18 请按收窄后的范围复核
1. Web 不再计划改 token（改 token 会让所有子节点同时掉线）。
2. Root 的设置抽屉有「加入另一台机器」：cafe connect <主地址> --token <token> --ca-fingerprint sha256:…，带复制按钮；cafe root show 在 Root 上打印同一条命令。
3. GET /api/settings 不含 token；tokenHint 对 12 位以下的 token 全遮（原来 ≤4 位的 token 会原样显示）。
4. 剩余：只读 token（需要 spec）。

四、#33 请实测后收窄
1. 空闲 CPU：用 CDP Performance.getMetrics 量空闲 10 秒的 TaskDuration。owner 实测 Feed 174 → ~6 ms/s，活跃 Thread 207 → ~10 ms/s，Live 2.6 → 1.4。主因是「进行中」圆点的 box-shadow 动画每帧重绘。
2. 已做：事件合并 set、无全量排序、ThreadCard memo、按需 tick（活跃 1s / 其余 30s）、Conversation 只刷新耗时文本。
3. 未做：虚拟列表（判据 5）。

五、#34 请按判据实测后关闭或收窄
已落地：announceRoot 并发 8 路 / 1.5s 超时；registry 增量写；snapshot 用精简 meta；Web 能分页加载更早的对话。

六、#61 请收窄为两项
1. perf:tls 基准（判据 5）。
2. 局域网 http://…?token= 打开 Web 仍是明文（服务端只认 Bearer，判据 7 的服务端部分已满足）。

七、新的可复核行为（不在台账里，测试时顺手看）
1. 同机第二个 daemon 的 TLS 端口冲突：cafe daemon start 立刻报「TLS port 4778 is already in use … cafe config set security.tls.port」。
2. cafe agents 里后台 Claude Code 会话显示 claude·bg，Agents 页显示「后台会话」。
3. 重启后 daemon 先开端口；cafe status 在 router 加载完前显示 router: loading；cafe daemon stop 后立刻 start 不再报 already running。
```

### 2026-11-24 — Discord 两个问题 + #89 + #31 冷路径（三批，均已提交）

- **一句话**：用户裁定 Q1=A、Q2=C(6h)、Q3/Q4 同意、Q5 按批 1→2→3，三批都做完，都是先 RED 再修。
  三个提交：`fix: Discord attachments and conversations …`、`fix(tls): a TLS Daemon refuses plaintext …`、
  `perf(store): recovery, backfill and closing reads …`（以 `git log --oneline -5` 为准）。**都没推送**。
- **批 1**：(1) `session-host.ts` 组 prompt 时漏了 `h.attachments`，Claude Code 会话收不到附件路径（Bridge/
  Codex TUI/pi 都有）；(2) `ThreadMeta.attachments` 现在收集每一轮的附件（按 id 去重，上限 50）；(3) 卡片时间
  改为 `lastActivityAt`（`format.ts: cardTime`）。**更正上一轮**：根本没有 `updatedAt` 字段，`lastActivityAt`
  一直有刷新，所以「追问不刷新」是查错了字段；真正的原因是卡片显示创建时间，加上 Discord 一个频道永远对应
  一个 Thread。(4) Discord：频道空闲 `newThreadAfterHours`（默认 6）后开新 Thread，`/new` 手动开新，`/new <问题>`
  直接提问（`discord-core.ts: newCommand/currentThread`，空闲时间取 daemon 上的 `lastActivityAt`）。
- **批 2（#89）**：`server.ts` 把 `req.socket.encrypted` 传给 `Daemon.accept()`；TLS 开启时，明文端口上的
  `daemon`/`peer` 握手一律拒绝，返回 `tls_required`（文案含 TLS 端口和修复步骤），`ui` 和 Agent 不受影响。
  Root 记录被拒的机器：`DaemonRecord.refused`、`/api/health.tls.refused`、doctor `tls-links`(fail)；同一台
  机器之后用 TLS 加入就会清掉。CLI `cafe doctor` 在 TLS 下不再明文带 token 探测 Root，改用 daemon 自己的
  视角。Network 页显示「未加密，已拒绝」和修复步骤；「在线」加了说明，「测试连接」改为「本机能连到它」（#83 第 4 点）。
  spec `v4-6-tls.md` §10.4；README / README_zh / SKILL 已同步。隔离实测（TLS Root 4851/4861 + 明文子节点
  4852）：拒绝、日志、doctor、Web 都正确；子节点切到 TLS 并重启后以 `wss://…:4862` 加入，拒绝标记清掉。
  截图 `output/playwright/network-refused-1440.png`、`network-refused-390.png`（**待你审核 UI**）。
- **批 3（#31）**：`Store.scanBackward()` 统一反向读；`readOrderEvents`（recover）、`readEventsSince`
  （回填窗口和 Root 端去重）、`findLastEvent`（closingEvent）读到需要的就停。子节点记录 `backfillSince`
  （旧键 `backfill` 照写，回退到旧版本不会崩），只发断线后的窗口（留 10 分钟时钟偏差余量），每批 500 条。
  10 万事件：全量读 197ms，新读法 0.08–0.17ms。**仍是全量读、决定不改**：短查询（少于 3 字）的搜索回退、
  一次性的搜索索引回填。`appendEvent` 同步写入维持不改（异步有丢数据风险）。
- **验证**：typecheck；**490 tests ×2**（471 → 490）；`routing:eval` 67/67；web check + `build:web`；
  `test:release` 17/17。本机 Root 已重启到新代码，doctor 全绿（`tls-links` ok）；Discord connector 已单独
  `cafe connector restart discord`（**connector 不会随 daemon 重启**，之前一直跑着批 1 之前的旧代码）。
- **用户同步问到的 orca#1**：不是残留记录。pid 43364 是一个**后台** Claude Code 会话
  （父进程 `claude --bg-pty-host /tmp/cc-daemon-501/…`，21:57 启动，cwd `~/code/skills/orca/Orca`），它的
  `cafe session-host`（pid 44276）也活着。要它下线：接回这个后台会话后退出，或在会话里 `/cafe off`。我没有动它。
  候选改进：Agents 页显示 pid 或「后台会话」。
- **台账口径（台账在仓库外，没改）**：#89 可以按判据复核；#31 可以收窄到「同步 append（决定不改）+ 短查询
  回退」；用户已同意 #16 关闭、#84 放宽判据后关闭、#39 改为观察，请测试者在台账里落状态。
- **仍需你本人**：审 Network 页两张截图；推送本地提交（`git log origin/main..main`）并决定是否发版；**ssh1 升级后必须
  `security.mode: tls` 并重启**，否则会显示「未加密，已拒绝」（发布说明加一句「TLS Root 会拒绝明文子节点」）；
  Discord 实测：附件私信（Claude Code 会话应能看到路径）、`/new`、隔 6h 的新 Thread、稳态重启去重、回答途中重启。
- **下一候选**：同机第二个 daemon 的 TLS 端口冲突只报 `EADDRINUSE 0.0.0.0:4778`，提示可以更友好（指向
  `security.tls.port`）；Agents 页标出后台会话；Web 通过 LAN `http://…?token=` 仍是明文（单独议题）；#33/#34
  虚拟列表与 snapshot 分页；#18 只读 token（需 spec）；#27、#71–#73（需 brainstorm）；TLS phase 2。

### 2026-11-24 (latest) — 台账复核后的两批修复：A 批 7 项 + B 批 TLS 入网（#79 #80 #81A）+ #16 回归

- **一句话**：按 `../cafe_dogfooding/issue-20261119.md` 复核开放项（以代码为准），用户批准「按推荐」后
  做完 A、B 两批，加上 #16 的付费行为回归（本 session 获准）。三个提交在本轮 handoff 提交之前：
  `fix: dogfooding batch A …`、`fix(tls): join by the Root's main address …`、`fix(cli): do not start a
  second daemon …`（以 `git log --oneline -5` 为准）。**都没有推送**。
- **A 批（全部先 RED 再修）**：
  - **#88** `daemon stop/restart/start` 先确认 daemon 属于当前 `CAFE_HOME`：`/api/health` 新增
    `homeId`（home 路径的哈希），旧 daemon 退回比较 host；空 home（没有 `config.yml`）直接拒绝。
    `loadConfig(home, { persist })`：只有 daemon（`runDaemon`）和 `config set` 才会生成 `config.yml`。
    测试 `tests/daemon-ownership.test.ts`（用假 HTTP 服务冒充别人的 daemon，绝不碰 4777）。
  - **#85** peer 断开时一并删掉订阅表里的空 key；metrics 新增 `subscribedThreads`。`tests/subscribers.test.ts`。
  - **#83** 新模块 `daemon/src/net-errors.ts` 的 `describeFetchError()` 读 `err.cause`。测试连接、
    保存地址都返回 `code` + 可读原因；保存时带 `verified`。Web 端 `web/src/hostReason.ts` 加 i18n
    `hostReasons` 翻成人话；不可达时不再显示「地址已保存」。截图
    `output/playwright/network-test-refused-1440.png`、`network-save-unverified-1440.png`（待你审核）。
    本机 DNS 是 fake-IP（任何名字都能解析），所以 ENOTFOUND 只用构造的错误测。
  - **#82** `barista start --agent codex --tui` 在 CLI 侧先做 probe；所有 `barista start` 都会等到
    注册成功，或者一启动就失败时报出 worker 自己的报错和日志路径并清理掉（等待上限
    `CAFE_BARISTA_START_WAIT_MS`，默认 15 s）。supervisor 连续 3 次快速失败（30 s 内退出）后停止重试，
    `WorkerInfo` 新增 `state/lastError/log`，并写进 `daemon.log`；再 start 一次会替换 failed 的 worker。
    `cafe doctor` 也会报 failed 的 Barista。
  - **#87** 顶层命令拼错给 Did-you-mean；`--json` 下所有错误都在 stdout 输出 JSON
    `{error,message,suggestions?}`，退出码 1（Commander 用 `exitOverride`）。
  - **#84** favicon 加了白色圆角底板（rx=5）。**偏差**：16px 下四个角像素是透明的，这是圆角造成的，
    不满足台账「四角 alpha 255」那条判据；深色标签栏下已清晰。要直角请说一声。
  - **#86** `/api/health` 新增 `startedAt`，metrics 新增 `*SinceStart` / `*Total` / `last*`；旧字段名保留一个版本（已获批）。
- **B 批（spec `docs/specs/v4-6-tls.md` §10.3，已获批「按推荐」）**：`root:` 永远填主地址；公开的
  `GET /api/tls` 返回 `tlsPort`，`bootstrap.ts` 的 `discoverTls()` 先走明文、失败再试 HTTPS（兼容
  `root:` 已经写 TLS 端口的旧配置）。未入网的子节点**完全不拨 Root**（`connectRoot` fail-closed），
  enrolment 按 5 s→5 min 退避（`timing.enrolRetryBaseMs/MaxMs`）。入网后 `url()` 是
  `wss://<advertise>:<tlsPort>`。`resolveDaemonUrl()` 统一处理上行、直连和 Root 的探测：明文地址
  会先查 TLS 端口再升级，绝不按明文拨号。探测通过 `daemonFetch()` 显式带上网络 CA（进程级信任库
  只装得下一个额外 CA）。doctor 新增 `tls` 检查；`/api/health.tls`；`cafe status` / `daemon status`
  多一行 `tls:`。测试 `tests/tls-join.test.ts`（7 个）和 `doctor.test.ts`。**行为变化**：直连 pin 的 key 从
  `<hostname>:<port>` 改成实际拨号的 `<address>:<tlsPort>`，旧 key 会重新 TOFU 一次。
- **#16 回归（付费，本 session 获准）**：在 cafe 仓库用 `codex exec --json -s read-only` 跑固定的 `$cafe`
  问题 5 次，**5/5 第一个工具调用都是 cafe 命令**（1 次 `cafe ask`、4 次 `cafe agents`）。建议把 #16
  按「软约束已按设计工作」关闭。顺带发现：Codex 沙箱会屏蔽 localhost，CLI 误以为没有 daemon，去启动
  第二个，报出误导性的 `EPERM daemon.stdout.log`。已修：只有 ECONNREFUSED 才自动启动，其他情况明确
  说连不上并提示沙箱。在真实沙箱里 Codex 仍然问不通 cafe，要么给 Codex 打开网络，要么让它走 `cafe mcp`。
- **验证**：typecheck；**471 tests ×2**（428 → 471）；`routing:eval` 67/67；web check + `build:web`；
  `test:release` 17/17。本机 Root 已 stop/start 到新代码：`tls: on :4778 (daemon links use wss)`，doctor
  全绿，cafe#1、orca#1 和 Discord connector 都重新连上了。
- **台账结论（台账在仓库外，没有改）**：#88 #85 #83 #82 #87 #86 #79 #80 #81A 可以按判据复核；#84 见上面的偏差；
  #81B 不是缺陷（npmjs 已有 1.4.4，CI `npm ci` 绿）；#16 建议关闭；#39 建议改成「观察」。
- **仍需你本人**：审 #83 的两张截图、#84 圆角；推送三个提交并决定是否发版（发布说明要写「pin 改为
  公钥指纹」和「`root:` 填主地址；未入网的子节点不再明文连接」）；**ssh1 子节点**要升级到新版本，
  并确认容器能出站访问 Root 的 4778，否则升级后会显示「还没加入网络」；真实 Discord 附件和重启去重
  （测试步骤见上一轮对话：附件私信、稳态重启、回答途中重启）。
- **用户审核结果（同日）**：#83 两张截图、#84 圆角、侧栏 240–420 都「当前没问题」，不改。
- **用户实测 Discord 附件私信，发现两个问题（下个 session 修，先 RED 再修）**：
  1. **Claude Code 会话 Barista 收到的问题里没有附件的本地路径**。Discord 图片随 follow-up 传过来，
     blob 已落在 `~/.cafe/artifacts/01M84JS89850YKJJYNJF0NB7Q7/01M86ZP905DBZ03VZWP84DKGVE-image.png`，
     但注入 Claude Code 的 `[cafe order …]` 提示里没有它，我是自己翻目录找到的。先查
     `packages/cli/src/bridge/session-host.ts` 和 `claude-plugin/hooks/register.ts` 组 prompt 时有没有用
     `order.attachments[].path`（pi 扩展和 Bridge 是怎么做的，可以对照 `buildPrompt`）。
  2. **Conversations 页「没看到这轮对话」，但数据其实在**：`GET /api/threads/01M84JS89850YKJJYNJF0NB7Q7`
     有 2 轮，两次 `order.replied` 都在。线索：(a) 卡片按设计用第一个问题当标题（「cafe 项目是做什么用的？」），
     追问不会生成新卡片；(b) snapshot 里这个 thread 的 `updatedAt` 是 `None`，所以追问没有把卡片顶到前面，
     还显示「10 小时前」；(c) `meta.attachments` 是 0，卡片没有 📎。先确认用户看的是哪个页面、哪张卡，
     再修 (b)(c)：追问应该刷新 `updatedAt`，追问里的附件也要进 thread 的 meta。
  - 稳态重启去重和「回答途中重启」还没测。
- **发布说明草稿（发版时用）**：
  - TLS 的对端 pin 由「证书指纹」改为「公钥指纹」：证书自动续期时公钥不变，所以 pin 不会再失效；旧的证书 pin
    会在第一次连接时自动升级，不需要手动处理。
  - `root:` 填 Root 的主地址（例如 `192.168.1.10:4777`）。子节点从主地址取得 CA 和 TLS 端口后走 `wss`；
    还没加入网络的子节点不再走明文连接，`cafe doctor` / `cafe daemon status` 会显示原因。子节点要和 Root
    一起升级，并且要能访问 Root 的 TLS 端口（默认 4778）。
  - `cafe daemon stop/restart` 只操作当前 `CAFE_HOME` 的 daemon；`barista start` 会等到注册成功，失败时直接报原因；
    `/api/health` 的 metrics 新增带口径的字段名（旧名保留一个版本）。
- **下一候选**：Network 页把「在线（它连着我）」和「地址可达（我连得到它）」分开显示（#83 第 4 点，没做）；
  CLI `cafe doctor` 的 root 探测仍用明文带 token（应改为读 daemon 自己的状态）；#71/#72 brainstorm；
  TLS phase 2；snapshot 分页 / Web 虚拟列表。

### 2026-11-24 (late) — TLS：续期 × pin × SAN 互相打架的 7 个缺陷已修；#62 侧栏可调宽；CI

- **一句话**：昨夜 #61 的「自动续期 + 每 peer 叶子 pin + 精确 SAN」三项彼此冲突，只有在真实滚动网络里
  才会暴露；连同三条救援路径一共修了 **7 个真实缺陷**，每个都先用一次性实验确认、再写会失败的测试。
- **为什么修。** 全部先做一次性实验确认、再写会失败的测试（RED），最后修复：
  1. **自定义 `checkServerIdentity` 关掉了 SAN 校验。** Node 只要收到这个选项就**替换**默认身份校验，
     不会叠加。于是 pin 检查让每条 Daemon↔Daemon `wss://` 都跳过了 SAN：实测「签给
     `somewhere.invalid` 的叶子拨 `127.0.0.1` 被接受」。`trust.ts` 新增 `pinnedIdentityCheck`：先跑
     Node 的 `tls.checkServerIdentity`，再比 pin。测试 `tests/tls-pinned-san.test.ts`（并把旧行为作为
     回归基线钉住）。
  2. **续期会换密钥 → 轮换当天全网被 pin 拒绝。** `issueLeaf` 每次都新生成 RSA 密钥，而 pin 钉整张证书；
     任何一次续期（启动窗口 / 6h tick / `renew-cert`）都会让已 pin 的 peer 全体拒绝，fail-closed 下没有
     明文救援。现在 `issueLeaf(ca, sans, days, key?)` **复用原密钥重签**（child 可只发 SPKI 公钥回来），
     `ensureLeaf` / `renew` / `POST /api/tls/leaf` / `cafe daemon renew-cert` 全链路传递。测试
     `tls-key-continuity`、`tls-renewal-keeps-key`、`tls-peer-pin` 的「真续期后不断连」用例。
  3. **pin 改钉公钥（SPKI）而非整张证书。** 证书指纹每次续期都变、公钥不变。旧证书 pin 在其叶子未变时
     仍被接受，并在该次连接里**就地升级**为公钥 pin（`checkPeerPin` 返回 `upgrade`），升级不会锁死已有
     网络。`certs.ts`: `keyFingerprintOf`。
  4. **`POST /api/tls/renew` 只换内存不落盘。** 重启后又回到旧（可能将过期的）叶子。现在走
     `tlsContext.renew`，写穿透到磁盘，返回的仍是证书指纹。
  5. **`ensureLeaf` 不检查签发者。** 只要 SAN 与有效期合适就保留叶子，哪怕它是另一个 CA 签的。子节点
     在临时本地 CA 上启动、之后入网真实 CA，就会永远带着一张没人接受的叶子，重启也修不好。现在
     `issuedBy()`（`certs.ts`）不匹配就重签（保留密钥）。
  6. **文档里的 enrolment 重试根本不存在。** `bootstrap.ts` 写着「Root 不可达时用临时本地 CA，下次拨号
     前重试 enrolment」，但没有任何重试：先于 Root 启动的子节点永远停在临时 CA（`network` 恒 false），
     永远连不上。现在 `daemon.startEnrolmentRetry()`：立即试一次，之后按叶子检查 tick 重试；
     `tlsContext.enrol` 取真实 CA、用原密钥重签叶子、翻转 `network`、重连 Root。
  7. **`cafe daemon renew-cert` 在 daemon 停着时会换密钥**（同样打掉 pin），现在复用磁盘上的密钥。
- **新增命令 `cafe host pin [host:port] [--clear]`。** 旧拒绝信息让人跑 `cafe connect --reset-pin`，这参数
  根本不存在（全仓只有这一句文案）。现在真正能清除 pin：运行中的 daemon 走 `POST /api/tls/pins`
  （热生效），同时改写 `config.yml`。`tests/tls-cli.test.ts`。
- **验证。** typecheck；**428 tests ×2**（407 → 428，新增 4 个测试文件 + 21 个用例）；`routing:eval` 67/67；web
  check + `build:web`；`npm run test:release` 全绿。用户 Root 已重启在新代码上（4777 + 4778，
  `:4778/api/health` 返回 200），叶子与重启前**逐字节相同**（89.6 天），本机 `pins: {}` 为空。
- **真实模型基线（本轮已获准付费，`magpie/group/smart`，67 题 × 2 次）**：两次采样分别
  **133/134 = 99.3%**（p50 3718ms，p95 5546ms，1 个不稳定用例）与 **134/134 = 100%**（p50 3802ms，
  p95 5983ms，3 个不稳定用例）；两次都 0 fallback。波动全部落在无明确 owner 的短句上
  （`what is the meaning of life`、`帮我随便看看`、`hello`），top-k 在 docs/db/search/mobile 间摇摆。
  提交的 `docs/eval/routing-2026-11-24.json` 是第二次；#39 per-target 变体落地后的新基线，
  旧的 2026-11-21 基线（124/126）仅作历史对照。
- **spec / 文档。** `docs/specs/v4-6-tls.md` 新增 §10.1 与 §10.2（as-built 记录全部 7 项）；README /
  README_zh / SKILL 的 TLS 段改为「续期保留密钥、公钥 pin、`cafe host pin --clear`」。
- **#62 侧栏可调宽（用户早先要求「加 1/4」）。** 宽度收成单一来源 `--nav-width`（默认 300px，
  240–420 可拖）；`Shell.tsx` 用 `w-[var(--nav-width)]`，宽屏 drawer 的
  `calc(100vw - var(--nav-width) - 680px)` 自动跟随。拖拽手柄在侧栏右边界（`role="separator"`，
  方向键 ±16px、Home/双击复位），宽度存 `localStorage["cafe.nav.width"]`，`max-md` 下隐藏手柄。
  侧栏窄于 290px 时用容器查询隐藏 kind tag，让 Agent 名先显示。测试 `tests/web-nav-width.test.ts`
  锁住「不许再出现第二处 `240px`」。浏览器实测：1440/1920 拖拽与复位、刷新保持、390 移动端无手柄、
  drawer 几何 `1920-420-680=820px` 正确。截图 `output/playwright/nav-1440-360.png`、
  `nav-1920-360.png`、`nav-390.png`（供你复核样式）。
- **CI（新增）。** `.github/workflows/ci.yml`：typecheck、全量测试、`routing:eval`、web check/build、
  `test:release`；Claude plugin 测试单列一个 job，runner 上没有 `claude` 时跳过而不是红。
- **仍需你本人**（与上一批相同）：真实 Discord attachment DM + 重启去重；付费模型运行逐个批准；推送 +
  发版。CI 第一次运行要等你推送后才会触发。
- **下一候选**：snapshot 分页（`/api/threads?before=` 已有，Web「加载更早」可用）；`appendEvent`
  异步化（有丢数据风险，我倾向不做）；#71/#72 团队与编排（需 brainstorming + spec）；TLS phase 2
  （mTLS、ECDSA）；#18 token 写入。

### 2026-11-24 (night) — TLS hardening, Web小修, 测试去抖, 打包/ sim 修复

- **Current checkout.** `git status --short --branch`、`git log --oneline -6`
  到达时先看；本轮在 `0eec58a` 之后新增 4 个提交（`fix(web): crisp cup favicon…`、
  `fix(tls): renew leaves before expiry…`、`fix: keep scratch daemons off the TLS port…`、
  `fix(tls): require an exact SAN match…`）。**已全部推送到 origin/main 与否以 `git log origin/main..main` 为准**；本轮没有推送（用户自己推）。工作树干净。
- **TLS 修了三个真实问题（都有 TDD 测试，每个都先看 RED）**：
  1. **叶子到期炸弹**：叶子 90 天，唯一续期手段是手动 `cafe daemon renew-cert`；
     `ensureLeaf` 只在 SAN 变化时重签，重启也不会续。现在：启动时若叶子进入
     **21 天窗口**就重签；运行中的 Daemon 每 **6 小时**检查一次（`timing.leafCheckIntervalMs`，
     测试可调），续期后通过 `setSecureContext` 热换并**写回磁盘**；无 CA key 的子节点
     向 Root 请求，Root 不可达则下次 tick 重试。文件：`tls/store.ts`（`leafNeedsRenewal`）、
     `daemon.ts`（`startLeafRenewalCheck` / `tlsContext.renew`）、`index.ts`。
     测试：`tests/tls-lifecycle.test.ts`、`tls-renewal-predicate.test.ts`、`tls-runtime-renewal.test.ts`。
  2. **per-peer 叶子 pin 从未被调用**：`security.tls.pins` 只有纯函数 `checkPeerPin` 和单元测试，
     没有生产调用者。现在 daemon-to-daemon 的 `wss://` 连接传 `checkServerIdentity`：首次见到叶子
     按 `host:port` 记录（TOFU，落盘 config），之后叶子不同即拒绝并打印双方指纹。
     文件：`daemon.ts` `linkOptions(peerAddr)` / `recordPeerPin`；测试：`tests/tls-peer-pin.test.ts`。
  3. **SAN「覆盖」判断是子串匹配**：`IP Address:127.0.0.1` 会命中 `127.0.0.10`，`DNS:desk` 命中
     `desk.example`，改地址后保留旧叶子、连接被 ALTNAME 拒绝（正是 SAN 要防的）。现在 `sanCovers()`
     做整项精确匹配；`advertise` 同时剥 IPv6 方括号。文件：`tls/certs.ts`、`tls/store.ts`；
     测试：`tests/tls-san-coverage.test.ts`。
- **Web 小修（用户当场批准）**：#74 favicon 从内联 ☕ emoji 换成 `packages/web/public/icon.svg`
  （与侧栏同一只杯子，线描，无 `<text>`）；#63 omp 标签从 `oh-my-pi` 改为 `omp`（中英两处）；
  #64 ≥1920px 时隐藏正文的「状态/参与/轮次/路由」摘要格（`.thread-summary`），右侧 rail 只留
  状态与参与——thread id（header 已有）和投递日志（正文 Disclosure 已有）不再重复。
  测试：`tests/web-icon.test.ts`；浏览器实测：1440 显示摘要格无 rail，1920 反之，标签显示 `omp`。
- **打包/脚本回归（TLS 批次引入）**：`scripts/test-release.mjs` 与 `scripts/sim-hosts.sh` 写的临时
  config 没有 `security` 块，落在默认 `tls` + 固定 4778；只要本机跑着真实 Root，`npm run test:release`
  就在 `daemon start` 挂 `EADDRINUSE 0.0.0.0:4778`，sim-hosts 三个 daemon 也会互抢。两处都改为
  `security.mode: plaintext`；`tests/scratch-configs.test.ts` 锁住。
- **测试去抖 #78**：connector 崩溃重启用例在 `restarts: 1` 出现的瞬间读日志，与重启子进程的首个
  heartbeat 写入竞态（约 1/25）。改为等日志里真有 heartbeat；fixture 故意把首次心跳延后 1.2 s，
  让竞态每次必现而不是偶发。
- **验证**：`npm run typecheck`；**407 Vitest 测试**（77 文件）；`npm run routing:eval` **67/67**；
  web `check` + `build:web`；`npm run test:release` **17/17**。用户 Root 已重启在新代码上
  （4777 + 4778，pid 142），真实叶子 89.7 天，CA 约 10 年。
- **仍需本人（本 session 没做）**：真实 Discord attachment DM + 重启去重；每个付费模型运行单独批准；
  推送 + 发版仍是用户自己。
- **本轮没动**：`appendEvent` 仍同步 `appendFileSync`（异步化有丢数据风险，属性能项，见 §7）；
  snapshot 仍固定 200（`/api/threads?before=` 已分页，Web「加载更早」可用）；Web 列表虚拟化；
  #71/#72 团队编排；TLS phase 2（mTLS、ECDSA 叶子——`node-forge` 无 EC keygen）。
- **Dogfooding ledger is stale.** `../cafe_dogfooding/issue-20261119.md` still lists #61 (TLS), #77
  (stale pin on clear — fixed in `538014e`, `tests/host-address.test.ts` covers it) and #78 (connector
  restart wait — fixed this batch) as 未决, and #63/#74/#64 as 未决. That file lives outside this repo
  and was not edited; trust the code and this handoff over the ledger for those rows.
- **Suggested skills**：`superpowers:test-driven-development`（本轮全部如此）、`playwright`（UI 实测）、
  `cafe`（网络诊断）。

### 2026-11-24 (later) — per-target questions (#39) and TLS (#61) implemented

- **Current checkout.** `git status --short --branch` and `git log --oneline -5`
  on arrival; the latest subjects are `feat: per-target sub-questions (#39) and
  TLS transport (#61)` and `fix: pass the Discord dedupe nonce in the single
  options object`. The Discord-status branch was fast-forwarded into `main`
  first, so `main` carries everything. Nothing is pushed.
- **#39 implemented** (spec `v4-7-per-target-questions.md`, now marked
  implemented). `Order.variants` / `RoutingDecision.variants` are optional maps
  keyed by agentId. `dispatch()` sends each target only its own text and strips
  the map; history and the recorded Order keep the shared `body`. The rules
  router splits only an explicit two-clause structure, verbatim, and only when
  the clauses point at different Agents; otherwise a shared-body multicast. The
  LLM router keeps model variants for real multicast targets only. Tests:
  `tests/per-target-questions.test.ts`, `tests/router-control.test.ts`, plus an
  eval case in `tests/routing-fixtures.ts`. Rules baseline **67/67**.
- **#61 implemented, phase 1** (spec `v4-6-tls.md`, now marked implemented with
  honest boundaries). New `packages/daemon/src/tls/` (`certs.ts`, `trust.ts`,
  `store.ts`, `bootstrap.ts`). A second `https` listener on
  `security.tls.port` (default 4778) shares the handlers with plaintext 4777.
  Fail-closed, SAN + a separate per-peer pin, TOFU-with-fingerprint enrolment,
  hot renewal via `SNICallback` + `setSecureContext` (`cafe daemon renew-cert`).
  `?token=` removed. `cafe root show` prints the CA fingerprint;
  `cafe connect --ca-fingerprint` validates before writing. Node floor is now
  **≥ 22.19**. Tests: `tests/tls-*.test.ts` (certs, trust, server, client, child,
  bootstrap, renew, cli, untrusted, security-token).
- **Leaf keys are RSA-2048, not ECDSA.** `node-forge` 1.x has no EC key
  generation. Documented in the spec; moving to ECDSA is a later change.
- **Discord nonce fixed and verified in the adapter.** `discordjs.ts` now sends
  one options object; `tests/discord-connector.test.ts` drives the real send path
  with a fake client and a fake module. The local connector was restarted and
  reports `connected`; the installed `@cafe/connector` is a symlink to this repo,
  so it runs the fixed adapter.
- **Live state.** The user's Root was restarted on this code: listening on 4777
  (plaintext, Web UI + loopback) and 4778 (TLS), `~/.cafe/tls/` has `ca.crt`,
  `ca.key`, `<host>.crt`, `<host>.key`, and `cafe root show` prints the
  fingerprint. The Discord connector was restarted and is `connected`.
- **Still needs a person.** Real Discord **attachment** DM and a real
  **restart/replay** deduplication check (the code path is unit-tested; a live
  bot round trip needs the owner). Any **paid real-model** run (routing sample or
  TUI Bridge) still needs its own approval.
- **Verification.** Typecheck, web check + `build:web`, **391 Vitest tests ×3**,
  routing eval **67/67**, packed release smoke **17/17**. Three team cases stay
  blocked and unscored. The Claude plugin was unchanged.
- **Suggested skills.** `cafe` for live status, `playwright` for Web checks,
  `superpowers:test-driven-development` for follow-ups. TLS phase 2 (mutual TLS,
  ECDSA leaves) is the natural next design step if the owner wants it.

### 2026-11-24 — Discord live test and Connectors in Agents

- **Current checkout and runtime.** Check `git status --short --branch` and
  `git log --oneline -5` on arrival. The follow-up batch groups Discord install,
  status and UI fixes with the approved spec decisions. The local Root and Discord
  connector were restarted after the changes. A read-only handoff check returned
  Root `0.1.4` healthy and Discord `connected`.
- **Real Discord verification.** A private text DM went through the local
  connector, reached a Barista, and got a reply. The owner confirmed the round
  trip. DMs and attachments are enabled locally with a single-user allowlist.
  A real attachment DM and restart/replay deduplication remain to be tested.
- **Where to look.** The Agents page and expanded Agents sidebar share one poller.
  Both show connectors on the daemon serving the page and label Discord as
  `Discord Connector`. The separate Network panel was removed. Browser checks
  covered both placements and recovery from a failed status refresh. For the
  status contract see `packages/daemon/src/connector-status.ts` and
  `tests/connector-status-api.test.ts`. For install, attachments and Discord
  readiness tests see `tests/connector.test.ts` and `tests/discord-connector.test.ts`.
- **Adapter follow-up.** `packages/connector/src/discordjs.ts` still passes the
  nonce as a second argument to `send`. The installed discord.js takes one options
  object. Correct that call and verify real replay deduplication before relying on
  it. Connection state already tracks gateway reconnect, resume and disconnect.
- **Approved designs.** [TLS #61](../specs/v4-6-tls.md) and
  [per-target questions #39](../specs/v4-7-per-target-questions.md) are approved
  and awaiting implementation. Start from the recorded decisions. For TLS, keep
  CA trust bootstrap and per-peer identity pinning distinct and preserve SAN
  verification. Agent teams #71/#72 and Orca integration #73 are separate work.

- **Verification.** Root and Web typechecks, Web build, 342 Vitest tests, 65/65
  offline routing cases, and 17 packed release checks passed. Three team cases
  remain blocked and unscored. The Claude plugin was unchanged in this batch.
- **Suggested skills.** Use `cafe` for live status, `playwright` for Web checks,
  `superpowers:systematic-debugging` and `superpowers:test-driven-development`
  for the nonce follow-up, and `superpowers:writing-plans` for the approved specs.

### 2026-11-23 — Discord connection status in Web

- Network → External connections lists connectors on the current node. Discord
  readiness comes from the current connector process. The read-only
  `/api/connectors` response contains names and status only.
- The local daemon and Discord connector were restarted. A real browser showed
  Discord as connected. The fake Discord DM test verified that the resulting
  Thread enters the Web snapshot with Discord provenance. Real DM delivery is
  left for the owner to test.
- Typecheck, Web check and build, and 342 Vitest tests passed.
- The Web panel keeps the last successful status during refresh failures and
  marks it as stale. It pauses polling in hidden tabs and announces state
  changes to screen readers. Browser verification covered an authorization
  error followed by recovery. The local daemon was restarted after the change.

### 2026-11-23 — design decisions and private Discord attachment checks

- The owner approved all decisions in the TLS and per-target question specs,
  including SAN validation plus fingerprint pinning. Both are pending implementation.
- The owner's existing Discord bot is used in DMs. The local Cafe connector list
  was empty and its Discord config did not exist. The bot's host or integration is
  needed to enable attachments on the intended instance.
- The Discord adapter now rejects redirects during attachment downloads. An
  attachment-only DM uses a short Order body and keeps file bytes in the attachment.
  Verified with a fake Discord platform and a loopback Cafe daemon. Typecheck, the
  full Vitest suite (340 tests), and offline release smoke (17 checks) passed.
- The local Discord connector is now installed. `allowDMs` and `allowAttachments`
  are enabled. A bot token is configured and the connector is stopped while the
  owner supplies the Discord user ID for `allowUsers`.
- Install the Discord dependency before linking the Cafe SDK, since npm prunes
  those links. Resolve `discord.js` from the installed connector directory. The
  local install loads the entry and the real adapter without a Discord login.
  Typecheck, 341 Vitest tests, and 17 release smoke checks passed.
- Real login and reply delivery remain unverified. Follow-ups in the adapter are
  reporting pre-ready login rejection and passing the nonce in the single
  message options object accepted by discord.js.

### 2026-11-23 (later) — release-review fixes, Discord attachments/nonce, two specs

**Current state of this batch.** The review fixes, Discord changes, and specs were
committed separately. The local Root was restarted after this batch.

**Implemented.**

1. **#65 Origin is now same-origin, not same-hostname.** `originAllowed()` compares
   the Origin's scheme + host + port against the `Host` header the request arrived
   on, and still requires the host to be one this machine answers to. A different
   port or scheme on a trusted name is refused. Two new cases in
   `tests/security.test.ts`.
2. **#75/#76 address handling.** `cafe connect` and `cafe root set` validate with
   `assertDaemonAddress()` **before** writing config. `setHostAddress(…, null)`
   falls back to the verified address instead of keeping the stale pin, and a pin is
   broadcast only after the reachability probe records it in `knownDaemons`
   (`verifiedAddress()` now requires `knownDaemons[host] === pin`). mDNS and
   `url()` share one formatter (`advertisedAddress()`), so `advertise: host:port` can
   no longer produce `host:port:port`. Tests in `tests/host-address.test.ts`,
   `tests/cli.test.ts`, `tests/address.test.ts`.
3. **#60/#31 follow-up and cancellation.** `daemon.closingEvent()` reads a turn's
   `order.closed` from the Thread file, and `stream()` replays it when the bounded
   200-event page did not contain it — so `cafe wait` on an old turn finishes. A
   failed cancel is reported as `could not cancel it (…)` instead of claiming the
   question was cancelled. Tests in `tests/events.test.ts`, `tests/cli.test.ts`.
4. **#69 cache correctness.** Vite now emits content-hashed asset names, and the
   server marks a file `immutable` for a year **only** when its name carries a
   hash; everything else is `no-cache`. Tests in `tests/static-assets.test.ts`.
   `packages/web/dist` was rebuilt, so `web/index.html` now points at hashed files.
5. **Discord attachments + outbound nonce (#28 leftovers).** `allowAttachments`
   (default off), `attachmentHosts` (default `cdn.discordapp.com`,
   `media.discordapp.net`, exact match, https only) and `attachmentMaxMb` (default
   25) in `readConfig()`/`useReason()`; an attachment-only message is accepted when
   enabled. On the inbound path the connector downloads via
   `DiscordPlatform.download()`, uploads through `CafeHttpClient.uploadAttachment()`
   and sends metadata only — file bytes never enter the Order body. Outbound chunks
   carry a stable `sha256(eventId:index)` nonce and the discord.js adapter passes
   `enforceNonce`, so a crash-recovery resend cannot double-post. Tests in
   `tests/discord-connector.test.ts` (fake platform, 11 cases).
6. **Two specs, decisions complete, no code:** [`v4-6-tls.md`](../specs/v4-6-tls.md)
   (#61: two ports, Root CA, TOFU + fingerprint pin, fail-closed, hot renewal;
   Q1–Q5 with recommendations) and
   [`v4-7-per-target-questions.md`](../specs/v4-7-per-target-questions.md) (#39:
   optional `Order.variants` map keyed by agentId, shared `body` fallback, history
   records the shared body; Q1–Q4).
7. **Test helper fix.** `waitFor()` treats a throwing predicate as "not yet" (the
   supervisor runtime file is written after the predicate first runs); the whole
   suite had one flaky failure from this, now three consecutive green runs.

**Verification.** Typecheck, web `check` + `build:web`, **338 tests ×3**, rules
eval **65/65**, packed release smoke **17/17**. Local Root restarted on this code.

**Decision status.** The owner approved both specs after this batch. The decisions
are recorded in each spec. Implementation is pending.

**Still open.** Real Discord end-to-end (needs the bot token + Message Content
intent; attachment download needs the connector restarted with the new config);
Web virtualization, snapshot paging, #27 network-wide announcements, #18 token
management, Q88/#16 paid runs (each needs its own approval). #62/#63/#64/#74 Web
changes still need an approved prototype.

### 2026-11-23 — Wave 1+2 dogfooding batch

**Current state.** The batch is in two local commits. Find them by the subjects `fix: close the browser-facing auth hole, bad daemon addresses, and unicast hangs` and `fix: refuse unknown /api/baristas fields instead of ignoring them`. The local Root was restarted after the follow-up fix and still reports `0.1.4`. A read-only health check during this handoff confirmed it is serving and exposes the new listener, connection, and hint metrics. The restart mentioned in the previous batch is no longer pending.

**Implemented.** #65 adds a Host check for loopback requests and Origin checks for HTTP writes and WebSocket upgrades. Loopback still skips tokens. The follow-up commit rejects unknown Barista start fields before reaching the supervisor. #75/#76 add Root-side address overrides in the CLI and Network page, filter child addresses sent to peers, and keep a malformed saved Root address from crashing the Daemon. #60 adds the unicast deadline, `ask --timeout`, interrupt cancellation, and `--replace`. Wave 2 covers connector exit handling and test synchronization, CLI diagnostics, capped daemon logs, FTS and hint costs, static assets, connection metrics, and bounded Thread reads (#31, #56–59, #66–70). See the commit diffs and the sibling ledger `../cafe_dogfooding/issue-20261119.md` for details.

**Verification from the batch.** Typecheck, web check/build, 320 Vitest tests, rules eval 65/65, packed release smoke 17/17, and Claude plugin tests 5/5 passed. The final Barista validation fix was followed by a full 320-test run and a live check confirming rejection with no new worker. The initial live probe had started the default pi worker because unknown fields were silently dropped. That worker was stopped. `perf:store` added zero FTS rows for 1,000 heartbeats and measured the grouped hints query at 51.5 ms versus 458.6 ms for the old row-fetch path in the same synthetic 200k-row run.

**Review before the next release.** The following are from a source check during handoff. Keep new regression checks in isolated `CAFE_HOME` instances.

- **#65.** Review full Origin matching, including scheme and port. The current comparison uses the origin hostname. Existing tests and live checks covered the original cases. See `packages/daemon/src/server.ts` and `tests/security.test.ts`.
- **#75/#76.** Verify `--clear` restores the advertised or learned address and propagates the change across multiple Hosts. The current clear branch leaves the previous URL in the in-memory record. A manually pinned address can be shared without a reachability probe. `cafe root set` writes config before the live API validates it, and mDNS still formats `advertise` separately. See `packages/daemon/src/daemon.ts`, `packages/daemon/src/index.ts`, and `packages/cli/src/main.ts`.
- **#60/#31.** CLI cancellation is best-effort and can report success after a failed cancel request. Test that an SSE subscriber following an older Order can finish when its terminal event is outside the 200-event replay window. Synchronous event appends remain. See `packages/cli/src/main.ts` and `packages/daemon/src/server.ts`.
- **#69.** The built JS/CSS paths are stable and the server marks them `immutable` for one year. Verify an upgrade with an already-warm browser cache and align the cache policy with the filenames. See `packages/web/vite.config.ts` and `packages/daemon/src/server.ts`.

**Agreed next work.** #61 TLS gets its own design and rollout round. #72 is a draft and offline eval coverage only. Three team cases are blocked and excluded from the 65-case score. Review the proposed collect, parallel sub-Order and direct-leader clarification semantics before implementing them. #71 team/channel design and #73 Orca integration are separate efforts. See [`v4-5-agent-teams.md`](../specs/v4-5-agent-teams.md).

**Still open.** #62/#63/#64/#74 Web changes need an approved prototype. Web virtualization, snapshot paging, #39 per-target questions, #27 network-wide announcements, and #18 token management remain on the backlog. Real Discord end-to-end needs a supervised test in an allowlisted channel with Message Content intent. Use a fresh bot token via secure local configuration. Q88/#16 real-model runs still need separate approval per paid run.

**Done on 2026-11-23 in the dogfooding + Discord batch** (the user asked to work the `cafe_dogfooding/issue-20261119.md` ledger by priority against the current code, decide fixes on their own judgement, skip anything needing a person, and hand off; they went to rest):

1. **#55 (claude install lies)** — `cafe claude install` now sets exit 1 when any `claude plugin ...` command fails and prints "the plugin is not registered"; `cafe commands status` asks `claude plugin list` (`claudePluginState()`) instead of trusting the `CAFE_HOME/claude-marketplace` folder, so a failed install reads `missing`/`unavailable`, never `installed`. Tests: `tests/commands.test.ts` (fake `claude` on PATH, marketplace-without-registration, broken binary → exit 137).
2. **#6 (test flake)** — the remaining `bridge.test.ts > a cancel …` failure was a real fixture race: the fake Codex app-server dropped `turn/interrupt` when it arrived before the SLOW turn registered its waiter, so the turn never completed. Fixed in `tests/fixtures/fake-codex.mjs` with an early-interrupt set. **11 consecutive `tests/bridge.test.ts` runs green, and the full suite green 3× at 276 tests (plus 4× at the 271-test state before the Discord tests)**.
3. **#28 Discord (real platform)** — `packages/connector/src/discord-core.ts` (platform-independent core: allowlist filter, `requireMention`, `allowDMs`, `@everyone` rejection, chunking to 2000 chars, idempotent event → Order → SSE follow → reply) + `discordjs.ts` (real adapter, `discord.js` imported lazily, never Node's global WebSocket) + `packages/connector/discord/` manifest. **Unit + end-to-end tests with a fake platform** (`tests/discord-connector.test.ts`). `cafe connector install` installs `discord.js` into the connector's own dir (`CAFE_CONNECTOR_SKIP_RUNTIME=1` for offline). **A real Discord run is left for a supervised session** (needs the bot token + Message Content intent).
4. **#28 connector supervision + packaging (the known issue the user asked about)** — connectors now run under a foreground `cafe connector supervise <name>`: unexpected exit → backoff restart; >5 exits/60 s → status `crashed` (no infinite loop); stop signals the whole process group. `run.json` carries the supervisor pid + `childPid`. The `@cafe/connector` SDK **ships in the release package** (`connector/`, JS bundles + the Discord connector), so `cafe connector install` resolves it from a published cafe; `linkSdkPackages` finds the bundled copy. Tests: crash-then-recover, crash-loop give-up; release smoke installs the packaged Discord connector.
5. **#34/#31 scale** — FTS5 **trigram** search index (`search_index`) maintained on `recordEvent`, backfilled at startup for Threads that predate it; `search()` uses the index for 3+ char queries and falls back to the JSONL scan for shorter ones. `saveRegistry` only rewrites changed rows (a version bump alone skips row writes). `staleThreads` filters status in SQL; `deleteThreads` is one transaction. In-memory `metas`/`knownOrders` are **LRU-bounded** (`CAFE_META_CACHE_MAX` 2000, `CAFE_KNOWN_ORDERS_MAX` 10000; 0 disables). Benchmark (`npm run perf:store`, 2000×20 index): index build 320 ms, **FTS query 0.3–0.6 ms vs ~90–105 ms scan**; `tests/cache-bounds.test.ts`, search tests in `tests/retention.test.ts`.
6. **#33 web store** — `appendEvent` now batches a burst into one `set()` + one array copy (was `[...events, env]` per event), dedupes by id. Web `check` + `build:web` pass.
7. **`cafe skill install --dry-run / --force`** — repoints a stale link to another checkout instead of "remove it to relink" (from the ledger's "confirmed not a defect" note).
8. **Verification**: typecheck; web check + `build:web`; **276 tests ×3 (plus two more full-equivalent runs, 11× bridge alone)**; `routing:eval` 63/63; `test:release` **17/17** (packaged Discord connector installs, SDK links). `npm run perf:store` numbers above.
9. **Remaining from that batch**: real Discord end-to-end, the paid Q88/#16 TUI Bridge runs, #39 per-target sub-questions (needs a wire spec), Web virtualization (#33), and snapshot paging (#34). The feature commit is `feat: Discord connector, connector supervisor and packaging, FTS search, honest claude install`. The connector is opt-in and needs local bot configuration. The restart deferred at that handoff was completed in the later Wave 1+2 batch above.

**Done on 2026-11-21 in the UI / reliability batch** (the user reviewed the web UI and the dogfooding ledger, chose to finish the agreed plan, asked for parallel subagents, and went to rest; Q2 was revised to "one intuitive `/cafe` across Claude/pi/omp, rename the inconsistent group"; Q3 = observability only, no per-target sub-question wire change):

1. **Web UI (user-requested)**: sidebar Agent rows no longer render a `⋯` button (it fell onto an implicit second grid row). Right-click, or Shift+F10 / the Menu key on the focused row, opens the same Rename / Add alias / Copy address menu; menus close on an outside click or Esc via the shared `packages/web/src/ui/useDismiss.ts` (also used by the Agents card menu). Agents cards now show the real working directory in 目录 and the `.cafe` scope in a separate 负责范围/Covers row — previously the 目录 row showed `scope[0] ?? cwd`, so `.`/`src` appeared instead of the directory. Verified in a real browser.
2. **#6 closed**: `keepAlive()` reads `CAFE_HEARTBEAT_INTERVAL_MS` (test hook); `vitest.config.ts` sets 200 ms so a Bridge survives the FAST 600 ms lease. `tests/heartbeat.test.ts` acks, waits 900 ms, replies. Three consecutive full runs were green; one later full run had an unrelated `supervisor.test.ts` flake that passed in isolation and on rerun.
3. **Dogfooding probes**: `GET /api/health` now returns `metrics` (threads, events, appendBytes, metaWrites, metaBytes, snapshotMs, searchMs, eventLoopLagMs); `store.appendEvent`/`putThread` return byte counts so the counters do not re-serialize. `GET /api/search?stats=1` returns `{results, scanned, elapsedMs, truncated}` (default array shape unchanged; 1 s budget). `tests/metrics.test.ts`.
4. **#27 service-managed first update**: `retargetInstalledService()` rewrites an installed launchd/systemd unit to `current/bin/cafe.js` (or kickstarts it when already pointed there) before the health check, preserving the installed node/PATH; `apply` and `rollback` start through it. `tests/service.test.ts`; the v4-2 caveat is updated.
5. **Claude slash commands (Q2)**: `/cafe` is now the Customer command in Claude Code (`~/.claude/commands/cafe.md` with `agents|ask|status|thread|help`, same as pi/omp); the plugin's pause/resume is `/cafe-barista` and the plugin never claims `/cafe`. `cafe commands install` removes a legacy `/cafe-ask.md` only when the cafe marker is present. Doctor, README, README_zh, skill and `cafe commands status` were updated; the plugin tests are 5/5.
6. **#39 observability (no wire sub-question)**: `RoutingDecision` gained `confidence`, `whyNot` and `fanout`; the rules router fills a margin-based confidence and runner-up reasons, the LLM router a mode-based confidence and fallback reasons. `routingStats()` + `GET /api/routing/stats` + a `cafe stats` line report the recent unicast/multicast/broadcast mix, average fan-out and first-reply/close latency from ThreadMeta (no JSONL scan). Per-target sub-questions remain deferred to a one-page spec.
7. **#28 mock connector**: `@cafe/connector` SDK (HTTP/SSE client, `threads.json` mapping, `seen-events.json` dedupe, `outbox.json` state machine, atomic writes, stdout heartbeat/error protocol), a mock connector (stdin JSON lines, allowlists, or local HTTP ingest via `config.ingestPort`), `cafe connector install|list|status|start|stop|restart|logs|config|remove` (detached process, log under `CAFE_HOME/logs`, pid/restart state, remove refuses foreign dirs unless `--force`), and `POST /api/orders` `idempotencyKey` (10 min / 1000 entries, concurrent duplicates await the first). `tests/connector.test.ts` covers the round trip, duplicate event ids, restart mapping, allowlists, HTTP ingest, the CLI lifecycle and idempotency. Real Discord is next; the demo recipe is in `docs/specs/v4-3-connector-sdk.md`.
8. **Verification**: `npm run typecheck`; web `check` + `build:web`; **258 tests**; `npm run routing:eval` 63/63; `npm run test:release` (13/13); `npm run perf:store`; real-browser checks of the sidebar menu and Agents cards. The launchd daemon was restarted on this code (0.1.4); `/api/health` returns `metrics` and `/api/routing/stats` responds.
9. **Commit**: the batch is one commit at handoff time (see `git log`; the handoff update is in it).

**Still waiting / next session (from this batch):**

1. **Claude commands migration**: run `cafe claude install` (the plugin copy in `CAFE_HOME/claude-marketplace` keeps the old `/cafe` pause/resume until it is rerun) and `cafe commands install --agent claude` (writes `~/.claude/commands/cafe.md`; removes a cafe-owned legacy `cafe-ask.md`). Running sessions need `/reload-plugins` or a restart.
2. **Real Discord**: the user supplied a bot token in chat (never write it to the repo). Enable **Message Content** in the Discord Developer Portal, install a Discord connector, test in an allowlisted guild channel, then rotate the token. Follow the openclaw notes: durable ingress keyed by event id, one fixed preflight filter chain, `nonce` + `enforce_nonce` for outbound dedup, fatal-vs-transient close codes, 2000-character chunking, and a CDN allowlist for attachments.
3. **#27 leftovers**: network-wide announce/canary/batches, signatures; Web-triggered upgrades stay CLI-only by decision.
4. **#39 leftovers**: per-target sub-questions (needs a one-page wire spec), cross-daemon decision cache, richer model-provided confidence/why_not.
5. **Scale**: FTS/virtual lists; sync `appendFileSync`; unbounded `metas`/`knownOrders`; snapshot paging.
6. **Paid runs**: Q88 two TUI Bridge runs + the #16 `$cafe` regression (supervised tmux, isolated configs); every paid run needs its own approval.
7. **#18**: token write / read-only token deferred; model-id pre-validation still open.

**Done on 2026-11-21 in the routing / attachments batch** (the user chose small fixes + #39 + #20 phase 2, answered the three #39 questions as: bounded **top-k** default with an explicit broadcast path, multicast decline/silence is **skipped**, and **no `domain` in the wire**; they also approved the #31 subset: tail-read paging + bounded metadata + a benchmark script):

1. **#54 (SSE)**: `stream()` guards `writableEnded/destroyed`, calls an idempotent `done()` before `res.end()`, registers close handlers before replay, and the ping uses `CAFE_SSE_PING_MS` for tests. `tests/events.test.ts` reproduces `ERR_STREAM_WRITE_AFTER_END` via an earlier-turn replay.
2. **#6 (tests)**: `untilClosed(c, threadId, orderId?, timeoutMs?)` anchors on the current Order; passing an old third number still means timeout. All test call sites were updated; `tests/until-closed.test.ts` covers the race.
3. **#40**: `cafe barista start --agent codex --tui` probes for a Codex session in the directory and refuses before registering (`CodexTuiEngine.probe()`), with a `next:` command. Model-id pre-validation is still deferred (provider metadata is needed).
4. **#46**: `renameHost(host, displayName, { aliases, removeAliases })`; `host/identity` handles `removeAliases` both ways; `POST /api/hosts/rename` accepts alias edits; Settings has remote Host alias chips. Covered by `tests/identity.test.ts`.
5. **#45**: nav Agent rows now have the same Rename / Add alias / Copy address menu as the Agents page, opened by `⋯` or right-click.
6. **#31 subset**: `Store.readEventsPage` reads backwards from the end (chunk carry, `hasMore`); `daemon.thread` uses it; `ThreadMeta.replies/declines` are bounded at 50 per turn (the JSONL is still the full history). `npm run perf:store` shows the 5000-write benchmark dropping from ~6.8 s / 1.4 MB metadata to ~0.9 s / 15 KB.
7. **#39**: rules now stem English plurals, weight longer/action tokens, multicast separable questions, and fan out to at most `TOP_K=3` when nobody matches; broadcast only with `cafe ask --broadcast`, MCP `broadcast: true`, or the Web composer checkbox. LLM: rewritten policy prompt, output de-dup/order/cap, unrequested broadcast downgraded, bounded decision cache. Fan-out closes `graceMs` (2 s) after the first final reply and marks silent targets `skipped` (an `order.declined` with `unavailable: true`). `routing:eval` is **63/63**, `--repeat` reports unstable cases, `--min-accuracy` / `--max-unstable` gate.
8. **#20 phase 2**: `OrderHandle.reply(text, final, attachments?)`; the daemon commits staged blobs into the Thread before `order.replied`; pi/omp `cafe_reply` accepts local paths and uploads first; receiving daemons register remote metadata so downloads proxy to the Barista's host; Web reply entries already render the link.
9. **Verification**: typecheck, web `check` + `build:web`, **229 tests**, `routing:eval` 63/63 (×2 stable), `perf:store`, `test:release` all pass. The launchd daemon was restarted on this code.
10. Commits: `fix: SSE close guards, follow-up test race, and remote host aliases`; `perf: tail-read Thread pages and bound metadata summaries`; `feat: routing accuracy — stemming, bounded fan-out, stable LLM output`; `feat: Barista reply attachments and cross-host download proxy`.

**Done on 2026-11-21 in the autonomous continuation batch** (the user went to rest, approved paid model runs, and asked to finish #27 and the #20 leftovers; anything that must wait for a person is recorded below):

1. **#20 leftovers**: `cafe reply <threadId> --agent <address> [--attach file] "text"`, MCP `cafe_reply`, and `POST /api/threads/:id/reply` let an external process reply as a target Barista (the daemon checks the agent is a target of the open Order). Bridge / `cafe serve` replies parse `CAFE_ATTACH: <path>` lines (shared `packages/cli/src/artifacts.ts`). A Customer's daemon queues remote attachments and retries every 30 s (persisted in kv `pendingPulls`), so downloads work after the origin returns. Orphan staged uploads older than 24 h are cleaned daily. The Web composer shows per-file upload progress (XHR). Tests: `tests/reply-entry.test.ts`, plus serve/attachments cases.
2. **#27 MVP**: `cafe update status|check|apply|rollback`, `cafe daemon drain`, `cafe protocol-version`. The independent updater (`packages/cli/src/update.ts`) stages `releases/<version>`, validates name/version/files/optional sha256/protocol, drains → stops → atomically switches the `current` symlink → starts → health-checks, and auto-rolls-back to last-known-good on failure. State lives in `update.json` with a concurrency lock; `GET /api/update` and a Settings section show it read-only. `cafe daemon install` prefers `current/bin/cafe.js` once a release exists. `tests/update.test.ts` drives a fake release CLI through success, failed-health rollback, manual rollback, and package/checksum/protocol rejection, plus drain semantics. Spec v4-2 marked implemented (with a service-managed first-update caveat).
3. **Orca**: added `/Users/biran/code/skills/orca/Orca/.cafe` (barista identity) and `.cafe` to that repo's `.gitignore` (user request, outside this repo).
4. **Paid routing sample (approved, run once)**: `npm run routing:eval -- --model magpie/group/smart --repeat 2 --out docs/eval/routing-2026-11-21.json` → **124/126 (98.4%)**, p50 3222 ms, p95 5896 ms, 0 fallbacks. One unstable case (`hello`, the top-k fallback varies its 2–3 targets) and two misses (both `search suggestions are empty` → multicast web+search instead of unicast search). The new prompt/policy holds up on the real model; the JSON is committed.
5. **Verification**: typecheck, web `check` + `build:web`, **240 tests**, `test:release` (13/13), rules `routing:eval` 63/63. The launchd daemon was restarted on this code (pid 97474); `/api/health` now reports `draining` and `/api/update` responds.
6. Commits: `feat: reply entry points, pull-later queue, staging cleanup, upload progress`; `feat: controlled update and rollback MVP (#27, v4-2)`.

**Still waiting / next session:**
1. **Q88 + #16 paid TUI runs (approved in principle, not executed)**: the running-Claude-Code and running-Codex `--tui` Bridge runs (answer/follow-up/cancel each) and the `$cafe` behaviour regression. They need an interactive tmux session with isolated `CLAUDE_CONFIG_DIR` / `CODEX_HOME` and real credentials; staging them blind risks the user's real agent config, so they are left for a supervised session. Recipes: `docs/specs/v3-1-native-codex-claude.md` "第二阶段". The headless Bridge paid runs were already done on 2026-11-19.
2. **#28 connector SDK**: still spec-only (`docs/specs/v4-3-connector-sdk.md`, Discord first). A mock connector can be built without the user; a real Discord run needs their bot token.
3. **#39 follow-ups**: multicast sends the same text to every target (no per-target sub-question field); `confidence`/`whyNot`/fanout observability; cross-daemon decision cache.
4. **#27 follow-ups**: network-wide announce/canary, signatures, Web-triggered upgrades (deliberately CLI-only); on a service-managed machine, point the service at `current` before the first `apply` (see spec caveat).
5. **Scale leftovers**: search now uses an FTS5 trigram index (3+ char queries; shorter ones scan JSONL), `metas`/`knownOrders` are LRU-bounded, registry saves only changed rows, prune filters in SQL. Still open: Web virtual lists, snapshot is a fixed 200 (no `since`/paging), `prune`'s dry-run still stats every stale file. Baseline: `npm run perf:store`.
6. **Residuals**: model-id pre-validation; Network inline rename only edits the display name (aliases are in Settings); #18 token writing / read-only token (deferred by the user).

**Done on 2026-11-20 in the dogfooding batch** (`cafe_dogfooding/issue-20261119.md`; the user asked to fix as much as possible, chose alias-first display, and chose eval+spec only for #39). No npm version bump; the daemon was restarted on this code and still reports 0.1.3.

1. **#37 / #6 (queue heartbeat)**: `bridge/barista.ts`, `serve.ts` and `bridge/session-host.ts` now start `keepAlive` when an Order is acked and stop it when the turn starts / the queued Order is cancelled. `tests/helpers.ts`'s `barista()` keeps a scripted Order alive at `FAST.heartbeatIntervalMs`; a regression test acks, waits 900 ms (> the 600 ms FAST lease) and still replies.
2. **#48 (limits)**: `/api/threads`, `/api/search` and `/api/threads/:id` validate `limit` (integer, 0 allowed only for search), `status` and `before`; `store.listThreads` also clamps so `LIMIT -1`/NaN cannot reach SQLite. Negative/non-numeric values return 400 `bad_request`.
3. **#49 (token)**: `cafe config get` redacts the token; `cafe config get token` and `cafe config get --reveal` still show it.
4. **#50 (wait)**: `/api/threads/:id/stream` returns 404 for an unknown Thread (before writing SSE headers), so `cafe wait <typo>` exits instead of hanging.
5. **#51 (Node)**: `packages/cli/bin/node-check.mjs` checks Node ≥ 22.18 before importing `src/main.ts`; `scripts/build-release.mjs` copies it and uses the same check in the packed CLI.
6. **#52 (doctor token)**: doctor uses `CAFE_TOKEN` then `loadConfig().token`, and distinguishes no token / mismatch / unreachable.
7. **#53 (omp status)**: omp failures are summarised to one actionable line (`summarizeProcessError`), not a stack trace.
8. **#41 / #42**: `cafe barista ls` is an alias of `list`; when no supervised workers exist it says so and points at `cafe agents` with the registered-barista count.
9. **#44**: clicking "All Agents" no longer collapses the nav sublist (and sets `aria-current`).
10. **#43 / #45 / #46 / #47 (identity)**: `AgentRecord`/`DaemonRecord` gained `legacyAliases`; renames move the old name there instead of into user `aliases`. Display precedence is **explicit alias → displayName → stable name** (`packages/web/src/display.ts`, CLI `displayAddress`). Web alias chips persist immediately; user aliases can be removed (host and agent, local and Root-relayed), while automatic legacy names stay routable and cannot be removed. Agents cards have a `⋯` menu (Rename / Add alias / Copy address). Settings shows alias chips for hosts and agents.
11. **#40 (native safety)**: `cafe serve --preset codex|claude` pins the read-only bridge defaults (`codex exec -s read-only`, `claude --permission-mode dontAsk --tools Read,Grep,Glob …`); `--write` widens them. `cafe doctor` now checks `codex --version` and `claude --version`.
12. **#21**: top-level `cafe status` shows daemon/version/router/root/traffic/pending config/webStale and the next command.
13. **#18 (partial)**: `POST /api/config` accepts `advertise` and `retentionDays` (whitelist, restart-required) and the Web Settings has fields for both. Token editing and a real read-only token remain out of scope.
14. **#38 (docs)**: both READMEs and `skills/cafe/SKILL.md` now document `config set` apply-vs-restart, `config diff|apply`, host-entry table, Customer-vs-Barista, `/cafe` per host, alias/legacy semantics, `cafe status`, and an "upgrade an existing source install" section.
15. **#39 (eval + spec only)**: `tests/routing-fixtures.ts` has `EXTRA_CASES` (overlap, plurals, multicast sub-tasks, `no_owner`, repeated input); `scripts/router-eval.ts` runs both sets. `docs/specs/v4-4-routing-accuracy.md` records the decisions; **no routing behaviour changed**. The current rules baseline is 58/63 with those extra cases (misses are printed).
16. Verification: `npm run typecheck`, web `check` + `build:web`, **207 tests**, `npm run routing:eval`, and `npm run test:release` all pass. The launchd daemon was restarted; `/api/health` reports 0.1.3 with `llm magpie/group/smart`, `/api/doctor` and `/api/config` respond, and `cafe status` / `cafe doctor` / `cafe barista ls` were checked by hand.

**Still waiting / next session:**
1. **Paid runs (approved but not executed)**: the two Q88 TUI Bridge runs (a running Claude Code session and a running Codex `--tui` session; answer/follow-up/cancel each) and the #16 `$cafe` behaviour regression. They need a staged tmux + isolated config setup and a real model; every new paid run still needs its own approval.
2. **#39 implementation** after the owner confirms the open questions in `docs/specs/v4-4-routing-accuracy.md` (`no_owner` default, whether `domain` is a wire field, multicast `skipped`). Then: prompt rewrite, target stabilisation, `graceMs`/first-final-wins, rules stemming, stability/fanout in the eval script.
3. **#27 update/rollback and #28 connector SDK** are decided (`docs/specs/v4-2-update-rollback.md`, `docs/specs/v4-3-connector-sdk.md`) but not implemented. Start with `superpowers:writing-plans`; #27 MVP is the independent updater + `releases/current` + drain + health + rollback; #28 is `cafe connector` + manifest + idempotent Thread mapping, Discord first (mock connector first; real Discord needs the user's bot token).
4. **#20 phase 2**: Barista reply attachments (reply-with-file entry for CLI/MCP/Bridges), upload progress, orphan staging cleanup, and the "customer offline → pull later" queue.
5. **Scale #31/#33/#34** (historical; see the 2026-11-23 batch for what closed): search now uses FTS5, caches are bounded, registry saves changed rows, web appends batch. Remaining: Web virtual lists and snapshot paging.
6. **Residuals from this batch**: the sidebar Agent rows still have no right-click/`⋯` menu (#45 only covers the Agents page); remote Host alias editing in the Web is not exposed (#46 covers this machine); `barista start --tui` still registers before a Codex session exists (only a warning, no preflight); model ids are not pre-validated; `#18` token editing / read-only token; optional `cafe commands` docs page.
7. Optional: a real-model routing sample after the #39 changes (`npm run routing:eval -- --model … --repeat 2 --out docs/eval/…`), with approval.


**Done on 2026-11-20 in the autonomous night batch (user approved #20 Q1–Q4, #27 Q1–Q5, #28 Q1–Q4 with **Discord** as the first platform, accepted a brief stop for upgrades, and deferred read-only tokens):**

1. **#20 attachments, phase 1 (Customer → Barista)** — implemented end to end: `Attachment` protocol type, `Order.attachments`, `ThreadMeta.attachments`, `POST/GET /api/artifacts` (streaming upload, sha256, 25MB/100MB/10 limits, filename checks), staging → Thread move, cross-host **pull before delivery** (ack paused while pulling), local-daemon download proxy, prune removes blob dirs, CLI `ask --attach` + `thread --download`, MCP `cafe_ask attachments: [path]`, Web composer + download links + 📎 count, and pi/bridge/serve prompts list **local paths only**. Tests in `tests/attachments.test.ts`. Spec decisions folded into `docs/specs/v4-1-attachments.md`. Reply attachments are protocol-ready but have no producer yet.
2. **#18 Web admin, second pass**: `GET /api/doctor` (daemon/router/root/config/web/machines, with the next command) is shown in Settings; Network cards can copy the equivalent CLI command. Advertise/retention editing and a real read-only token were deliberately left out (the token is all-or-nothing).
3. **#21 pending config**: `runtimeConfig()` now returns `pending` (saved vs running), `cafe daemon status` prints it with the next command, and Settings has a "Pending configuration" section. `port: 0` is treated as ephemeral, not a pending change.
4. **#11 commands**: `cafe commands status|install|uninstall --agent claude` installs `~/.claude/commands/cafe-ask.md` (the plugin keeps `/cafe`); it refuses to overwrite a person's file without `--force`; `cafe doctor` reports it. pi/omp get `/cafe` from the extension; Codex keeps `$cafe`.
5. **#6 test flake**: 10 consecutive full runs under four CPU hogs were green (192/192). The tester's failures did not reproduce on this code; no test timing was changed.
6. **Specs**: v4-2 and v4-3 have their decisions recorded (brief stop + drain; `--file` first; optional checksum; CLI only; auto rollback. `cafe connector`, out-of-process sidecar, Discord first, optional `idempotencyKey`). Neither is implemented.
7. **Verification**: typecheck, web `check` + `build:web`, 192 tests (10× under load), `test:release` (packed tarball smoke test), and `test:claude-plugin` (5/5) all pass. The user's launchd daemon was restarted with this code; `/api/doctor` and `/api/config` respond; status is 0.1.3 with `llm magpie/group/smart`.

**Done on 2026-11-19 in the dogfooding-fix batch (the user approved batch 1+2, direct UI changes, specs-only for #27/#28, and the paid routing sample, then went to rest):**
1. **#10 name display + conflicts**: displayName is now used in Network cards, Agents cards/group headers, Live host filters and the Shell machine label (internal `host` stays as a secondary line). Rename/alias now rejects collisions: Host names/aliases must be unique network-wide; Agent names/aliases must be unique within one Host; `@`/`#` are rejected because they break Address parsing. Old names remain aliases; internal ids/Addresses never change. Tests in `tests/identity.test.ts` (local, remote, cross-host, conflict, own-alias).
2. **#21 config contract**: `configApplyMode()` marks `router.*` and `root` hot, everything else restart-required; `cafe config diff` compares `config.yml` with `GET /api/config` (running values, no token) and labels each change; `cafe config apply` reloads hot keys and lists what still needs `cafe daemon restart`. `/api/snapshot` sets `webStale` when `web/index.html` on disk is newer than the daemon's in-memory copy; the Web Shell shows a restart banner. Tests in `tests/config-contract.test.ts` and `tests/cli.test.ts`.
3. **#19 Live reconnect**: the daemon exposes `GET /api/events/history?after=<eventId>` over the same 500-event ring; the Web store tracks the newest event id and backfills on every reconnect (a too-old id returns `gap: true` and the snapshot resync takes over). Test in `tests/events.test.ts`.
4. **#18 Network actions**: each Network card can test reachability (`POST /api/hosts/test`, latency/version/error), the Root can ask an offline known Host to dial back (`POST /api/hosts/reconnect`), and local/Root cards can rename inline. “Read-only token” from the issue is not a real concept (loopback is token-free, remote token is full access), so no fake read-only mode was added.
5. **#11 pi/omp commands**: the pi extension registers `/cafe agents|ask <question>|status|thread <id>|help`; a user-owned `/cafe` wins and the tools/skill still work. Codex keeps `$cafe`; Claude Code keeps its plugin `/cafe`. Test in `tests/pi-extension.test.ts`.
6. **#31/#34 focused performance**: `/api/snapshot` and `/api/threads` now clip reply texts to 160 chars and keep at most 3 replies/declines (old metadata without arrays is tolerated); `GET /api/threads/:id?limit=&before=` returns the newest page plus `hasMore`, and SSE accepts `?after=`; the Web Conversation has “load older” for long Threads. The hot path still writes JSONL per event and searches scan JSONL; full FTS/virtualization remain open.
7. **#6 flake**: `CafeClient` now keeps the last 500 events (`recentEvents(threadId?)`); `untilClosed` seeds from the latest `order.created` turn, so a very fast Barista that closes the Thread before the test subscribes no longer loses `order.replied`. `tests/client-recent.test.ts` reproduces the race. `npm test` ran **5× green (179/179 each)**.
8. **#20 attachments**: the independent review is written into `docs/specs/v4-1-attachments.md` (Q1–Q4 recommendations + six blocking gaps: origin host, staging before threadId, local proxy for downloads, pull/ack timing, old-daemon field stripping, Barista file access).
9. **#27/#28 specs**: `docs/specs/v4-2-update-rollback.md` (independent updater + releases/current symlink + drain/health/rollback) and `docs/specs/v4-3-connector-sdk.md` (out-of-process `cafe connector` + manifest + idempotent Thread mapping). **Specs only — no implementation**; their questions were answered on 2026-11-20 (see the batch at the top).
10. **Real-model routing sample (approved, run once)**: `npm run routing:eval -- --model magpie/group/smart --repeat 2` → accuracy 105/106 (99.1%), p50 3220ms, p95 5940ms, 0 fallbacks; one miss (“search suggestions are empty” chose multicast search+web). Result committed as `docs/eval/routing-2026-11-19.json`.
11. Verification: `npm run typecheck`, web `check` + `build:web`, **179 tests ×5**, `npm run test:release` (packed tarball smoke test) all pass; the user's launchd daemon was restarted and reports 0.1.3 with `llm magpie/group/smart`.

**Still waiting / next session:**
1. **Q88 two paid TUI Bridge runs were not executed** (running Claude Code session and running Codex `--tui` session; answer/follow-up/cancel each). They need a carefully staged tmux + isolated config setup and real models; recipes are in the phase-2 section of `docs/specs/v3-1-native-codex-claude.md`. Every new paid run still needs its own approval. **#16** (does the model actually call `cafe agents` first under `$cafe`?) also needs one approved paid run.
2. **#27 update/rollback and #28 connector SDK are decided but not implemented.** Start with `superpowers:brainstorming`/`writing-plans`; #27 MVP is an independent updater + `releases/current` + drain + health + rollback; #28 is `cafe connector` supervisor + manifest + idempotent Thread mapping, **Discord first** (mock connector first; real Discord needs the user's bot token). OpenClaw / hermes-agent plugin code is authorized for reference via `sourceget find openclaw hermes-agent`.
3. **#20 phase 2**: Barista reply attachments (needs a reply-with-file entry for CLI/MCP/Bridges), upload progress, orphan staging cleanup, and the "customer offline → pull later" queue for cross-host replies.
4. **#18 leftovers**: advertise/retention editing from Web (needs a config write API and a confirmation model), and the optional read-only token (needs a real ACL, not button greying).
5. Remaining scale work: SQLite FTS for search, Web list virtualization, bounded `metas`/`knownOrders`, the O(n) `detail.events` copy, paged `thread()` reading the JSONL from the tail, snapshot `since`/paging (#31/#33/#34 leftovers).
6. Optional UI follow-ups: Settings "copy next command" links, a routing-quality view built on `routing:eval`, and the `cafe commands` docs page.

**Done on 2026-11-19 in the night batch (Q108 A, Q109 "full provenance, no migration", Q110 "start Barista + machines", Q111 "#20 spec first"), committed as `feat: order provenance, settings admin, SSE resume, and wide-screen UI`:**
1. Web polish (user-requested): drawer closes on blank-page click in both overlay and docked modes; 180ms slide-in / 150ms slide-out with `prefers-reduced-motion` honoured; Agents sublist open by default on desktop and remembered; "All Agents" is a quiet nav row instead of a blue link; the drawer header shows the Thread's first question instead of the nav name.
2. #36 provenance: `Order.origin` / `Order.via` + `ThreadMeta` copies; Web = human, MCP = agent, CLI `--origin agent [--via addr]`, registered Agents over RPC = agent automatically. Web shows `你` for web questions and `代问` for relays. Thread titles now stay on the **first** question (`summaryTurn` stays 1); old Threads are not migrated.
3. #10/#18: Settings drawer has "Machines" (Root can rename remote Hosts through the existing API), "Start a Barista" (directory + pi/omp/codex/claude, write toggle for native), and a Connection section (`/api/settings`: Root + masked token + restart hint).
4. #19: `GET /api/events` now writes `id:` lines and replays from a 500-event ring on `Last-Event-ID`; `cafe tail` reconnects with the last id. `replayAfter()` is unit-tested; no full-CLI reconnect test yet.
5. #30: info rail moved from ≥2200px to ≥1920px (`minmax(0,1fr) 260px`); Feed is two columns at ≥1800px while the drawer is closed. Verified with screenshots at 1440/1920 (`output/playwright/`).
6. #6: `untilClosed` timeout raised 5s → 12s; `npm test` ran **5× green** (160/160 each) and `npm run test:claude-plugin` passed (5/5). Combined with the earlier fixes this closes the observed flake; watch it if it returns.
7. #14: `npm run routing:eval` + `tests/routing-fixtures.ts` (53 labelled cases, 8 Baristas). Rules baseline is 53/53. `--model <provider/model> --repeat N --json --out <file>` runs a real sample and reports accuracy / p50 / p95 / fallbacks / misses; it is **not** in `npm test`. **No real-model sample has been run yet — needs its own approval.**
8. #20: spec drafted at `docs/specs/v4-1-attachments.md` with Q1–Q4 waiting for the user.
9. Verification: `npm run typecheck`, web `check` + `build:web`, 160 tests (5 consecutive runs green), 5 mod tests, and `npm run test:release` (packed tarball smoke test) all pass; the user's launchd daemon was restarted and serves the new UI. Committed as one batch; review it with `git show`.

**Not done in this batch (candidates for next):** real-model routing-eval sample (needs approval); pi/omp `/cafe` command (#11); #31/#34 server-scale pass (snapshot summary DTO, thread pagination, recover index, FTS); #21 config diff/apply and stale-web-build banner; #16 cross-model behaviour regression; #27/#28 specs.

Done and approved earlier: v2 defaults; Q60–Q70; omp real Q&A; `cafe daemon install` on the Mac; web load-older + search; **Q71 A (Network page versions) approved**; the user restarted their daemon. The user published 0.1.0 and 0.1.1 themselves. Q72–Q79 answered as recommended; Q80 = C (no side work, focus on v3-1).

Done on 2026-11-19 with the user: v3-1 reviewed (the extra `cafe_cancel` MCP tool approved); both paid Bridge runs done and passed (section 3); `cafe mcp install` run by the user and checked. **v3-2** (`docs/specs/v3-2-agent-kind.md`, Q81–Q83, prototype https://claude.ai/artifact/X3F3dx2PtBQf3R5HwsiRL5): kind tags on Agent cards and in conversations, `cafe agents` shows `codex·rw`, `claude·tui`, …; fixes the old "后台 pi" label. The user published **0.1.2** (`latest` on npm; commit + tag `v0.1.2`). The daemon was restarted by the agent and reports 0.1.2. The dogfooding batch below was reviewed and the user published **0.1.3** (commit + tag `v0.1.3`); the daemon reports 0.1.3. README is now English with a Chinese `README_zh.md`, linked from both; the release package ships both.

Done on 2026-11-19 while the user was away (asked to finish phase 2), **reviewed and shipped in 0.1.3**: **v3-1 phase 2** (Q84–Q88 as recommended; ADR-0006; spec section "第二阶段"):
1. Claude Code: `claude-plugin/` (mod) + `cafe session-host` + `cafe claude install|uninstall`. Verified free with a real Claude Code TUI and a fake API (section 3). The user has run `cafe claude install`.
2. Codex: `cafe barista start --dir <dir> --agent codex --tui [--thread <id>]`. Verified free with a real Codex TUI and a mock model.
3. Findings worth knowing: after Esc in the terminal, both Claude (mod prompts refused) and Codex (queue dispatch paused) take no cafe questions until the person sends a message; a Codex turn that has started cannot be interrupted from outside, so cancel only withdraws queued questions; the user's cmux `codex` wrapper forces the TUI's embedded app-server, which the design handles (no shared daemon needed).
4. Commits: `feat: running Claude Code sessions as Baristas …`, `feat: a running Codex session as a Barista …`, and the handoff.

Waiting on the user / next session:
1. **Run the two approved paid real-model runs** (Q88, approved but not yet executed): a running Claude Code session and a running Codex session (`cafe barista start --dir <dir> --agent codex --tui` next to a `codex` in that dir), each: answer, follow-up, cancel. Every new paid run still needs its own approval. Same for a real-model routing sample: `npm run routing:eval -- --model <provider/model> --repeat 2 --out routing-eval.json`.
2. Optionally run `cafe extension install` on the user's machine (pi/omp currently have no persistent cafe extension; `cafe extension status` shows both missing). It writes `~/.pi/agent/settings.json` and links omp — ask first.
3. `pi update` (local pi 1.5.0, extension targets 1.5.2). Reinstall autostart (`cafe daemon install`), `cafe mcp install` and `cafe claude install` after changing Node version or moving the repo (all register absolute node + cafe.js paths). The user reran `cafe claude install` after the v3-3 plugin fix.
4. Nothing is pushed; the user pushes when they want. Publishing to npm stays with the user.
5. Next backlog: #14 offline LLM eval harness (Q107 A), #20 attachments / #28 connector SDK / #27 update-rollback (need specs), full #31/#34 server-scale work, #11 pi/omp slash commands. The v3-3 Web workbench is done and committed.

Done on 2026-11-19 in the dogfooding batch (Q89–Q97; user chose Q90 B, Q93 B, rest as recommended), **reviewed, committed and shipped in 0.1.3** (four commits: daemon/protocol, CLI onboarding, web perf, docs; then a bilingual-README commit):
- Correctness/UX: `.cafe` directories are skipped (no more `EISDIR` from `~/.cafe`), broken `.cafe` errors name the file/field and show a template; pi extension reports why it is unavailable; CLI does not repeat `EISDIR`; `config get` prints `(not set)` / fails unknown keys; thread summaries cut at word boundaries with `…` and follow the latest turn; skill text now has a mandatory `$cafe` workflow.
- First use: `cafe init`, corrected help with Quick start (unknown commands fail even with `--help`), `cafe extension install|status|uninstall`, `cafe doctor`, rewritten README.
- Routing: `initRouter` can switch model and clear to rules; unknown models roll back; timeout/single-candidate/concurrency; ResourceLoader reused; `cafe router models|set|status|apply`; `daemon status` shows the running model.
- Multi-machine: child addresses are probed before entering `knownDaemons`; `cafe connect`, `root test`, `daemon restart`, restart-required config reporting, clearer `unauthorized`.
- Identity (ADR-0007): `displayName`/`aliases` for Hosts and Agents, local and Root-relayed rename; internal ids/Addresses never change, so no history migration.
- Performance (targeted): debounced meta writes, tail-only follow-up history, recovery query, registry upsert, parallel `announceRoot`; web store single set, O(1) duplicate check, linear merge, memoized Feed/Conversation, coarser `useNow` in cards.
- No Web layout redesign yet at that point: the artifact tool refused that session (authenticated with `ANTHROPIC_AUTH_TOKEN`), and UI changes still needed an approved prototype (#18/#22/#23/#24/#30). Superseded by the v3-3 batch below.

Done on 2026-11-19 in the **v3-3 Web workbench** batch (Q101–Q107; Q101 A, Q102 A, Q103 A, Q104 A, Q105 A, Q106 B, Q107 A), **committed** (see `git log`: `feat: Web workbench, settings drawer, live tail, and Claude plugin /cafe fallback`):
- Web: fixed full-height Shell with independent scrolling; compact Feed cards (whole card clickable, 2-line title, one-line answer, status + timing, no "Open conversation" link); thread detail as a right drawer at 900–1599 and a docked three-pane at ≥1600; a 280px info rail at ≥2200; nav Agents expands into a registered-agent sublist; Settings drawer (host/agent rename + aliases, routing model with live state, supervised Barista list/stop); Live page; `useNow` only ticks fast for active turns. Prototype: `docs/prototypes/web-workbench-2026-11-19.html`; screenshots in `output/playwright/` (390 / 1440 / 1920 / 3440, light, settings, live).
- Daemon/CLI: `GET /api/router/models` (60s cache), `POST /api/router` (set/clear with config rollback), `GET /api/events` SSE with host/type/thread filters and heartbeats hidden; `cafe tail` (human + `--json`, same filters).
- Claude Code plugin: a user-owned `/cafe` no longer aborts `session.start`; registration falls back to `/cafe-barista` and the session-host still starts. Added a mod test for it. The user reran `cafe claude install`; the installed marketplace copy was verified to contain the fix. New sessions get it; already-running sessions need a restart.
- Verification: typecheck, web check + build, 155 tests ×5, 5 mod tests. The user's launchd daemon was restarted and serves the new UI (`cafe daemon status`: 0.1.3, llm `magpie/group/smart`). The #6 flake did not reproduce in 5 full runs.
- Not done this batch: #14 offline LLM eval harness (Q107 A), full #31/#34 server-scale work, #20/#28 specs, #27 update/rollback, #11 pi/omp slash commands.

## 6. Two-machine test (the user runs this)

A real two-machine run already happened on 2026-11-19 (Mac Root + ssh1 Docker child); it produced dogfooding #25/#29, both fixed in 0.1.3. Re-run this checklist after the fixes when convenient.

1. **Root A**: `cafe daemon start --root`; `cafe config get token`; port 4777 reachable on the LAN/tailnet.
2. **B**: `npm i -g @blrbiran/cafe` (same version as A; or clone + `npm install && npm run build:web`); `cafe config set token <A's token>`; then either `cafe root set <A-ip>:4777` or, on the same LAN, just `cafe daemon start` and check `cafe root discover` / the log line `discovered root`.
3. On B start a Barista in a dir with `.cafe`: `cafe serve --preset claude --dir <dir>`, `cafe barista start --dir <dir>` or `--agent omp`.
4. On A's UI (`http://<A-ip>:4777/`, remote browsers need `?token=`): Network shows B online with its version (no banner if both run the same release); Agents shows B's Barista with "近 7 天" counts; `cafe ask` from A is answered by B and shows on both UIs; a follow-up goes back to the same Barista.
5. Failure cases:
   - **Stop A** with a third machine C (or two child daemons): a question from C to B's Barista still gets answered (direct link). Start A again: C reconnects and A's UI shows that conversation (backfill).
   - Stop A and B: a question from C fails with "中心节点和对方机器都连不上" (`root_unreachable`).
   - Change A's IP and restart A: A dials back `knownDaemons`; else `cafe root set <new-ip>:4777` on B.
   - Restart B's daemon mid-question: recovers or fails cleanly, no duplicate pi workers.
   - `cafe daemon install` on B, reboot or `kill -9` the daemon: it comes back; `cafe daemon stop` keeps it stopped.
6. Logs under `CAFE_HOME` (`~/.cafe` by default): `daemon.log` is timestamped and capped, `daemon.log.1` holds the prior rotation, and `logs/barista-*.log` holds worker output. New service definitions send raw startup output to `daemon.stdout.log`. An existing service definition may still point at `daemon.log`.

## 7. Backlog after v2

- Multi-level Daemon hierarchy (codex `parent`/AgentPath idea) — not started; only two levels exist.
- **Attachments (#20)**: phases 1 and 2 are implemented (Order and Barista reply attachments, cross-host pull/proxy). Remaining: `cafe reply` for arbitrary external processes, a Bridge/serve file producer, a pull-later queue for offline Customers, upload progress, orphan staging cleanup. Spec is `docs/specs/v4-1-attachments.md`.
- LLM routing: rules are 67/67 offline and the LLM has policy/stability/caching (`docs/specs/v4-4-routing-accuracy.md`). The current real-model baseline is `docs/eval/routing-2026-11-24.json` — **134/134 = 100%** in the committed run (a second run of the same model: 133/134), p50 ~3.7–3.8 s, 0 fallbacks, and 1–3 unstable no-owner cases (`what is the meaning of life`, `帮我随便看看`, `hello`) — taken after the #39 per-target variants landed. (`routing-2026-11-21.json`, 124/126, is historical.) `confidence`/`whyNot`/fanout are still not exposed in the UI.
- Full event store and web virtualization (dogfooding #31/#33/#34) — tail-read Thread paging, bounded metadata, snapshot summaries, Thread pagination, an **FTS5 trigram search index**, **LRU-bounded `metas`/`knownOrders`**, incremental registry saves and store batched deletes are in. Still open: **Web list virtualization** (Feed/Conversation), snapshot `since`/paging (the snapshot is still a fixed 200; `/api/threads?before=` pages older ones and the Web "load older" uses it), a `cafe prune` dry-run that does not stat every stale file, and **`appendEvent` is still a synchronous `appendFileSync`** on the hot path (making it async risks losing events on a crash; it is a deliberate perf item, not a bug). Baseline: `npm run perf:store`.
- pi/omp `/cafe` slash commands are in (#11); `cafe commands` installs the Claude `/cafe-ask` file; `$cafe` stays for Codex. Config diff/apply, pending config, the stale-web-build banner and Web doctor are in (#21/#18).
- **Update/rollback (#27)** has a decided spec at `docs/specs/v4-2-update-rollback.md`; the MVP is implemented (service-aware `apply`/`rollback`, drain, health, auto-rollback). **Connector SDK (#28)** is implemented through the **Discord** platform (`docs/specs/v4-3-connector-sdk.md`): `cafe connector install|list|status|start|stop|restart|logs|config|remove`, the `@cafe/connector` SDK (thread map / seen events / outbox, atomic writes, stdout heartbeat protocol), a mock connector, a **Discord connector** (`discord-core.ts` core + `discordjs.ts` adapter; allowlists, `requireMention`, `allowDMs`, @everyone rejection, 2000-char chunking, idempotent event → Order → SSE follow), the optional `POST /api/orders` `idempotencyKey`, a **crash-restart supervisor** (`cafe connector supervise`, backoff + crash-loop give-up), and the SDK **packaged in the release** (`connector/`). Still open: a **real Discord end-to-end run** (needs the user's bot token + the Message Content intent), attachment support, and nonce/`enforce_nonce` outbound dedup for Discord.
- Phase 2 follow-ups: the web UI could show "paused" for a Claude session (`/cafe off` currently just leaves the network); a Codex `--tui` Barista could prefer the shared app-server daemon's live events when the TUI uses it (today it always polls `thread/turns/list`, ~1 s).
- CI (GitHub Actions: typecheck, test, build:web, test:release, `routing:eval`) — suggested, not started.
- LAN security: **TLS is implemented and hardened** (v4-6 #61, see §1/§5): CA + leaf, dual port, fail-closed, TOFU CA fingerprint, **per-peer Host ID + key binding enforced on Daemon links (the separate leaf TOFU pin was dead code and was removed in #319 v10 B2)**, **leaf renewal (start + every 5 min while running, #91)**, **exact SAN coverage**. Remaining is phase 2: mutual TLS (a client certificate per peer) and ECDSA leaves (`node-forge` 1.x has no EC keygen); the token still travels inside TLS rather than replacing it.
- `search` uses the FTS5 trigram index (`search_index`) for 3+ char queries and falls back to the JSONL scan below that; `threadsNeedingIndex()` + `backfillSearchIndex()` index Threads that predate the index. A short/symbol-only query returns [] from the index path rather than erroring.
- Web: maybe a routing-quality view (eval numbers are only in `tests/routing-eval.test.ts` and `cafe stats`).

## 8. Traps already found

- **Round 167.** A state map added after the schema ladder (ends at 12) used to never reach existing Homes (Round 150's `no such table` crash loop); the daemon's Store now runs `stateSchema()` on every open, so a new `STATE_MAPS` entry is safe for the daemon. A CLI or Connector that opens an old Home before any daemon did can still miss it: keep reads tolerant there. Fenced tables (task_stops, withdrawn_orders) still raise the writer floor on their first write, never on creation. Tests that stop a write-enabled worker and start it again must wait: the directory stays reserved until the old worker has exited. A `cafe` run from this Claude Code shell records its asks as `claude-code` (`CLAUDECODE` is inherited).

- **Round 166.** Every scratch `cafe` command needs its own `CAFE_HOME` (and a port off 4777/4778): one command without it reached the real Root and left a failed Thread there (deleted with `cafe delete`). Running `omp` once creates `~/.omp/natives`, so `~/.omp` existing proves nothing about omp use; `~/.omp/agent` does. Walk through releases with the packed tarball in a scratch prefix (`npm run release:pack`, `npm i -g --prefix`), not the linked checkout: the tarball is what people install.

- **Round 164.** `rm` is aliased to `rm -i` in this shell like `cp` (a heredoc-fed command blocks on the prompt): use `/bin/rm -f`. System `python3` is 3.9: a script whose single line is very long with Chinese text fails with "Non-UTF-8 code starting with '\\xef'" (tokenizer bug); run it as `python3 -c "exec(open(F, encoding='utf-8').read())"`. In a native check, a server inside the same Node process cannot answer while the CLI runs under `spawnSync`: start blockers as child processes.

- **Agent-host markers in tests (Round 160).** The CLI reads `CODEX_THREAD_ID` / `CLAUDECODE` (`caller.ts`). A test run from inside Codex or Claude Code would otherwise get agent defaults (origin agent, 100 s wait). `vitest.config.ts` deletes both, so caller tests must set them explicitly.
- **A helper inserted above a function steals its doc comment (Round 160, twice).** `doc-comment-hygiene` fails on two stacked `/** */` blocks. Put a new helper after the existing function's comment+body, or merge the comments.
- **`spawnSync` against an in-process test daemon starves it (Round 160).** The daemon shares the test's event loop, so the CLI times out ("not reachable"). Use async `spawn` when the daemon comes from `startDaemon()`.
- **The Web is served from `packages/web/dist`, and git checkout/merge refreshes source mtimes.** After a merge, `cafe doctor` warns "Web source files are newer than the last build" until `npm run build:web` plus `cafe daemon restart`. A page that is already open keeps the old bundle until it is reloaded.
- **Unhandled errors fail the suite outside the "real failures" list (Round 158).** `npm test` can print `real failures: 2` and still have Vitest "unhandled errors" (for example a store function reading `location` in a Node-environment test). The exit code and CI fail on them. Before merging, grep the full log for `Unhandled` too, not only the summary.
- **Liveness watchers (v4-10)**: `ws.ping()` throws while the socket is CONNECTING — attach the watcher on `open`, not on creation, or a black-holed SYN / slow TLS discovery is killed after one tick. Stop on `close` and from `Daemon.stop()`. Never ping agent/UI sockets (`tests/link-liveness.test.ts` pins the CONNECTING case).
- **Root candidate rotation (v4-10)**: advance the index on a failed/dropped dial (not inside `scheduleReconnect`, or the first retry skips `config.root`), and guard the in-flight dial with `dialTarget`, not `config.root` — comparing to `config.root` cancels every rotated dial. A learned candidate's `initialize.host` must match the stored `rootHost` (`tests/root-failover.test.ts`).
- **`root/moved` payload**: `joinAddresses()` falls back to `127.0.0.1` when a machine has no routable IPv4; strip loopback from the payload when real addresses exist, or a remote child adopts an unusable candidate.
- **`discoverTls` fallback (v4-10 #98)**: the implicit 4778 retry is for non-loopback hosts only — a typed `127.0.0.1:<port>` names one instance and 4778 may be an unrelated daemon (a test child enrolled the developer's real Root before this guard). It never speaks plaintext to 4778: only TLS.
- **`webStale` compares content (v4-10 #105)**: never re-introduce mtime; a deterministic rebuild rewrites identical bytes and would nag for a restart that changes nothing.
- **Sub-Threads, not parallel Orders (v4-11)**: `ThreadMeta` resets `replies`/`turn` on every new `order.created` and ignores non-current orders, so two open Orders in one Thread corrupt replies/history/SSE follow/cancel. An escalation creates a new Thread (`parentThreadId`) and inherits the parent channel; `thread_busy` stays per Thread. `escalate: true` is explicit — the pi extension used to set `parentOrderId` on every ask, which would otherwise redirect unrelated questions.
- **Channel routing (v4-11)**: `eligible()` filters `!observer && channelsOf(r).includes(order.channel)`; explicit `to:` bypasses the filter and the chain (`tests/channel-routing.test.ts`). The `threads` table has a `channel` column with a `default` backfill; the FTS channel predicate must be applied before the limit, or a channel with matches is starved (review finding).
- **Team supervisor (v4-11)**: team workers are keyed by `rosterDir` + `member`; `w.cwd` is the member dir while `w.spec.dir` stays the roster dir (so `save()` is one spec per roster). Log names include the member and a hash of the member dir and roster, otherwise two rosters with the same member/cwd interleave. `team stop` uses `stopTeam`, never bare `stop(dir)`.
- **Digests (v4-11)**: assembled by the daemon the observer is registered on (Root = network view, child = `partial`). One per interval per channel; `digestId` lets the client drop replays. Never deliver an Order to an observer implicitly.
- **`.cafe` team validation (v4-11)**: `team.channel` is sanitized from the team/`.cafe` name (dots → dashes); `default` is reserved; duplicate members and a member whose `channels` omit the team channel are parse errors. A member process in a sibling worktree has no `.cafe` upward: pass `--team-dir`/`CAFE_TEAM_DIR` (bridge/session-host now accept a roster-backed identity).
- **Web channels (v4-11)**: channel is a route field (`#/?channel=`), a per-channel store (reset on switch), and a server filter on snapshot/threads/search. WS thread upserts for another channel must not enter the visible list; a late snapshot/older page from the previous channel is dropped by `snapshotSeq`. A channel with no Threads says so explicitly.
- **The TLS port serves the Web UI too (v4-9)**: both listeners share `handleRequest`, so `https://<addr>:4778/` is the encrypted Web. Only list addresses the current leaf names (`sanCovers`) and never offer a CA from a Host with `tlsContext.network === false` (temporary CA). A token may cross origins only in a `#token=` fragment, never a query.
- **Web token (#97)**: the daemon takes only `Authorization: Bearer` from non-loopback callers; the Web keeps the token in localStorage `cafe.token`. A plain `<a href>` cannot carry the header — downloads fetch with it when a token is set. Test against a LAN address, not 127.0.0.1 (loopback needs no token and hides the bug).
- **Test helpers**: `startDaemon` sets `advertise: 127.0.0.1` unless the config overrides it (`advertise: undefined`); Node's `fetch` silently drops a hand-set `Host` header — use `node:http` for Host tests. Made-up IPs in tests come from 192.0.2.0/24 (a real VPN address broke a tester's run).
- **Backward reads must split bytes, not strings (#90)**: a fixed-size chunk boundary can cut a UTF-8 character; decoding a chunk before joining the carried half line turns it into U+FFFD while the JSON stays valid, so counts and ids look fine. Any test of a reader must use CJK/emoji text and assert the text, not only ids.
- **Forgetting a Host (v4-8)**: the children drop its address and direct link (the leaf pins they used to clean up were removed in #319 v10 B2). Async address probes (`rememberChildUrl`) must check the `forgotten` mark before writing `knownDaemons`.
- **A just-stopped child is still in `children` for a moment**: anything that says "online because its uplink is up" must prove it with a round-trip (`uplinkAlive()` sends one request; any reply, even `unknown_method`, counts), or a stopped Host reads as online (`tests/identity.test.ts` caught this).
- **Addresses on a TLS network (#92)**: never build `ws://${addr}` for another Daemon. A pin is shown as its learned `wss://` endpoint (`tlsEndpoints`, filled by `resolveDaemonUrl`) or bare `host:port`; `ws://` entries in `knownDaemons` are stale once TLS is on. The leaf SAN comes from `daemon.desiredSans()` (all local IPv4 + `security.tls.sans`), checked every `leafCheckIntervalMs` (5 min).
- **Several processes start the daemon at once**: Claude Code session-hosts auto-start it when it goes away, so `cafe daemon stop && cafe daemon start` races them; losers exit with "already running" (see `daemon.stdout.log`). The CLI now waits for the lock holder. Loading pi's model runtime has taken 26–47 s; the ports open first and Orders wait for the router.
- **Infinite CSS animations must stay on transform/opacity**: a `box-shadow` pulse cost ~170 ms/s of main-thread work on an idle page (`tests/web-pulse.test.ts`). Measure idle pages with CDP `Performance.getMetrics` (TaskDuration over 10 s) against a scratch daemon, not the user's.
- **FTS trigram index**: `search_index` is FTS5 with `tokenize='trigram'` (case-insensitive substring). Altering its columns needs a rebuild (drop + recreate + backfill); `search_indexed` tracks indexed event ids. `search()` trusts results for 3+ chars only.

- **`npx tsc` is rewritten by the user's rtk hook** to an old global tsc. Use `npm run typecheck` or `node_modules/.bin/tsc`.
- `rm` and `cp` are aliased to interactive and hang or silently skip; use `/bin/rm -f`, `/bin/cp -f` for files you created.
- **Node 22's built-in WebSocket fires only `error` (no `close`) when a connection attempt fails**, and leaves no handle: a reconnect loop driven by `close` stops after one failure and a process with nothing else alive exits with code 0 (`cafe serve` did). `CafeClient` now handles `error` and `close` once each. The daemon uses the `ws` package, which always emits `close`.
- The shell's PATH contains per-terminal shims (`~/.cmuxterm/cmux-cli-shims/<id>/pi`); never bake those into a service file (`servicePath()` filters them).
- The web build is read into memory when the daemon starts: after `npm run build:web`, restart the daemon to see changes.
- Importing anything at runtime from `@cafe/protocol` (the index) in the web UI bundles zod (+60 kB); use `@cafe/protocol/version` or `import type`.
- `scripts/test-release.mjs` waits for the daemon to exit before deleting its temp dir; deleting earlier fails with ENOTEMPTY (headless workers still write logs).
- The user's Root daemon is now owned by launchd (`dev.cafe.daemon`): stop it with `cafe daemon stop`, not `kill` (launchd restarts it).
- **Restarting the user's daemon is pre-approved**: after a batch that changes the daemon or the web UI, run `cafe daemon stop && cafe daemon start` yourself (via `node packages/cli/bin/cafe.js` from the repo; it goes through launchd), check `cafe daemon status`, and say so. Do it after `npm version` too, or the daemon keeps reporting the old version. Running pi TUIs keep their old extension until pi restarts.
- User rules: never delete or overwrite user data without asking, show the diff/stat before committing, never force-push. Use a scratch `CAFE_HOME`.
- pnpm is not installed (npm workspaces). Never run two `npm install` at once (ENOTEMPTY).
- zsh does not word-split `$VAR` commands: wrap smoke tests in `bash -c` with `cafe(){ node packages/cli/bin/cafe.js "$@"; }`.
- `node:sqlite` prints an ExperimentalWarning; `bin/cafe.js` filters it.
- `erasableSyntaxOnly` is on: no TS parameter properties or enums.
- Daemon event ordering: fan-out happens **before** origin tracking in `recordEvent`; a follow-up captures who answered **before** emitting `order.created`.
- pi has no request ids: correlate through `details.order.orderId` on `message_end`.
- **A Root shutting down must not mark children's Agents offline**, and a child losing the Root keeps Agents on directly reachable hosts online; otherwise direct links never get used (both guarded now).
- Test daemons must not advertise on the real LAN: keep `CAFE_DISCOVERY=0` in vitest config.
- In test Barista handlers, catch rejections (`h.ack().catch(()=>{})`, wrap async handlers): closing a client rejects pending requests and vitest reports an unhandled error even when all tests pass.
- Under omp (Bun) `process.execPath` is the omp binary; the extension starts the daemon with `node` (`CAFE_NODE`).
- `.gitignore` contains `.cafe`; the repo-root `.cafe` is tracked anyway.
- Codex app-server wire values are kebab-case (`sandbox: "read-only" | "workspace-write"`, `approvalPolicy: "never"`); approval answers differ per method (`decline` for v2 item approvals, `denied` for legacy `applyPatchApproval` / `execCommandApproval`). Regenerate with `codex app-server generate-json-schema --experimental --out <dir>` after a Codex upgrade.
- Test a real Codex for free: `codex -c model_provider=… -c model_providers.mock_provider.base_url=http://127.0.0.1:<port>/v1 … app-server` with an isolated `CODEX_HOME` and the mock from ccloop `reference/oh-my-openagent/.agents/skills/codex-qa/scripts/lib/mock-model.mjs`; shasum `~/.codex/config.toml` before and after.
- Every Bridge prompt contains the `CAFE_DECLINE:` instruction: test fakes must look at the question line, not the whole prompt.
- Test Baristas that take longer than ~200 ms need `keepAlive(h, 50)` (FAST timing in `tests/helpers.ts` marks them lost).
- macOS has no `timeout` command.
- **Two `claude` binaries**: `/opt/homebrew/bin/claude` is an old 2.0.19 (no `plugin test`); the nvm one (`~/.nvm/versions/node/v22.23.4/bin/claude`, 2.1.328) is the real one. Use its absolute path in scripts when a command says `unknown command`.
- **Never write a cafe mod into the session's dev-mods folder** (`~/.claude/dev-mods/<session>/`): it hot-loads into the user's own session (making it a Barista). Develop in `claude-plugin/`, check with `claude plugin validate|test`, and run a real TUI only in tmux with an isolated `CLAUDE_CONFIG_DIR` (pre-seed `.claude.json`: `hasCompletedOnboarding`, `theme`, `customApiKeyResponses.approved` = last 20 chars of the fake key, `projects[<dir>].hasTrustDialogAccepted`; otherwise the API-key screen defaults to "No" and opens a browser login).
- A user-owned `/cafe` command makes `$.command.register` throw; `session.start` used to abort before starting the session-host. It now catches the refusal, logs it, tries `/cafe-barista`, and always starts the host. Re-run `cafe claude install` after changing the plugin; it copies the plugin into `CAFE_HOME/claude-marketplace`, so the repo edit alone does not reach a running host.
- Mod test kit: `$.http.fetch` hooks get `{url, init}`; every `$.ui.*` call needs a test hook (`{ value: undefined }`); `$` may only be passed to functions declared outside `register`.
- Codex seen from another process: a turn still running in the TUI reads `interrupted` with `completedAt: null`; `turn/interrupt` on a thread loaded elsewhere fails with `thread not found`; after an Esc interrupt the queue is not dispatched until the next completed turn (`ext/queue/src/service.rs` `on_thread_idle`).
- Tests that share JSON state files with a fake process must write atomically (temp file + rename), or the fake reads half a file and dies.
- `tests/helpers.untilClosed` now waits 12 s (was 5 s): a full parallel run can start fake Codex/Claude slowly. Five consecutive `npm test` runs were green after the change.
- `GET /api/events` resumes from an in-memory 500-event ring. An id older than the ring gets no replay by design (the Web UI re-syncs with `/api/snapshot`); `cafe tail` reconnects with the last id it saw.
- `npm run routing:eval` is free without flags. `--model` calls the real model per case per repeat and costs money; never put it in `npm test`.
- `cafe daemon start` polls `/api/health` for only ~5 s. With an LLM router configured, `initRouter()` (ModelRuntime + ResourceLoader) can take ~1 min before the server listens, so the CLI may report "did not start" while launchd is still bringing it up. Check `cafe daemon status` / the log before treating it as a failure; widen the wait when autostart is installed.
- npm publish to a scoped package returns **E404** when unauthenticated (not E401); `npm whoami` first. A successful publish may return 202 "being processed" and take a few minutes to appear in `npm view`.
- Artifacts are unavailable when the session authenticates with `ANTHROPIC_AUTH_TOKEN`: every Artifact call is refused. UI prototypes need a claude.ai login; otherwise write a local HTML file.
- Tests that spawn a CLI with `spawnSync` while the daemon lives in the vitest process deadlock: the parent's event loop is blocked, so the daemon cannot answer. Use async `spawn` (see `tests/doctor.test.ts`).
- `config.yml` is YAML (not JSON): tests must use `yaml.parse`, not `JSON.parse`.
- Commander falls back to top-level help with exit 0 for an unknown command; `main.ts` checks the first positional itself before parsing.
- `Store.readEventsTail` is the follow-up history path; `recover()` uses `store.openThreads()` so finished Threads are not reread. Metadata writes are coalesced (150 ms) except `order.created` / `order.closed` and on `stop()`.
- Snapshot/thread-list summaries clip reply text to 160 chars and keep at most 3 replies/declines. Old `ThreadMeta` rows can lack those arrays entirely: always `meta.replies ?? []` before slicing (a real crash was fixed this way).
- `GET /api/events/history?after=` returns `{events, gap}`: `gap: true` means the id is older than the 500-event ring; the Web store keeps the snapshot resync, not an attempt to rebuild the gap.
- `CafeClient.recentEvents()` keeps the last 500 events (it is not filtered by thread). `untilClosed` seeds from the latest `order.created` so follow-ups do not resolve on the previous turn's `order.closed`.
- Host display names/aliases are alternate Host ids and must be unique network-wide; Agent names/aliases are unique per Host. `@`/`#` are rejected because `parseAddress()` only accepts `[a-zA-Z0-9_.-]+`.
- The Web socket reconnect calls `refresh()` (snapshot + open Thread + event backfill); do not replace it with “reconnect and hope no event was missed”.
- Attachments: the wire carries metadata only; the blob path is **derived** from `CAFE_HOME/artifacts/<threadId|_staging>/<id>-<safeName>`. `Attachment.host` is the origin; a remote daemon pulls before `order/deliver` and pauses the ack timer while doing it. Web/CLI always talk to their local daemon, which proxies unknown hosts. Empty uploads and names with `/`, `\`, `..` or control chars are rejected. `port: 0` in config.yml is ephemeral and must not show up as a pending change.
- **Never put attachment contents into an agent prompt**: the daemon sends only local absolute paths (`attachmentPaths`), and the pi/bridge/serve prompt builders list them. A large log must not land in the model's context automatically.
- `cafe commands install --agent claude` writes `/cafe-ask`, not `/cafe`: the Claude plugin already owns `/cafe` (pause/resume). A person's own `cafe-ask.md` is never overwritten without `--force`; uninstall only removes a file carrying the cafe marker.
- **Alias vs legacy name**: `aliases` are user-added names and are the **first** display candidate; automatic old names live in `legacyAliases` and only route. Do not put an old name back into `aliases` on rename (that makes the UI show the old id again), and do not let `removeAgentAlias`/`removeHostAlias` delete a legacy name. The display helpers are `packages/web/src/display.ts` and `displayAddress()` in `packages/cli/src/main.ts`.
- **`POST /api/config`** only accepts `advertise` and `retentionDays` (whitelist) and always reports `restartRequired`. The running daemon keeps the old values; `runtimeConfig().pending` is what the Web/CLI show.
- `packages/cli/bin/node-check.mjs` must stay plain ESM and must be copied by `scripts/build-release.mjs` (the packed `bin/cafe.js` imports it before `dist/cli.js`). Changing the minimum Node version means changing this file, the root `engines`, and both READMEs.
- `cafe serve --preset codex|claude` pins read-only defaults; `--write` is the only way to widen them. Keep the preset strings and the Bridge's `claudeArgs`/`threadParams` in sync.
- `GET /api/threads/:id/stream` returns 404 before SSE headers for an unknown Thread; do not move that check after `writeHead(200)` or `cafe wait` hangs again.

- Reference repos: `sourceget find pi codex oh-my-pi`; oh-my-pi at `/Users/biran/code/skills/agent/oh-my-pi`; Orca web at `/Users/biran/code/skills/orca/Orca/web`; ccloop at `/Users/biran/code/skills/orca/ccloop`; `sourceget find openclaw hermes-agent` for #28. Research them with subagents.
- **`CAFE_HEARTBEAT_INTERVAL_MS` is the test hook for #6**: `keepAlive()` reads it; `vitest.config.ts` sets 200 ms so a Bridge survives the FAST 600 ms lease. Production keeps 30 s. Do not set it outside tests.
- **`/api/health` carries `metrics`** (threads, events, appendBytes, metaWrites, metaBytes, snapshotMs, searchMs, eventLoopLagMs) from the dogfooding probes. `store.appendEvent`/`putThread` return byte counts — don't re-serialize in the daemon to count.
- **`cafe update apply` retargets an installed service**: `retargetInstalledService()` rewrites the launchd/systemd unit to `current/bin/cafe.js` (or kickstarts it when already pointed there) before the health check. This closes the first-update rollback loop (#27); keep `tests/service.test.ts` and the spec caveat in sync if the unit paths change.
- **Claude slash commands are split by role**: `/cafe` is the Customer command file (`~/.claude/commands/cafe.md`, same `agents|ask|status|thread|help` as pi/omp); `/cafe-barista` is the Claude plugin's pause/resume. The plugin must never claim `/cafe` (it would collide with the command file). `cafe commands install` removes a legacy `cafe-ask.md` only when it carries the cafe marker.
- Agent rows in the nav are focusable divs (`tabIndex=0`) and open the menu with Shift+F10 / the Menu key. Do not re-add a per-row `⋯` button: the row is a 3-column grid and the button lands on a second line.
- `tests/supervisor.test.ts` flaked once during a full parallel run on 2026-11-21 (passed in isolation and on rerun). Watch it if it recurs; not confirmed as a product regression.
- **Connector state and resolution**: `cafe connector install` copies the directory to `CAFE_HOME/connectors/<name>/`, writes `.cafe-installed.json`, and symlinks `@cafe/connector` / `@cafe/protocol` into its `node_modules`. The release package **ships the SDK** as `connector/` (JS bundles incl. the Discord connector), and `packageRoot()` looks there first, so a connector installed from a published cafe resolves `@cafe/connector`. Connector data lives in `CAFE_HOME/connector-data/<name>/` (config, state, run.json), logs in `CAFE_HOME/logs/connector-<name>.log`. `cafe connector start` spawns `cafe connector supervise <name>` detached: the supervisor restarts a crashed child with backoff and gives up (status `crashed`) after 5 exits/60 s; `stopConnector` signals the process **group** (`-pid`); `run.json.pid` is the supervisor, `childPid` the connector. Knobs: `CAFE_CONNECTOR_MAX_RESTARTS` / `CAFE_CONNECTOR_WINDOW_MS` / `CAFE_CONNECTOR_BACKOFF_MS`. Installing `discord` runs `npm install discord.js` in its dir (skip with `CAFE_CONNECTOR_SKIP_RUNTIME=1`); `discord.js` is not a cafe dependency and is imported lazily.
- **`idempotencyKey`** is a Daemon-side, in-memory 10-minute / 1000-entry dedupe: a repeated key returns the first Order/Thread, including while the first is still routing. It is not persisted across Daemon restarts; connector-side `seen-events` + `outbox` are the durable layer.
- The mock connector writes replies to stdout (the supervisor redirects stdout to the log). With `config.ingestPort` it also serves `POST /` and `GET /healthz`; without it, stdin is the event source (tests use an async input).
- On 2026-11-21 a smoke test briefly installed the mock connector in the real `~/.cafe` by mistake and removed it with `cafe connector remove mock`. `~/.cafe/connectors` and `~/.cafe/connector-data` are now empty leftovers (safe to `rmdir`); config.yml, `cafe.db` and sessions were not changed.

- **TLS (v4-6) traps.** `tests/helpers.startDaemon` defaults to `security: { mode: "plaintext" }` because production defaults to TLS and the fixed 4778 port would collide across dozens of parallel test daemons; a TLS suite opts in with an explicit `security` block. **Any script that writes its own scratch `config.yml` must also declare `security.mode: plaintext`** — the release smoke and `scripts/sim-hosts.sh` did not and died on `EADDRINUSE 0.0.0.0:4778` whenever a real Root was running (`tests/scratch-configs.test.ts` now guards both). `setDefaultCACertificates`/`applyCa` are **process-wide and additive** — a same-file test that trusts a CA makes a later "untrusted peer" test pass for the wrong reason, so the fail-closed check lives in its own file (`tests/tls-untrusted.test.ts`) and the child-link test in `tests/tls-child.test.ts`. Daemon-to-daemon links use `wss://` only when `tlsContext.network` is true (a real network CA is enrolled, not the temporary local CA a child falls back to when its Root is unreachable). `createTlsServer` reads the leaf through `tls.current()` and swaps it via `setSecureContext` on `onRenew`; a keep-alive client reuses the old socket, so renewal tests use `keepAlive: false`. `node-forge` 1.x has **no EC keygen** — leaves are RSA-2048. A `POST /api/tls/leaf` is the only way a child gets a leaf; it is Root-only and token-authed over TLS.
- **Leaf lifecycle (v4-6 §5 B).** A leaf is valid 90 days; `ensureLeaf` reissues when it is inside `LEAF_RENEW_BEFORE_MS` (21 days) **or** the SAN set changed, and a running Daemon checks every `timing.leafCheckIntervalMs` (5 min prod since #91, tunable in tests) and renews in place (write-through to disk + `setSecureContext`). A child with no CA key renews by asking the Root; if the Root is unreachable the tick retries and the not-yet-expired leaf keeps serving. Do not shorten validity or remove the renewal path — fail-closed means an expired fleet has no rescue.
- **SAN coverage is exact.** `sanCovers()` compares whole `subjectAltName` entries. A substring test let `127.0.0.1` "cover" `127.0.0.10` and `desk` cover `desk.example`, which kept a stale leaf and made the new name fail closed with `ERR_TLS_CERT_ALTNAME_INVALID`.
- **Per-peer check = the enrolment binding (Round 94, #319 v10 B2).** The address-keyed leaf TOFU pin (`security.tls.pins`, `cafe host pin`, `POST /api/tls/pins`) is gone. A Daemon link's `checkServerIdentity` (`linkOptions`) runs Node's SAN check first, then requires the Host ID in the leaf and, for a named peer, the enrolled binding's key fingerprint. **The binding names the leaf's public key (SPKI), not its certificate**, so a renewal (which keeps the key) still matches. The schema still accepts `security.tls.pins` so an old config.yml loads; the value is ignored.
- **A custom `checkServerIdentity` disables Node's SAN check.** Node *replaces* the default identity check when the option is supplied; it does not add to it. `trust.ts`'s `pinnedIdentityCheck` runs `tls.checkServerIdentity` first and the pin second — never pass a pin-only function here, or every `wss://` link stops checking SANs (`tests/tls-pinned-san.test.ts` pins the old bug down).
- **Renewal must keep the leaf key.** `issueLeaf(ca, sans, days, key?)` re-signs the existing key (or an SPKI a child sends in `POST /api/tls/leaf`); `ensureLeaf`, `tlsContext.renew`, and `cafe daemon renew-cert` all pass it. `POST /api/tls/renew` goes through `renew` so the leaf is written through; do not swap only the in-memory leaf.
- **Connectors survive a daemon restart.** They are detached processes; after changing `packages/connector/**` run `cafe connector restart <name>` too (Discord ran stale code for hours on 2026-11-24).
- **A second local TLS daemon collides on 4778.** An isolated test daemon on the same machine as the real Root must set `security.tls.port` (only `EADDRINUSE` is printed otherwise).
- **playwright-cli `goto` to the same URL with a new hash does not reload** the page: after a rebuild, `reload` before taking screenshots.

- **Agent RPC is bound after `initialize` (v4-12).** `accept()` used to call `bindAgentMethods` before the handshake, so any socket that could open `/ws` could `agent/register`/`order/create` without a token. Keep the bind inside the initialize handler after the token/protocol/TLS checks.
- **An absent feature list is not incapability (v4-12).** v4-11 shipped under version 0.1.5 without advertising `features`; treat absence as unconfirmed and probe (`agent/register` echo, `GET /api/teams`). Only a present list may support "does not support" copy.
- **Old peers must not learn observers or channel-only agents (v4-12).** An old `eligible()` ignores `observer` and `channels`; `registry/sync`, `registry/snapshot` and `registryDelta` are filtered per peer (`publishableTo`). Filtering at registration alone is not enough.
- **Team writes preflight `GET /api/teams` (v4-12).** A tagged 0.1.5 daemon handles `DELETE /api/baristas?team=1` as a plain `stop(dir)`; never send a team POST/DELETE before the probe succeeds.
- **Digests: one publisher, a persisted per-channel cursor (v4-12).** Every daemon sees the network registry; only the observer's registration host may publish. The cursor lives in the store kv, so a restart does not replay old activity.
- **Team session keys are `team/member`, not cwd (v4-12).** Native members often share `dir: .`; keying sessions by cwd lets them resume each other's conversation.
- **Roster membership follows the file, not the union (v4-12).** An authoritative `.cafe` replaces members (removals take effect), revisions increase strictly, and `forgetHost` drops that host's teams. The reconnect path republishes local rosters when the Root advertises `teams`.
- **Channel history/digests page by `last_activity` (v4-12).** The column is migrated and backfilled; the creation-ordered window missed replies on old Threads.
- **`Order.variants` (#39)**: delivery-only. `dispatch()` sends `body = variants[agentId] ?? body` with `variants` stripped; do not write per-variant text into `history()` or `order.created`, and do not attach variants to a unicast. The rules split is deliberately narrow (explicit two-clause punctuation only).

- **Round 162 (Codex).** Codex's `thread/turns/list` defaults to the `summary` view, which drops commands and file changes: anything judging "did it act" must ask `itemsView: "full"`. `SessionStart` fires at a session's first message (not when the TUI opens) and also for `codex exec`; `thread/read` `originator` tells them apart. A hook's parent is Codex's shared app-server daemon, not the TUI. Test real Codex in an isolated `CODEX_HOME` (copy `auth.json`, drop `[hooks.state]`/`[projects]` from `config.toml`) with an invalid model (`-m no-such-model`): no tokens, and the person's Codex config is untouched; stop the isolated Codex daemon afterwards (`CODEX_HOME=… codex app-server daemon stop`, then its `pid-update-loop`). An isolated cafe daemon needs its own `port`, `security.mode plaintext`, `discovery false`, `mode root` in its `config.yml`. Never edit code while the full suite runs: the reruns record fake flakes in `tests/.flaky.jsonl` (restore it).

## 9. Working with this user

- They write in Chinese; answer in Chinese. They decide quickly when given numbered questions with a recommended answer (last used number: **Q128**). On 2026-11-24 night they approved the Web small fixes (#63/#74/#64) directly and asked that the session finish every non-blocking task, report review items at the end, and hand off; do not wait on them for anything that does not need a person. On 2026-11-20 they approved #20 Q1–Q4, #27 Q1–Q5 and #28 Q1–Q4 (Discord), accepted a brief stop for upgrades, deferred read-only tokens, and required that **large attachment contents never be put into an agent's context automatically**. On 2026-11-21 they asked for **one intuitive `/cafe` entry across Claude/pi/omp** and for the inconsistent group to be renamed: the Customer command is `/cafe` everywhere; the Claude plugin's session pause/resume moved to `/cafe-barista`.
- New feature areas: go through the decisions first; small fixes go straight ahead. When they are away, follow the recommendations, keep going on what does not need them, and list the review items at the end.
- Commit when asked (or at the end of an away batch they asked to hand off), with a stat or diff shown first; messages end with the Co-Authored-By line.
- Restart their daemon yourself after daemon / web changes (section 8). Publishing to npm and changing their Claude / Codex config stay with them.
- UI prototypes are Claude artifacts: v1 https://claude.ai/artifact/JQDywMh5YuYWsT7yaMXtSK, routing-history display https://claude.ai/artifact/JJit3GCxiQZUypYVWZFxFg (approved: Q51–Q53 as recommended), older threads + search https://claude.ai/artifact/ARjRg8XRAdsx44YSdYehvZ (approved: Q67–Q68 as recommended), versions https://claude.ai/artifact/SVLEJhirFrxq7ugMipjeiZ (Q71 A, implemented), agent kinds https://claude.ai/artifact/X3F3dx2PtBQf3R5HwsiRL5 (Q81–Q83 as recommended, implemented). Artifacts are unavailable under `ANTHROPIC_AUTH_TOKEN`; the v3-3 workbench used a local prototype instead: [`docs/prototypes/web-workbench-2026-11-19.html`](../prototypes/web-workbench-2026-11-19.html) (Q101–Q107, implemented).

**Suggested skills for the next agent** (call via Skill): TLS (#61) and per-target questions (#39) are implemented; use `superpowers:brainstorming` for #71 team/channel design and TLS phase 2, `superpowers:writing-plans` once a spec is approved, and `superpowers:systematic-debugging` plus `superpowers:test-driven-development` for the regressions listed in §5. Use `cafe` for live network diagnosis and `playwright` for browser regressions. For UI design, use `artifact-design` when the artifact tool is available. A local HTML prototype works when it is unavailable.
