# Cafe Root Settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Set a Root on exactly the chosen Home, recover safely from malformed saved addresses, and report config inspection errors normally.

**Architecture:** Keep Root address interpretation in one pure parser, with independent handling of an unsupported old file and a rejected new write. Share the CLI writer selection and receiver instance check with router settings. Apply and dial using existing daemon modules, with no new persistence or workers.

**Tech Stack:** TypeScript, Node 22.19+, Zod/YAML, Vitest and existing CLI/HTTP.

**Spec:** [Root settings belong to the selected Home](../specs/2026-12-22-cafe-root-settings-design.md).

## Global Constraints

- No protocol or SQLite schema changes and no npm publication in this round.
- New Root setting: bare `host:port` or `[IPv6]:port`, explicit port 1–65535, no path or empty input and no network validation.
- Keep the raw file intact on validation, role, instance or save refusal. Never fall back from an explicit or uncertain daemon to a local save. Never restore old YAML.
- No new privilege or authentication path. Persisted invalid Root strings are not used for transport, but do not disable local service or convert the machine to standalone or change its enrollment.

## Review Focus

1. A first-time offline Home shares the default port with another Home: it saves locally under lease and has a stable token; the foreign Home is untouched (Task 1).
2. A paid or slow network is unnecessary: a valid address may be unreachable, and loss of the reply after a commit remains unknown, not a refusal (Task 1).
3. A daemon with the same version/protocol but without the guarded route refuses the command without attempting the old route (Task 1).
4. A temporary TLS recovery attempt is pinned to the same setting; superseded work cannot publish old trust material or config (Task 2).
5. A bad Root string does not hide other valid keyed settings; truly invalid YAML/field diagnostics are concise and safe (Task 3).

---

### Task 1: One address write, on one Home

**Files:** `packages/daemon/src/net/addresses.ts`, `packages/daemon/src/config.ts`, `packages/daemon/src/daemon.ts`, `packages/daemon/src/server.ts`, `packages/cli/src/context.ts`, `packages/cli/src/groups/root.ts`, `tests/root-settings.test.ts`, and route inventory tests.

**Interfaces:** `parseRootAddress(input: string): string | undefined` and `assertRootAddress(input: string): string` in `net/addresses.ts`; `saveRootAddress(home: string, addr: string, offline?: boolean): void` checks address and locked file edits; `Daemon.setRoot(addr, opts?)` returns the adopted address. Keep `POST /api/root`; new `POST /api/root/settings` receives `{root, instance?}` and returns `{root, applied:true}`. Under implicit selection `instance` is the captured Home/PID/start time and the request is sent to the captured URL. `context.setRootAndApply(value)` returns the text/JSON pair used by both commands.

- [ ] Write failing cases: both CLI aliases reject malformed, path and empty values with nonzero stable code and byte-identical file; accept `localhost:80` and `[::1]:4777` without requiring connection. Across two Homes assert `a.bytes === original`, `b.config.root === accepted`, and `applied === true`; no selected daemon, unavailable explicit target, foreign instance, draining or effective Root never writes the wrong Home. On a fresh offline Home assert persisted token stable across reads and `applied === false`. Keep existing unrelated fields. A fake same-protocol endpoint sees only the new POST; a lost reply after a real commit to the test target gives `root_outcome_unknown`, not a local write or a second POST.
- [ ] Run `npm test -- tests/root-settings.test.ts tests/api-routes.test.ts`; confirm new contract assertions fail, not the fixtures.
- [ ] Add the strict parser only for Root settings, locked `root` edit with first-Home initialization, and guarded route. Factor a single CLI writer-selection/lease function for router and Root, and send with the captured proof and target without automatic restarts. Check exact acknowledgement, bounded request, and no retry on unknown results.
- [ ] Run `npm test -- tests/root-settings.test.ts tests/address.test.ts tests/config-contract.test.ts tests/api-routes.test.ts tests/root-announce.test.ts tests/client-reconnect.test.ts`; expect zero failures. Verify additions to `tests/http-json-limit.test.ts` if its route coverage is enumerated.
- [ ] Review/stage the scoped files and commit `fix(cafe): write Root settings on the selected Home`.

### Task 2: Keep malformed saved Root repairable

**Files:** `packages/daemon/src/daemon.ts`, `packages/daemon/src/index.ts`, `packages/daemon/src/tls/bootstrap.ts`, `packages/daemon/src/health.ts`, `packages/daemon/src/server.ts`, `packages/daemon/src/config.ts`, the existing CLI status/doctor/Root readers, `tests/address.test.ts`, `tests/tls-bootstrap.test.ts`, `tests/root-settings.test.ts`, bilingual operations guides.

**Interfaces:** Consume Task 1's address parser and operation. `Daemon` exposes the effective parsed hint and a bounded local diagnostic separately from `rootOnline`, `rootConnected` and `rootRefusal`. `config apply` still applies only saved values; it validates a nonempty Root before equality and never writes YAML for that Root.

- [ ] Write failing cases: `GET /api/health` responds after booting a Home with old malformed `root`; `rootExpected === true`, candidates exclude it, `doctor` points at `cafe root set <host:port>` and does not report remote refusal. `config apply` rejects the same bad string without changing file or live address. An enrolled child can repair that address online; temporary TLS retains local service, never treats an invalid address as a dial target, and an old enrollment callback cannot publish after changing to another intent or shutting down. When a saved hint is deleted and running still has it, `diff` says restart-required.
- [ ] Run `npm test -- tests/address.test.ts tests/root-settings.test.ts tests/tls-bootstrap.test.ts`; confirm red assertions.
- [ ] Decode at the configured-root seam, keep configured intent for classification, compare canonical hint to dial target, guard TLS bootstrap/renewal/auto-follow and CLI fallback probes. Keep verified fallback, bounded discovery and pending TLS recovery; use the current address/generation only for finishing that attempt. Render local config trouble separately from actual link and refusal. Fix reload ordering and pending root deletion advice. Update operations docs to explain saved/applied/connected and explicit target ownership.
- [ ] Run `npm test -- tests/address.test.ts tests/root-settings.test.ts tests/tls-bootstrap.test.ts tests/root-failover.test.ts tests/config-contract.test.ts tests/tls-cli.test.ts tests/uplink-superseded.test.ts`; expect zero failures.
- [ ] Review/stage the scoped files and commit `fix(cafe): keep invalid saved Root addresses repairable`.

### Task 3: Use shared config diagnostics for inspection

**Files:** `packages/daemon/src/config.ts`, `packages/cli/src/groups/config.ts`, `packages/cli/src/main.ts`, `tests/config-inspection.test.ts`.

**Interfaces:** Share `rawConfig`, schema issue rendering and the existing `ConfigValidationError`, keeping `DisplayConfig` token-optional. `readConfigForDisplay(home, key?)` diagnoses malformed Root syntax for all-config and `root` reads, not otherwise valid single-key inspections. The JSON envelope is `{error:"bad_config", message, next}` and exits 1.

- [ ] Write failing invalid sibling (negative timeout, no-key/keyed, text + JSON) and YAML syntax tests. Assert no parser stack, raw YAML or credential; test a string accidentally placed in a numeric port is not echoed. Preserve ordinary key reads, whole-file redaction/reveal and missing-token/unset semantics without changing bytes.
- [ ] Run `npm test -- tests/config-inspection.test.ts`; confirm red assertions.
- [ ] Use shared config reads and safe issue formatting; map the existing typed error once in CLI `main`. Preserve display's no-generation/no-write behavior.
- [ ] Run `npm test -- tests/config-inspection.test.ts tests/config-contract.test.ts tests/config-keys.test.ts tests/cli.test.ts tests/root-settings.test.ts`; expect zero failures.
- [ ] Review/stage the scoped files and commit `fix(cafe): report config inspection errors consistently`.

### Execution record

- The host permission check did not allow running the plugin's external workspace script. Track completed outcomes here; no alternate workspace script was run.
- Task 1: complete (`c92b933`), eight RED→GREEN contract cases; 84 focused tests and typecheck passed.
- Task 2: complete (`8d0935d`), invalid saved address, deletion advice, on-disk TLS recovery, and superseded-attempt RED→GREEN; 64 focused tests and typecheck passed.
- Task 3: complete (`cdd8b6e`), four inspection errors RED→GREEN, plus extraction of duplicate conversions; 157 focused tests and typecheck passed.
- Task 3 ruling: keep subprocess inspection scenarios together in `tests/config-inspection.test.ts`, rather than continuing to grow the mixed API/config contract file. The observable CLI behavior, not a particular file, is the gate.
- Final review: fixed compatibility of old stored/join addresses, inaccurate config differences, non-Cafe responses, unsafe parser diagnostics, stale candidates, and superseded TLS retry. 187 focused tests passed. The one retry worker processes only the latest intent after in-flight I/O; it does not launch parallel attempts to hide timeout cost. The source patch does not aim to shorten a transport operation already underway.
- Ruling: test real TLS repair with locally issued certificates, preserve intentional no-enrollment behavior, and defer cross-network re-enrollment and whole-daemon lifecycle changes. No synthetic test substitutes for original multi-machine or systemd evidence.

### Integration

- [x] Independent review of the complete branch. Fix and rerun any affected files.
- [x] Typecheck CLI/daemon and Web; `gate:release` 8/8, full suite 3124 passed and 3 skipped. The installed final package passed the two-Home config and real read-only Pi loopback smoke. Original child history and Linux runtime evidence remain pending.
- [ ] Write Round 177 handoff, move the previous round to history, review every staged change before committing, locally merge to `main`, verify typecheck, push `origin main` once via the authorized path, check CI on that commit, and only then restart and read back the owning local daemon, Web build and logs. Preserve the branch and do not publish npm. If push or evidence is blocked, keep independent work done and report the precise blocker.
