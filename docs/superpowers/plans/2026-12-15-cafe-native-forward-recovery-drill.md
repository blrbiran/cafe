# Native Forward Recovery Drill Implementation Plan

> **For agentic workers:** Use `superpowers:executing-plans` to implement and verify this drill in the authorized native environment.

**Goal:** Prove that an actual launchd-managed candidate that commits a collection Order during its guarded shutdown is restored online after the predecessor is refused.

**Spec:** [Native managed collection rollback drill](../specs/2026-12-14-cafe-managed-collection-drill-design.md#additional-native-arm-schema-advances-during-the-guarded-shutdown). The old compatible and early-fence arms remain controls. This is not a capability publication, a forced database migration, or an install takeover.

## Package and environment gate

- [ ] Obtain approval to register and unload only uniquely labeled fixture jobs in the chosen launchd domain, with private account and Cafe Home paths. A read-only domain sample is not enough. If registration remains blocked, report the native gate as blocked; do not use a simulator or substitute another manager.
- [ ] Rebuild the existing predecessor and candidate from the recipe already in the drill, including loopback bind, distinct candidate version and candidate collection advertisement. Verify their protocol and schema ceilings, then confirm an unpacked fresh candidate reports schema 12 after startup. Do not change its migration ladder, force `user_version`, add a daemon hook, or pack a newly modified bundle whose contents were not checked.

## Extend `scripts/check-managed-collection.ts`

- [ ] Name the arms `control`, `early-fenced`, and `shutdown-race`. Share fixture creation, package checks, exact-result reads and cleanup. Preserve the slow-final early-fence assertion; `shutdown-race` uses immediate finals and asserts the normal initial candidate health check succeeds while database remains 12.
- [ ] In the shutdown arm, retain the existing “every candidate snapshot fails” behavior but key it by original candidate **PID**. Prove the candidate is healthy by an independent direct health and complete snapshot before injection. A guarded `/api/shutdown` whose exact `x-cafe-expected-pid` and `x-cafe-expected-home` headers are present may be held. Pass through the pre-upgrade unguarded shutdown. Before forwarding, use a deadline under the production three-second shutdown budget to create and settle the real policy Order and read schema 13; forward both headers and the daemon’s actual response. On drift, missing or partial guard, budget expiry or incomplete settlement, abort with no synthesized receipt.
- [ ] After forwarding, require the daemon’s real successful response and positive old-PID exit. Let `waitHealthy` continue receiving its normal marked snapshot failure until `applyUpdate` returns, so the fallback is exercised. Trace `defaultRunner` calls and attribute any start only to the post-shutdown recovery path; the script never issues it. Count recovery starts for the random label independently.
- [ ] Pass the replacement’s complete snapshot and health through unchanged after independently proving its distinct manager PID/Home/listener. Assert `ok: false`, `rolledBack: false`, the original 503 and `schema_too_new`, candidate `current`, retained predecessor `lastGood`, no `pending`, preserved backup, and exact original and two policy finals. Re-run explicit rollback and prove PID/selection/event digest unchanged. Retain old-binary/backup refusal on `early-fenced`; don’t duplicate it here.

## Verify

- [ ] Exercise proxy routing, guard forwarding and timeout/drift rejection on loopback before native work. Use `tests/update.test.ts` for the existing decision controls; do not add another parallel launchd state machine.
- [ ] Run the packed-native drill with the real manager. Record the exact archive hashes, source revisions, all three arm outputs, guarded response, native command trace, replacement PID evidence and cleanup. Confirm the live Cafe job and production feature advertisement were not changed. A blocked, failed or unattributed arm is not a pass; runtime or packaging tests do not substitute for native evidence.

## Round 134 status

The three-arm fixture and guarded proxy are implemented. Isolated loopback tests cover the original header pair, wrong or partial guard, callback drift and loss of budget before forwarding; these are transport controls, not native receipts. The existing updater and schema tests remain the decision controls. No fixture registration or real-manager acceptance was performed. Keep the advertised capability unchanged.

## Round 135 package readiness

The two packages were rebuilt offline from private copies of the schema-12 predecessor and the reviewed shutdown-race candidate, with fixture-only loopback binding. The packed CLIs report protocol 7 with open ceilings 12 and 13. Both served Health at startup schema 12 in their own loopback foreground processes. The candidate alone advertised the collection policy. The three-arm invocation was blocked before launchd registration; the native package and environment gate remains open for the manager step.

Use the ignored `output/round135-native.CM3HxD` fixture directory if its archives still match these digests. The normal published feature set is not part of the fixture.

```text
blrbiran-cafe-0.2.0.tgz                   cbe9f4212c2dc8f3fcfb24244d7b6f08242dc01534166ea3b42016c0f279cdd7
blrbiran-cafe-0.2.0-round135.fixture.tgz  d648ed4ad20fa0b1ddd8878ee74119df4a667a66134a00c69be8d4c907fa493e
```
