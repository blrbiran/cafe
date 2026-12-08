# Worker credentials (user decision b, 2026-12-08)

Status: reviewed (independent security review, 1 CRITICAL / 1 IMPORTANT, adopted in §6); §2 implemented as hygiene. The draft was committed by mistake with the G2 change (955eba4) and is revised here. Decision recorded in the handoff: "scoped token + environment cleanup", under the principle "overall optimum, least technical debt, least human intervention".

## 1. Facts measured in the code

- A supervised worker's daemon address is always loopback: `index.ts:351` passes `daemonAddr: 127.0.0.1:<port>` to the supervisor, and `workerBaseEnv` puts it in `CAFE_DAEMON`.
- Loopback never needs the token. WebSocket: `Daemon.accept(ws, local)` with `local = isLoopback(req)` (server.ts:379); `initialize` checks the token only `if (!local)` (daemon.ts:1366); Host links (`daemon`/`peer`) are the only kinds that check it unconditionally, and a worker never opens one. HTTP: `server.ts:299` skips the token for loopback; metrics (541) likewise. Operator authority is the operator key file, not the token (`verifyOperatorCredential`, server.ts:488/642).
- So `CAFE_TOKEN` in a worker's environment grants the worker nothing it does not already have, and is a convenience copy of the network credential (the thing that lets a machine join, link to, or call the Root and other Hosts from the LAN).
- **It is not the only copy the worker can reach** (review CRITICAL): `GET /api/settings` returns the token to any loopback caller (server.ts:752-761, the #249 convenience), and the config file holding it is owned by the same OS user (`cafe config get token`). Workers are not isolated from the token, nor from each other: any local process can `initialize` as any agent on the loopback port.
- `workerBaseEnv` spreads the daemon's own `process.env`. When the daemon was started from a shell that carried identity variables (`CAFE_TEAM_DIR`, `CAFE_TEAM_MEMBER`, `CAFE_TEAM_LAUNCH_SPEC`, `CAFE_AGENT_RESUME_FILE`, `CAFE_VIA`, `CAFE_CONNECTOR_*` identity), every worker inherits them; a non-team worker then believes it is a team member (review M2 of v9). Team workers get their own values in the per-worker part (`supervisor.ts:1539-1543`), which overrides the base.

## 2. Design

1. **Workers receive no token.** `workerBaseEnv` stops setting `CAFE_TOKEN` and removes any inherited one. Every worker call is loopback, so behaviour is unchanged. This is **hygiene** (no ambient credential in every child process, logs and crash dumps), **not isolation**: see §6.
2. **Identity variables are never inherited.** `workerBaseEnv` removes `CAFE_TEAM_DIR`, `CAFE_TEAM_MEMBER`, `CAFE_TEAM_LAUNCH_SPEC`, `CAFE_AGENT_RESUME_FILE`, `CAFE_VIA` (read by cli/mcp.ts), the `CAFE_CONNECTOR_*` identity and runtime variables, and the per-invocation `CAFE_ATTACH`/`CAFE_DECLINE`/`CAFE_FILE_NAME` from the inherited environment. The per-worker part re-adds the ones a team worker owns. Tuning knobs (`CAFE_*_MS`, `CAFE_*_BIN`, `CAFE_HOME`, `CAFE_DISCOVERY`, `CAFE_HOST_AGENT`, …) still pass through (decision a: the worker inherits the person's development environment).
3. **One list, one place.** The removed names are a constant in `proc/worker-env.ts`; a test asserts that every `CAFE_*` name the code reads is classified (identity → removed, otherwise inherited), so a new identity variable cannot silently leak.

## 3. Why not a Barista-scoped token (the option as worded)

A scoped token protects only a channel where a token is checked. Every worker call is loopback, where no token is checked, so a scoped token would add an issuance/revocation/persistence subsystem (tokens surviving daemon restarts for resumed workers, validation on every call) with **zero** security gain — technical debt without effect. It would become meaningful only if loopback stopped being trusted (for example per-user isolation on a shared machine). That is a different decision; it is listed for the user, not built.

Neither removing nor scoping the env copy isolates a worker while the token stays readable over loopback and in a same-user file (§6).

## 4. What is deliberately not changed

- The pi extension does not delete `CAFE_TOKEN` from its own environment. Under a supervisor it no longer receives one; in a session a person starts by hand against a remote daemon, the agent's own `cafe` commands need it, and that environment is the person's.
- Connectors (`cafe connector start`) build their own environment and may talk to a remote daemon; out of scope.

## 5. Tests

- `workerBaseEnv` output has no `CAFE_TOKEN` even when the daemon environment has one; identity variables are removed; tuning variables survive; the per-worker part still sets team identity.
- Classification test over every `CAFE_*` name read in `packages/*/src`.
- Existing worker/team integration tests (supervised pi/omp fakes) keep passing: they exercise registration, reply, attachments over loopback without the token.

## 6. Review adoption and what real isolation would take

- CRITICAL adopted: the change is described as hygiene, not isolation. Real isolation needs one of: (a) stop returning the token on loopback `GET /api/settings` (the #249 Web convenience) and keep it out of files the agent's user can read; (b) run workers as a separate OS user or in a sandbox; (c) stop trusting loopback (per-connection credentials for agents). Each changes product behaviour and is a user decision.
- IMPORTANT adopted: loopback trust means workers are not isolated from each other (any local process can claim an agent identity at `initialize`). A same-host reverse proxy would make remote traffic look like loopback; that risk predates this change.
- MINOR adopted: the classification test reads only literal `process.env.CAFE_*`/`env.CAFE_*` names; a dynamically built name escapes it. `CAFE_HOME`, `CAFE_HOST_AGENT` and `CAFE_DISCOVERY` are inherited deliberately (decision a), noted in the classification.

## 7. Closing the `/api/settings` path: the premise did not hold (Round 93)

The decision after batch six was "return the token only with the operator credential (the Web already has an operator credential mechanism)". Checked against the code, the Web has **no** operator credential: `packages/web/src` never sends `x-cafe-operator-key`; every operator action in the Web is either loopback-trusted or refers the person to the CLI. And the token reaches loopback callers by **two** routes, not one:

- `GET /api/settings` returns `token` to any loopback caller (#249: Settings shows and copies it);
- `POST /api/host/join-command` (loopback, Root only) returns commands carrying `--token` **and mints a one-use enrolment invite** (#247: the join command runs as copied).

Gating both on the operator credential therefore removes the Web's token display and its runnable join command — a product change the decision did not intend. Not implemented; the options are put to the user (handoff, Round 93):

1. **A Web operator session**: `cafe web` (new) opens the browser with a one-time ticket derived from the operator key; the daemon exchanges it for an HttpOnly, SameSite=Strict session cookie; token reveal and join-command minting require operator key or session. Keeps #249/#247; a worker can still obtain it by reading the operator key file (the documented same-user boundary). Cost: a small session subsystem and a new command.
2. **Gate both routes on the operator header only**: the Web shows the mask and tells the person to run `cafe config get token` / `cafe host invite`. Simplest, regresses #249/#247.
3. **Keep loopback trust, document it**: loopback = the same-user boundary already accepted for the config file; no product change, no isolation gain.

**Decision (user, Round 93):** option 3 — keep loopback trust and document it as the same-user boundary ([ADR-0008](../../adr/0008-loopback-is-the-same-user-boundary.md)). Options 1 and 2 are not built.
