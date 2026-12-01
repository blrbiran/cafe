# v4-18 — Agent liveness: a frozen Agent goes offline (#276)

Status: approved by the owner (2026-12-01, round 45); reviewed before implementation (see
"Review" below). Revises the v4-10 decision "agent sockets are not pinged" (§4 of the handoff).

## Problem

A member whose process is frozen (`SIGSTOP`, a sleeping laptop, a paused container) or whose
connection is half-open keeps `status: idle` forever. `offline` is written only when a socket
`close` arrives, and a frozen peer never sends FIN. The Registry, `cafe team status` and the Web all
say "online · idle", routing keeps choosing it, and an Order sent to it fails `no ack` 30 s later
while the member still reads healthy. The tester reproduced this with `SIGSTOP` (12 s frozen: still
online; Order `failed(no ack)`; member still `online/idle`).

## Why v4-10 excluded agent sockets, and why that no longer holds

v4-10 pinged only `daemon|peer` links: "dropping an agent by heuristic would fail an in-flight Order
and deregister the agent for no benefit". Since round 42 (#257, v4-16) a disconnect no longer fails a
durable, acknowledged assignment (the lease/deadline governs it and the client redelivers the
acked-only row after a restart), and a team member reconnects with the same identity (#208 resume
store). Disconnecting is now a safe, recoverable action. Keeping a second notion of health instead
("online but unresponsive") would add a state that every reader of `status` must remember forever.

Both client runtimes answer a WebSocket ping automatically: measured 2026-12-01 with Node 22.23
(pi, Codex/Claude bridges, MCP) and Bun 1.3.14 (omp) global `WebSocket` clients against a `ws`
server: 3 pings → pongs received. An idle healthy Agent is therefore never dropped.

## Design

1. **One truth.** `offline` means "the connection is gone". There is no `unresponsive` status. A
   dead connection is found by the transport and closed; the existing close path does the rest.
2. **Agent sockets are watched.** After a successful `initialize` with `kind: "agent"` the Daemon
   calls `watchLiveness(ws, { intervalMs: agentPingMs, misses: 3, onDead: terminate })`.
   `agentPingMs` defaults to 15 000 (test hook `CAFE_AGENT_PING_MS`), so a frozen Agent is offline
   within 45–60 s. Any inbound frame counts as proof of life (unchanged `watchLiveness` rule), so a
   busy Agent whose pong queues behind data is not dropped. `ui` sockets are still not pinged.
   Customers (`kind: agent` without a Barista registration) are watched the same way; dropping a
   frozen Customer only ends its subscriptions.
3. **`no ack` probes at once.** When `armAck` fails a target with `no ack` and that Agent's socket
   is held by this Daemon, the Daemon sends one ping now and terminates the socket if no frame
   arrives within `agentProbeMs` (default 5 000, test hook `CAFE_AGENT_PROBE_MS`). The failure in
   the Thread and the Registry then agree within seconds, and the next routing decision skips the
   member. An Agent on another Host is not probed here; its own Daemon's watcher covers it.
4. **Close path unchanged.** `terminate()` → `onPeerClosed()`: the Agent's record is removed from
   the Registry (`unregister`), non-durable pending targets fail `agent disconnected`, a durable
   acked target is kept (#257). When the process resumes, its client reconnects and re-registers.
   **Only a client with a resume store keeps its identity and its acked Order** (supervisor-managed
   workers via `CAFE_AGENT_RESUME_FILE`, team members). A hand-run `cafe barista run`, `cafe serve`
   or a plain pi session comes back as a new agentId and its in-flight Order fails
   `agent disconnected` — the v4-10 cost, now paid only by a process that really was unreachable for
   `misses × agentPingMs` (45–60 s), which could not have answered that Order meanwhile anyway.
5. **The client side recovers too.** A client whose own side is half-open (a laptop that slept
   through the Daemon's close) never hears the close: the global `WebSocket` cannot see pings and an
   idle client never writes. `CafeClient` (with `reconnect`) therefore sends `cafe/ping` after
   `CAFE_CLIENT_KEEPALIVE_MS` (default 45 s) without any inbound frame; any answer — including an
   older Daemon's `unknown_method` — proves the link, and a timeout closes the socket and runs the
   ordinary reconnect. The Daemon answers `cafe/ping` with `{}` (no events, no state).
6. **Daemon links unchanged:** 30 s × 2 misses, `CAFE_LINK_PING_MS`.

## Not in scope

- Application-level heartbeats from idle Agents (the transport ping is enough and costs nothing in
  Thread events; `/api/health` `eventsSinceStart` must not move while idle).
- Re-routing an Order whose target failed `no ack` to another member (routing policy, separate).
- Detecting an Agent whose process answers pings but whose model loop is stuck — that is #257's
  inject watchdog on the client side.

## Acceptance

1. Tester's probe (`r62-276-frozen-agent.mts`): after `SIGSTOP`, the member is offline within
   `misses × agentPingMs` (tests: < 2 s with a 200 ms interval) and `team status` online count drops.
2. An Order to the frozen member that fails `no ack` turns the member offline within `agentProbeMs`;
   "Order failed(no ack) while the member reads online/idle" no longer occurs.
3. An idle healthy Agent (Node and Bun client) is never dropped over many intervals; a busy Agent
   sending frames is never dropped.
4. `ws.terminate()` behaviour is unchanged; Daemon link liveness is unchanged.
5. A frozen-then-resumed team member reconnects with the same identity, and a durable acked Order
   it held is not failed by the disconnect.
6. An idle daemon's `/api/health` `eventsSinceStart` does not move because of pings.

## Review (independent subagent, 2026-12-01) and amendments

1. "Disconnecting is safe" holds only for clients with a resume store → scoped in item 4.
2. `AgentRecord.lastSeenAt` already exists (replicated, set at register/status change) → the
   proposed display-only `lastSeenAt` is **dropped**; `offline` itself is the evidence. No new field.
3. A client-side half-open link never recovered → item 5 (client keepalive) added.
4. A refused re-registration (`member_already_online`, `bad_identity`) retries forever with backoff
   — pre-existing behaviour, not made worse in practice (the old socket is closed before the
   resumed process returns). Out of scope; noted for a later item.
5. The probe needs a hook → `watchLiveness` returns `{ stop, probe(withinMs), lastSeenAt() }`; the
   probe runs on the watch attached to the peer currently registered for that agentId
   (`this.agents.get(agentId)`), so a replaced socket is never terminated by mistake.
6. Wording: the close path unregisters the record; on return the address may be reissued.
