# Plan: permanent Host identity (#519)

Spec: [2026-12-23-cafe-permanent-host-identity-design.md](../specs/2026-12-23-cafe-permanent-host-identity-design.md). Each step ends with its tests green.

1. **Hub decision.** `store/hosts.ts`: `plan` (pure read) and `enroll` (decides again, then writes) replace the per-invitation identity; one function in `daemon.ts` says who holds a name. Tests: decision table in `host-invite-store.test.ts`.
2. **Wire.** Invitations carry a name or `replaceHost`; redemption carries ID, slug, `settled` and the proof. Tests: `tls-host-enrollment`, `host-revocation`; fixtures in `tls-helpers.ts`.
3. **Home side.** `home-identity.ts` (ID precedence, settled, earlier conversations) used by startup and `connect`; startup writes a missing `host` and drops its own stale row.
4. **`cafe connect`.** Moves to `cli/src/join.ts`; publish, CA backup, restart, link wait. The old refusal and its helpers go. Tests: real CLI and daemons, spec §8.
5. **Text and docs.** Invitation text, Web copy, guides (en, zh), ADR.
6. **Packed acceptance.** Two Homes in `scripts/test-release.mjs`.
