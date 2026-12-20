# Plan: drop version compatibility, stage 1

Spec: `docs/superpowers/specs/2026-12-20-cafe-drop-version-compat-design.md` (rev.2). The spec's §7 wins over §2. Every task follows TDD: write the test first and see it fail on the old code, then make it pass and commit.

- [ ] **T1: protocol 8, checked once for every CLI call.**
  - Set `PROTOCOL_VERSION = 8`.
  - The CLI's `api()` awaits the process-cached `requireProtocol()`. Exempt `/api/health` and the daemon-lifecycle calls.
  - Remove the now-redundant call-site `requireProtocol()` calls only where the call adds nothing else. The health object it returns may still be used.
  - Tests: `versions`, `protocol-auth`, and a new test showing that an `api()` call to a protocol-7 daemon is refused before the request goes out.
- [ ] **T2: no feature negotiation.**
  - Delete `FEATURES`, `CURRENT_FEATURES`, `Feature` and `missingFeatures`.
  - Delete from the client:
    - `daemonFeatures`, `echoed`, `supports`, `warnIgnored`, `upgradeHint`;
    - the feature arm of `who`;
    - `need`;
    - the observer and team refusals;
    - the defer pre-check.
  - Make `usesTaskGrants` equal `!!grantSource`.
  - Delete from the daemon:
    - `features()`, `rootFeatures`, `rootFeatureList()`, `rootHandshaken`, `rosterShared`;
    - the `features` fields in hello, records, health and the UI snapshot.
  - Make `hostAuthVersion` a required literal (I3).
  - Make `DaemonOptions.localCollection` the only way to turn collection on (I4).
  - Turn remote `--replace` into a direct refusal (D3).
  - Delete the playbook branch for pi without `delegate`, but keep `toolFeatures`.
  - Delete the doctor `features` check, `featureWarning` and `requireFeature`.
  - Delete the pi extension's "older release" wake fallback.
  - Tests: as listed in spec §4 and §7 I8.
- [ ] **T3: fallbacks for an older daemon, CLI or peer** (inventory items C3, C4, C5 without `norm()`, C6 without the TLS port, `refusesForwards` reduced to dropping `unknown_method`, `issue`, and C8's `legacyOffer` if no current caller sends a string operator).
- [ ] **T4: docs.**
  - Operations guide: the protocol section.
  - `skills/cafe/references/teams.md`: the mixed releases section.
  - Handoff §4: the protocol rule.
  - The CLI tree fixture.
- [ ] **T5: gates.**
  - Typecheck the root and web.
  - Run the related tests, then the full regression.
  - Run `test:stress` and `gate:pages`; the wire changed.
  - Run `gate:release`.
  - Walk through the packed tarball: a protocol-7 TUI is refused with the protocol message, and doctor shows no features line.
