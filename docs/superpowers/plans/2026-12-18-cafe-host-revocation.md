# Plan: removing a machine revokes it (spec rev.2)

Spec: `docs/superpowers/specs/2026-12-18-cafe-host-revocation-design.md`.

1. **Tests first** — `tests/host-revocation.test.ts` (TLS Root + two enrolled children): spec §5
   items 1–5, 7, 8; run, expect failures.
2. **Root** (`daemon.ts`):
   - `revokedMessage(host)` helper; `host_revoked` → 403 in `server.ts`.
   - `forgetHost`: resolve falls back to `store.hosts.getHostIdentityByHost`; right after the online
     checks write `{ ...identity, state: "revoked", revision: revision + 1 }` in a transaction;
     after the cleanup close `hostLinks` with that Host ID and send `host/bindings` to enrolled
     children; return `revoked`.
   - `accept`: a revoked binding → `host_revoked`.
   - `issueHostChallenge`, `renewHostLeaf`, `redeemHostInvite` replay: revoked → `host_revoked`.
   - `createHostInvite` name conflict on a revoked binding names `--replace`.
3. **People**: CLI `host forget` text by `revoked`; Web remove dialog text by the Root-marked `enrolled` flag (zh/en; `hostId` falls back to the name on plaintext);
   network guides (en/zh); handoff §4 v4-8 line.
4. ~~`declaredParentHost`~~: checked, not a bug (spec §6.8).
5. Verify: related suites (forget-host, tls-*, host-*), negative control (no revoke write → test
   fails), typecheck, full suite, web check; restart daemon; push; CI.
