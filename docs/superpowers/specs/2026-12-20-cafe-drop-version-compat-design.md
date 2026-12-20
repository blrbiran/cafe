# Drop version compatibility (stage 1: one protocol, no feature negotiation)

Round 169 · status: rev.2. The independent review (§7) found 1 CRITICAL and 8 IMPORTANT; all are adopted. Where §7 differs from §2, §7 wins.

## 1. Why

The owner ruled on 2026-12-20:

1. There are essentially no users. Old installed versions are not supported. Only the owner's Home and the tester's Homes matter. The tester runs `main` from Git.
2. All machines of one network upgrade together. When versions differ, refusing to connect is normal.
3. For old *data*, prefer a one-time migration, then delete the code that reads the old form.

Ruling 2 already holds on the wire: `initialize` refuses every protocol but its own, for every connection kind (Round 94). The code still carries a second layer built for mixed releases inside one protocol:
- feature lists advertised and compared;
- per-feature refusals and warnings;
- fallbacks in the CLI, the Web and the daemon for "an older daemon" or "an older CLI".

Under ruling 2, a peer that passes `initialize` is the same build. That layer only adds branches, wording and tests.

If this had been designed for "one network, one version" from the start:
- there would be one version number, checked once, at connect;
- a capability that is not finished would be a constant in the code, not a negotiated flag.

That is the design here.

## 2. Scope

### 2.1 In this stage

**D1. Protocol 8, and one rule.**
- `PROTOCOL_VERSION = 8`.
- New rule, recorded in handoff §4: any change that the other side of a connection can observe bumps the protocol. That covers Host↔Host, CLI/Web↔daemon and agent client↔daemon.
- The equality check at `initialize` stays as it is. So does the CLI's `requireProtocol()`.
- A pi/omp/Claude session that loaded an older extension is refused at connect. It already shows the protocol message; the operations guide says to restart TUI sessions after an upgrade, as it did for protocol 2.

**D2. No feature negotiation.** Delete:
- `FEATURES`, `CURRENT_FEATURES`, `Feature` and `missingFeatures` (`protocol/src/version.ts`).
- The `features` field everywhere it is a compat signal:
  - the `initialize` request and reply;
  - the Host hello (`daemon.ts` ~1494, ~1633, ~8482);
  - `daemonRecords[].features`;
  - `/api/health` `features` and `rootFeatures`;
  - the `rootFeatures` field and `rootFeatureList()`.
- `rootHandshaken` today reads "`rootFeatures` is non-empty". It becomes an explicit boolean, set where the Root hello is accepted and cleared where the uplink drops. That is the same place `rootFeatures` is set and cleared today.
- In the client (`protocol/src/client.ts`):
  - `daemonFeatures`, `echoed`, `features`, `supports()`, `warnIgnored()`, `upgradeHint()` and the feature part of `who()`;
  - the observer and team refusals at registration;
  - `need(...)` in `ask()`;
  - the escalate "not reached parent" warning, which is based on `supports`;
  - the `explicit-defer-v1` check in `defer()`;
  - `usesTaskGrants` becomes `!!this.grantSource`, and `taskGrants` is sent whenever `grantSource` is set.
  - `onWarning`/`drainWarnings` stay only if another caller still warns through them. Otherwise they are deleted.
- In the CLI: `featureWarning()` and `requireFeature()` (`cli/src/context.ts`), and the doctor `features` check. The doctor `protocol` check stays.
- `toolFeatures` and the playbook branches for an extension without `delegate` (`protocol/src/index.ts` ~214–217, ~349–356, ~540; `PI_TOOL_FEATURES` in the pi extension). The extension that connects is the current one, so the playbook describes the current tools.

**D3. Unfinished capabilities are constants, not flags.** Today two flags are never advertised.
- `caller-auth-v1`: remote `--replace` is always refused, through `requireFeature`. It becomes a direct refusal with the same outcome: `--replace` on a daemon that is not this machine's says "replacing an Order works only on the machine that holds the Thread". No flag.
- `local-collection-v1`: the CLI sends `collection` only when the daemon advertises it, and the daemon accepts it only when it advertises it. Neither happens today.
  - It becomes `LOCAL_COLLECTION_ENABLED = false` in `protocol/src/version.ts`, read by both sides.
  - The policy's wire value `"local-collection-v1"` (`CollectionPolicy.version`) stays as data.
  - Enabling it later (#332) flips the constant and bumps the protocol.

**D4. Delete the fallbacks for an older daemon, CLI or peer.** These are inventory items C3–C6 and C8 (§6). Under D1 they cannot run:
- CLI:
  - the legacy `team` body retry;
  - "a 404 means an older daemon" on inbox, hints and doctor;
  - the plain-array children shape;
  - "older daemons only project the latest turn";
  - a missing `rootExpected`;
  - "unknown (older daemon)" in the TLS line;
  - "older than 0.1.0".
- Daemon HTTP: request shapes kept "for an older CLI", such as the roster-shaped `team` body and the legacy `after=0` comment branch.
- Web: `norm()` filling fields an older daemon omitted, and the legacy `rootExpected` and hints fallbacks. The hint endpoint stays where it is the only path.
- Daemon↔daemon:
  - `refusesForwards` and "`unknown_method` means an older release / still alive";
  - upgrading an older daemon's plaintext self-report;
  - the default TLS port when `/api/tls` has no `tlsPort`;
  - stripping fields for a "legacy" reader;
  - the `issue` reissue path, if it has no caller other than an old peer (verify; keep it if a current caller exists);
  - the optional protocol fields documented as "absent on older Daemons" become required where the sender always sets them.
- Updater: v1 `legacyOffer`, the legacy `update.lock` and `legacyPrevious`. These exist for managed installs made by an older `cafe update`.

**D5. What stays.**
- `onlineVersions()` / `versionsDiffer`: a diagnostic that tells a person which machine to upgrade (ruling 2).
- The #222 stale-extension detection: a live operational state, not version negotiation.
- `legacyAliases`: a feature (old names keep routing after a rename), not compat.
- Schema fences 13 and 14, and `cafe update` rollback: product behaviour, an owner call (§5).

### 2.2 Not in this stage (it waits on the tester's ssh1 upgrade)

The tester's `ssh1` Home is at schema v6 (commit `047ece3`, protocol 5). Upgrading it to current `main` is exactly the #376 retest. Until then, the code that upgrades or reads old *data* stays:
- the schema ladder v1–v12 and its kv one-shots (C10–C12);
- the state-file migration (C13);
- the JSONL journal import (C14);
- the one-shot projections and backfills (C15–C18);
- the #376 replay mark and legacy-history acceptance (C19);
- the team-sync v1→v2 read (C22);
- the Host-without-certificate paths (C23).

Stage 2, after ssh1 is upgraded and #376 is checked:
- raise the minimum schema to 12;
- replace the ladder with one current-schema DDL, with an equivalence test against a ladder-built DB;
- delete C11–C19 and C22;
- drop the dead kv keys in one step.

C9 (cleaning old files in `~/.claude`, `~/.pi` and the Codex config) also needs each machine to run the current `install` once, so it is stage 2 too.

`gate:release` keeps its upgrade-from-published step (C24). Stage 1 does not touch data, so upgrading a 0.1.5 Home still works. Stage 2 has to settle that step when it raises the minimum schema.

## 3. Behaviour after this stage

- Connecting with any other protocol is refused, with the existing protocol message. A TUI session running an older extension shows that message; restarting the session fixes it.
- Nothing says "does not advertise …" or "does not support …" any more. Those cases cannot happen under D1.
- `cafe ask --escalate/--collect all/--channel/--to <own team>`, observers, team members, `defer` and task grants behave as they do today against a current daemon: the checks they drop always passed.
- `cafe ask --replace` against a remote daemon is refused as before, with a plainer message.
- `/api/health` no longer has `features` or `rootFeatures`. The Web and the CLI read neither after this stage.

## 4. Tests

- Each deleted branch's tests go with it: `team-tool-features`, the feature parts of `protocol-escalate`, `doctor`, `cli`, `v4-31-cli` legacy body, `update`/`update-maintenance` legacy parts.
- New or updated tests:
  - `initialize` with protocol 7 is refused, for agent, ui and peer kinds;
  - an agent client registers as observer and as team member without any feature list;
  - `defer` works;
  - task grants are reported after registration;
  - remote `--replace` is refused with the new message;
  - `/api/health` has no `features`;
  - the doctor has no `features` check.
- Then the related tests, the full regression, the multi-Host stress test and the page gate. The wire changed, so the replication gates apply.

## 5. Open points for the owner (stage 1 does not depend on them)

- Schema fences 13/14 and `cafe update` rollback to an older release: ruling 1 makes rollback to an older version moot for now. They stay until the owner decides.
- C20/C21: Threads without `orderHost` (8, newest 2026-12-01) and `final-accepted` rows with text (50, newest 2026-12-03) are recent. Whether a current path still writes them needs checking before calling them legacy; stage 2 checks it.

## 6. Inventory reference

The read-only inventory (Round 169) numbered the items C1–C27. Stage 1 covers C1–C6 and C8. Stage 2 covers C9–C19, C22 and C23. C24–C27 are release and diagnostic tooling, settled with the release and with #376.

## 7. Independent review (rev.1 → rev.2), all adopted

- **CRITICAL C1. `toolFeatures` stays.** It tells the daemon that a session is a pi session that asks before starting work. `task-stop.ts:161` branches on it, and the task-stop e2e scripts and team views read it. Only the playbook branch for "pi without `delegate` (an older build)" goes (`protocol/src/index.ts` ~349–356). `AgentIdentity.toolFeatures` and `PI_TOOL_FEATURES` stay.
- **I1. The protocol is checked for every CLI call, in one place.** `requireProtocol()` runs at 11 call sites, but `ensureDaemon()` runs at 32. So `cafe inbox`, hints and children could still reach a daemon on the previous protocol right after a rebuild, before it restarts. The CLI's `api()` calls the process-cached `requireProtocol()` itself; only `/api/health` and the daemon-lifecycle calls that must work across a bump are exempt. The per-call-site calls become redundant and go. After that, deleting the "404 means an older daemon" fallbacks is safe.
- **I2. `rootHandshaken` and `rosterShared` go.** `rootHandshaken` means "the Root said hello at least once since this daemon started", not "is connected". Its only reader is `rosterShared`, and nothing reads that. Delete `rootFeatures`, `rootFeatureList()`, `rootHandshaken` and `rosterShared`, and the two tests that poke `rootFeatures`. No new boolean.
- **I3. Host authentication keeps a fail-closed check.** `verifyHostHello` requires `features.includes("host-auth-v1")`, and the inbound path requires that plus `hostAuthVersion === 1`. That check moves to `hostAuthVersion === 1` alone, which becomes a required `z.literal(1)` in the daemon/peer hello. A test keeps "a hello without it is refused with `host_auth_required`".
- **I4. Local collection is a daemon option, not a shared constant.** `DaemonOptions.localCollection` defaults to false. The daemon decides alone, at the place that today reads `features()`. The CLI sends `collection` whenever `collect === "any"`; a daemon with the option off ignores it, as it does today. Tests and scripts that spied on `features()` set the option instead. Check `caller-identity.test.ts`: the replacement fingerprint includes `collection`. `scripts/check-managed-collection.ts` reads health `features`; it checks the option through health's own field (`localCollection: true` only when on) or drops that assertion.
- **I5. `refusesForwards` keeps its current-build answers.** Only `unknown_method` ("an older release") goes. `unauthorized`, `not_task_owner` and `bad_request` stay final.
- **I6. The TLS port default and `resolveDaemonUrl` stay.**
  - `/api/tls` omits `tlsPort` whenever TLS is off, so the default is reached between current builds.
  - `resolveDaemonUrl` also upgrades hand-set pins.
  - The pre-§10.3 TLS config path is on-disk data, so it moves to stage 2.
  - Only comments change.
- **I7. Web `norm()` moves to stage 2.** It fills fields in *stored* Thread meta (ssh1 has such rows). Stage 2 applies the defaults once, on the daemon's read path or by migration, and then deletes `norm()`.
- **I8. Tests.** Add to §4:
  - `capabilities.test.ts`;
  - `protocol-auth.test.ts` (FEATURES and protocol 7);
  - `versions.test.ts` (7);
  - the pi harness `legacyDaemon` and its delegation test;
  - `routing-grace.test.ts`;
  - the pi wake fallback "reconnected to an older release", which goes with `usesTaskGrants`.
- **Minor, adopted:**
  - The UI snapshot `features` goes too.
  - `onWarning`/`drainWarnings` stay; they have live callers.
  - `echoed` goes.
  - `issue` and `issue?` go; they have no caller.
  - "Optional fields become required" applies per connection kind only, and is otherwise left alone, because `InitializeParams` serves agent, ui and peer.
  - `update.lock` and `legacyPrevious` read on-disk data, so they move to stage 2; `legacyOffer` goes only if no current caller sends a string operator.
  - Docs to update: operations guide, `skills/cafe/references/teams.md` mixed releases, and the CLI tree fixture if help changes.
  - Pi's `defer_unsupported` handling stays: the daemon raises it for runtime reasons.

## 8. Branch review (round-169), adopted

- **I1. Message and status after a local rebuild.**
  - On this machine, a protocol mismatch says `next: this machine's daemon still runs another build: cafe daemon restart`.
  - `cafe daemon status` reads `/api/health` first. On a mismatch it prints host, version, protocol and that next step instead of failing.
  - The per-command `requireProtocol()` calls stay on purpose. A command that changes local files (team start/sync/relocate, barista start for a member) must fail before it touches them. `daemonRequest()` is the gate for every request.
- **I2. A refusal can clear.**
  - Refusals record the log link mode. While any remain, each start forgets that mode's positions, so the link reads the peer's log from its start and this release decides the events again. Held rows cost one key read each.
  - A refusal also goes when its Thread is deleted or pruned here, when a later delivery says `tombstoned`, or when it is older than `retention.days`.
  - This generalizes the #376 one-time `LEGACY_REPLAY_MARK`, which stage 2 removes.
- **I3. Writes and summary.**
  - Refusal writes ride `store.group()`: a savepoint inside a transaction, otherwise a group. Nothing is written once the store is closed.
  - A repeated refusal moves to the newest row.
  - `byCode` is kept incrementally, so health walks no rows when there are none.
- **I4. Also done:**
  - the sync-preview fallback for an older daemon;
  - stale "older daemon" comments in the CLI and the client;
  - the TLS line "unknown";
  - the poison refusal message now carries the error text.
- **Moved to stage 2:**
  - `hub-link` `unknown` kind and optional `rootExpected`, with the web fallback;
  - Web `versionUnknown` ("before 0.1.0");
  - the v1 maintenance `legacyOffer`, which needs a check that no current caller sends a string operator;
  - the `after=0` comment in `server.ts`.
