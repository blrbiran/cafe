# Worker credentials (user decision b, 2026-12-08)

Status: design, for independent review. Decision recorded in the handoff: "scoped token + environment cleanup", under the principle "overall optimum, least technical debt, least human intervention".

## 1. Facts measured in the code

- A supervised worker's daemon address is always loopback: `index.ts:351` passes `daemonAddr: 127.0.0.1:<port>` to the supervisor, and `workerBaseEnv` puts it in `CAFE_DAEMON`.
- Loopback never needs the token. WebSocket: `Daemon.accept(ws, local)` with `local = isLoopback(req)` (server.ts:379); `initialize` checks the token only `if (!local)` (daemon.ts:1366); Host links (`daemon`/`peer`) are the only kinds that check it unconditionally, and a worker never opens one. HTTP: `server.ts:299` skips the token for loopback; metrics (541) likewise. Operator authority is the operator key file, not the token (`verifyOperatorCredential`, server.ts:488/642).
- So `CAFE_TOKEN` in a worker's environment grants the worker nothing it does not already have, and hands the agent's shell the network credential: the thing that lets a machine join, link to, or call the Root and other Hosts from the LAN.
- `workerBaseEnv` spreads the daemon's own `process.env`. When the daemon was started from a shell that carried identity variables (`CAFE_TEAM_DIR`, `CAFE_TEAM_MEMBER`, `CAFE_TEAM_LAUNCH_SPEC`, `CAFE_AGENT_RESUME_FILE`, `CAFE_VIA`, `CAFE_CONNECTOR_*` identity), every worker inherits them; a non-team worker then believes it is a team member (review M2 of v9). Team workers get their own values in the per-worker part (`supervisor.ts:1539-1543`), which overrides the base.

## 2. Design

1. **Workers receive no token.** `workerBaseEnv` stops setting `CAFE_TOKEN` and removes any inherited one. Every worker call is loopback, so behaviour is unchanged; the network credential is no longer readable by an agent's shell.
2. **Identity variables are never inherited.** `workerBaseEnv` removes `CAFE_TEAM_DIR`, `CAFE_TEAM_MEMBER`, `CAFE_TEAM_LAUNCH_SPEC`, `CAFE_AGENT_RESUME_FILE`, `CAFE_VIA`, `CAFE_CONNECTOR_KEY`, `CAFE_CONNECTOR_NAME`, `CAFE_CONNECTOR_STATE`, `CAFE_CONNECTOR_CONFIG` from the inherited environment. The per-worker part re-adds the ones a team worker owns. Tuning knobs (`CAFE_*_MS`, `CAFE_*_BIN`, `CAFE_HOME`, `CAFE_DISCOVERY`, `CAFE_HOST_AGENT`, …) still pass through (decision a: the worker inherits the person's development environment).
3. **One list, one place.** The removed names are a constant in `proc/worker-env.ts`; a test asserts that every `CAFE_*` name the code reads is classified (identity → removed, otherwise inherited), so a new identity variable cannot silently leak.

## 3. Why not a Barista-scoped token (the option as worded)

A scoped token protects only a channel where a token is checked. Every worker call is loopback, where no token is checked, so a scoped token would add an issuance/revocation/persistence subsystem (tokens surviving daemon restarts for resumed workers, validation on every call) with **zero** security gain — technical debt without effect. It would become meaningful only if loopback stopped being trusted (for example per-user isolation on a shared machine). That is a different decision; it is listed for the user, not built.

Removing the token is strictly stronger than scoping it: the shell holds no credential at all.

## 4. What is deliberately not changed

- The pi extension does not delete `CAFE_TOKEN` from its own environment. Under a supervisor it no longer receives one; in a session a person starts by hand against a remote daemon, the agent's own `cafe` commands need it, and that environment is the person's.
- Connectors (`cafe connector start`) build their own environment and may talk to a remote daemon; out of scope.

## 5. Tests

- `workerBaseEnv` output has no `CAFE_TOKEN` even when the daemon environment has one; identity variables are removed; tuning variables survive; the per-worker part still sets team identity.
- Classification test over every `CAFE_*` name read in `packages/*/src`.
- Existing worker/team integration tests (supervised pi/omp fakes) keep passing: they exercise registration, reply, attachments over loopback without the token.
