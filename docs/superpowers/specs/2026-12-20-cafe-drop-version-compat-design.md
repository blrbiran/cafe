# Drop version compatibility (stage 1: one protocol, no feature negotiation)

Round 169 · status: rev.1, for independent review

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
