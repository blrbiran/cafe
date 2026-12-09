# v4-6 — Transport security: TLS between cafe daemons and agents (#61)

Status: **implemented 2026-11-24 (phase 1).** Drafted 2026-11-23 from
dogfooding ledger #61. The owner approved Q1–Q5 as recommended and confirmed
that the design requires both SAN validation and fingerprint pinning.

Implementation notes (2026-11-24):

- **Leaf keys are RSA-2048, not ECDSA P-256.** `node-forge` 1.x has no EC key
  generation (`pki.ec` does not exist), and the spec's own constraint was "no
  new dependency beyond `node-forge`". RSA costs ~23% more CPU per handshake
  (§2), paid once per connection and per reconnect; cafe keeps one long-lived
  WebSocket, so steady-state cost is unchanged. Moving to ECDSA later means
  generating the leaf with Node's own `crypto.generateKeyPairSync("ec", …)` and
  signing the TBSCertificate by hand, or adding a second library — not done here.
- **Trust bootstrap**: a Root with no CA creates one; a child with a configured
  `root` and no CA fetches the Root's public `ca.crt` (`GET /api/tls`), refusing a
  configured-pin mismatch and persisting a TOFU fingerprint; a standalone Daemon
  creates a local CA. If the Root is unreachable at boot, the child starts on an
  in-memory local CA (never plaintext) and its daemon-to-daemon links stay on
  `ws://` until enrolment succeeds.
- **No daemon-to-daemon leaf signing over the network yet** beyond the Root
  issuing to the child's SANs on `POST /api/tls/leaf`; phase 2 (mutual TLS) is
  still out of scope.

## 0. Why

Today cafe's transport is plaintext end to end:

- `packages/daemon/src/server.ts` builds the server from `node:http`; there is no
  `https` branch and `/ws` upgrades are never encrypted.
- The shared token travels inside the `initialize` frame after a plain `ws://`
  handshake (`packages/daemon/src/daemon.ts`, `connectRoot()` opens
  `ws://<root>/ws`), so anyone on the same LAN who can capture packets has full
  access: ask Orders as any Customer, read every Thread, trigger updates.
- `advertise` / `lanAddress()` make the daemon listen on `0.0.0.0`, so "it is only
  my machine" does not hold once a second Host joins.
- `tokenOf()` also accepts `?token=`, which lands in logs, shell history and any
  proxy in between.

The user's four constraints (confirmed): no purchased certificates; as few npm
packages as possible; no meaningful latency cost; do not raise the Node floor more
than necessary (22.18 → 22.19 was agreed). The Web UI stays on http this round.

## 1. Goals / non-goals

Goals (phase 1 — server authentication):

1. A Root-generated CA signs a leaf certificate per Daemon; nothing is bought.
2. Peers verify the server they dial. Verification failure is **fail-closed** —
   no silent downgrade to plaintext.
3. Agents keep using the token, now inside TLS. Agent identity/cert lifecycle is
   out of scope; a short-lived agent does not get its own certificate.
4. Certificate renewal is hot (no daemon restart, no fleet-wide reconnect storm).

Non-goals this round: mutual TLS between daemons (phase 2), any change to the Web
UI's scheme, per-person certificates, an external CA / `step-ca`.

Anti-goals (would make the round a failure even if it "works"): a fallback to
plaintext on handshake error (that is a downgrade attack); a 90-day leaf with no
proven renewal path (that is an outage on day 90); leaving `?token=` in place.

## 2. Constraints measured (2026-11-23, Node v22.23.1, loopback)

These numbers only establish order of magnitude; they are not absolute for a real
network.

| Scenario | plaintext | TLS | delta |
|---|---|---|---|
| HTTP new connection p50 | 0.54 ms | 2.19 ms | +1.65 ms |
| WS handshake p50 / p95 | 0.95 / 4.55 ms | 2.00 / 9.80 ms | +1.05 / +5.25 ms |
| ECDSA P-256 leaf handshake p50 | — | 1.60 ms | faster than RSA by ~23% |
| WS message round trip | 0.12 ms | 0.098 ms | no measurable difference |
| HTTP keep-alive per request | 0.177 ms | 0.149 ms | no measurable difference |
| 8 MB download | 321 MB/s | 292 MB/s | −9% |

cafe's agents hold **one long-lived WebSocket** (`packages/protocol/src/client.ts`
connects once and reconnects), so the handshake delta is paid at startup and on
reconnect only. Steady-state cost is zero to within noise, which satisfies the
latency constraint.

Dependency choices verified: phase 1 needs **no new dependency** — `node:https`
for the server and Node 22.19's `tls.setDefaultCACertificates()` to make the global
`fetch` / `WebSocket` trust the Root CA. `undici` is the fallback if the Node floor
cannot move (`Agent({ connect: { ca } })` + a per-connection dispatcher). Phase 2
needs `undici` (or the `ws` package's client options) because the global
`WebSocket` cannot carry a client certificate. Certificate generation needs
`node-forge` (one package, 0 transitive dependencies, 1.8 MB); `selfsigned` was
rejected for pulling in 23 transitive packages.

## 3. The shape

### 3.1 Ports

- **4778** carries TLS. Agents, the CLI, connectors and cross-host daemons use it.
- **4777** stays plaintext and serves the Web UI plus loopback-only local calls.
  The Web UI keeps working unchanged because `wsUrl()` already follows
  `location.protocol`.

Same-port sniffing (read the first byte `0x16` and switch) was rejected: it works,
but it multiplies the failure paths (handshake failure, proxies, health checks) for
no benefit.

### 3.2 Certificates

- The Root generates a CA once (`CAFE_HOME/tls/ca.crt` + `ca.key`, mode 0600,
  ~10-year validity). The CA private key never leaves the Root.
- Each Daemon gets a leaf certificate, ECDSA P-256, 90-day validity, with a SAN
  that lists the hostname, `advertise`, **every** non-internal IPv4 address
  (`localAddresses()`; #91 — a machine on a LAN and a VPN is dialled on both),
  the extra names in `security.tls.sans` (`cafe daemon renew-cert --san`),
  `127.0.0.1` and `localhost`. The running Daemon re-checks every 5 minutes and
  reissues (same key) when a name is missing; `cafe doctor` names it. SAN must include the IPs: connecting to `127.0.0.1` against a
  DNS-only SAN fails with `ERR_TLS_CERT_ALTNAME_INVALID` (measured).
- Only `ca.crt` and the node's own `cert`/`key` are distributed; the CA key is not.

### 3.3 Trust bootstrap (the critical step)

If the CA itself is delivered over the existing plaintext channel, a
man-in-the-middle simply replaces the CA and TLS buys nothing. The plan is
trust-on-first-use with a pinned fingerprint:

- `cafe root show` prints the CA's SHA-256 fingerprint
  (`X509Certificate.fingerprint256`).
- `cafe connect <host:port> --token <t> --ca-fingerprint <sha256>` verifies the
  fingerprint on first contact and stores it as `security.tls.caFingerprint`.
  After that, only certificates issued by that CA are accepted.
- Without a fingerprint, first contact is allowed (TOFU) with a loud warning; once
  a fingerprint is stored, a mismatch is refused unconditionally.
- Each peer checks the certificate chain against the enrolled CA, validates the
  dialed DNS name or IP against the SAN, and checks the separate peer identity pin
  from §5. `checkServerIdentity` receives the leaf, so it must not compare the leaf
  fingerprint with `security.tls.caFingerprint`.

Both SAN-completeness and fingerprint pinning are done together; they cover
different failures (see §5 detail A).

### 3.4 Config surface

```yaml
security:
  mode: tls          # tls (default) | plaintext
  tls:
    port: 4778
    ca: ~/.cafe/tls/ca.crt
    caFingerprint: "sha256:…"   # TOFU pin
```

- In `mode: tls`, any TLS failure is an error; there is no plaintext fallback.
- Plaintext must be asked for explicitly (`mode: plaintext`). Loopback is
  permitted to stay plaintext by default so local CLI/Web keep working.
- Certificate paths and the TLS port are restart-required; the pin can change hot.

### 3.5 Renewal

`https.createServer({ SNICallback })` returning a fresh `SecureContext` makes new
connections use the new certificate with no restart (measured: 200 → 200). The CLI
exposes `cafe daemon renew-cert`; the Root can also push a reissued leaf. Short
validity is only enabled **together with** a working renewal path — see detail B.

### 3.6 Plaintext residue to fix in the same round

- Drop the `?token=` query parameter; keep `Authorization: Bearer` only.
- Replace every hard-coded `ws://` with a `daemonUrl()` helper so `wss://` is
  expressible (`packages/daemon/src/daemon.ts` has several sites, including
  `connectRoot()` and the direct-link `WebSocket`).
- `cafe doctor`, `cafe root test` and `serve`'s attachment download use hard-coded
  `http://`; make them follow `security.mode`.

## 4. Approaches considered

**A. Two ports, TLS on 4778, plaintext loopback on 4777 (chosen).** Simple, keeps
the Web UI untouched this round, and gives a clear "this is local only" boundary.

**B. One port with protocol sniffing.** Rejected (§3.1).

**C. TLS everywhere including the Web UI now.** Rejected this round by the owner;
it forces browser trust-store issues and self-signed warnings on the UI, which is
a separate product problem.

## 5. Approved certificate checks and lifetime

**A. SAN and fingerprint pin.** Use both. The CA fingerprint authenticates the
trust anchor at enrollment. Rejecting an unexpected leaf under that CA also
requires a separate per-peer identity pin in addition to SAN verification.
The implementation plan must specify pin provisioning and authenticated key
rotation.

**B. Leaf validity: 90 days with automatic renewal.** 90 days shrinks
the exposure window from a leaked key but requires that renewal actually works,
because fail-closed means there is no plaintext rescue when the fleet expires at
once. Recommendation: land the SNICallback hot-renewal and the renew command
**first**, then enable 90-day leaves; do not ship the short validity before the
renewal path is proven.

## 6. Owner decisions

| # | Question | Approved decision |
|---|---|---|
| Q1 | Is `node-forge` acceptable for CA/leaf generation? | **Yes** — one package, 0 transitive deps. If zero-dependency is a hard rule, require a preinstalled OpenSSL and generate via CLI (worse on Windows). |
| Q2 | Where does the CA private key live? | `CAFE_HOME/tls/ca.key`, 0600, Root only. External CA later, not this round. |
| Q3 | Leaf validity 90 days + auto-renew, or 825 days? | **90 days, but only after the renewal path ships** (detail B). |
| Q4 | Keep `mode: plaintext`? | **Keep**, default `tls`, document it as a local/isolation escape hatch. |
| Q5 | When does the Web UI move to https? | Not this round. Ports and `wsUrl()` are already prepared for it. |

## 7. Acceptance criteria

1. With `security.mode: tls`, a plaintext client dialing 4778 fails, and a TLS
   failure never falls back to plaintext (verify with an old-TLS-only probe).
2. `cafe connect --ca-fingerprint <wrong>` fails with an actionable message; with
   the correct pin, a forged leaf from the same CA is rejected.
3. Under `mode: tls`, loopback `cafe status` / `cafe ask` still work (either via the
   plaintext loopback port or via TLS — pick one and document it).
4. After renewal, no restart is needed and new connections use the new certificate.
5. Performance regression baseline (suggested `npm run perf:tls`): steady WS
   round-trip p95 within 10% of plaintext; new-connection p95 delta under 10 ms.
6. `rg 'ws://' packages/` shows only the allowed loopback/plaintext branch;
   `rg 'http://' packages/cli/src` Root probes follow the scheme.
7. `rg 'searchParams.get\("token"\)' packages/` returns nothing.

## 8. Impact list (for the implementation round)

| File | Change |
|---|---|
| `packages/daemon/src/server.ts` | `https` (or dual-port); `upgrade` branch; drop query token |
| `packages/daemon/src/config.ts` | `security.*` in schema, `CONFIG_KEYS`, `DIFF_KEYS`, `configApplyMode` |
| `packages/daemon/src/daemon.ts` | `daemonUrl()` scheme helper; `connectRoot()` / `link()` support `wss://` |
| `packages/protocol/src/client.ts` | accept `https://` / `wss://` or a `tls` option; set CA before connecting |
| `packages/cli/src/main.ts` | `base()` follows scheme; `root test`; `connect --ca-fingerprint`; `renew-cert` |
| `packages/cli/src/doctor.ts` | Root probe over TLS; new checks for validity and fingerprint match |
| `packages/cli/src/serve.ts` | attachment base URL follows the scheme |
| `packages/web/src/api.ts` | no change; just ensure the http UI never dials 4778 |
| `package.json` | `engines.node >= 22.19`; `node-forge` as optionalDependency (Root cert generation only) |
| README / README_zh / SKILL | TLS section: `cafe root show`, `cafe connect --ca-fingerprint`, `security.mode`, ports |

## 9. Honest boundaries

- Verified: every code location above, `tls.setDefaultCACertificates` being
  `@since v22.19.0`, the dependency counts, and all the handshake / throughput /
  pinning / hot-renewal numbers on this machine.
- Not verified: absolute latency over a real network; `SNICallback` behaviour on
  Windows/macOS differences; `node-forge` long-term compatibility past 22.23.1.

## 10. As built (2026-11-24)

Phase 1 is implemented. Three §5 requirements were missing from the first cut and
were closed on 2026-11-24 night, each with a test that failed first:

- **Leaf renewal (§5 B).** A leaf is valid 90 days. Renewal used to be manual
  (`cafe daemon renew-cert`) and `ensureLeaf` only reissued when the SAN set
  changed, so a restart kept an expiring leaf and a fleet that never restarts
  would expire together under fail-closed. Now a leaf inside 21 days is reissued
  at start, and a running Daemon checks every 5 minutes (6 hours before #91) and renews in place
  (`setSecureContext`, written through to disk). A child with no CA key asks the
  Root and retries next tick if the Root is unreachable. `tls/store.ts`:
  `leafNeedsRenewal`; `daemon.ts`: `startLeafRenewalCheck`,
  `tlsContext.renew`; `index.ts` wires both.
- **Per-peer leaf pin (§5 A).** `security.tls.pins` and `checkPeerPin` existed
  with no production caller, so an unexpected leaf issued under the trusted CA was
  accepted. Daemon-to-daemon `wss://` now passes `checkServerIdentity`: first
  contact records the leaf under `host:port` (persisted), a different leaf is
  refused. `daemon.ts`: `linkOptions(peerAddr)`, `recordPeerPin`.
- **Exact SAN coverage.** `ensureLeaf` decided "already covered" with a substring
  test, so `127.0.0.1` covered `127.0.0.10` and `desk` covered `desk.example`; the
  stale leaf was kept and the new name failed with
  `ERR_TLS_CERT_ALTNAME_INVALID`. `certs.ts`: `sanCovers()` compares whole
  `subjectAltName` entries.

Still phase 2: mutual TLS (client certs per peer) and ECDSA leaves
(`node-forge` 1.x has no EC keygen).

### 10.1 Follow-up (2026-11-24, same day): rotation × pin, and the SAN gap

The three fixes above interacted in ways that would only show up in a real
rolling network. Four defects were found by reading the code and confirmed with
thrown-away experiments before any test was written:

1. **The custom `checkServerIdentity` disabled SAN verification.** Node
   *replaces* the default identity check when this option is supplied; it does
   not run both. The pin checker therefore made every Daemon-to-Daemon `wss://`
   link skip SAN verification — a leaf for `somewhere.invalid` was accepted when
   dialling `127.0.0.1`, undoing the exact-SAN fix above. `pinnedIdentityCheck`
   now calls Node's `tls.checkServerIdentity` first and the pin second.
   `tests/tls-pinned-san.test.ts` (which also pins the old behaviour down as the
   regression).
2. **Renewal changed the leaf key, so pins would reject the fleet on rotation.**
   `issueLeaf` always generated a new RSA key pair; the pin named the whole
   certificate, so the first renewal (start window, 6 h tick, or `renew-cert`)
   made every pinned peer refuse. `issueLeaf(ca, sans, days, key?)` now re-signs
   the existing key (or an SPKI sent by a child), and `ensureLeaf` / `renew` /
   `POST /api/tls/leaf` all pass it through. `tests/tls-key-continuity.test.ts`,
   `tests/tls-renew.test.ts` (the child case).
3. **Pins now name the key (SPKI), not the certificate.** Certificate
   fingerprints change on every renewal; the key does not. Old certificate pins
   are still accepted while that leaf is unchanged and are **upgraded in place**
   to the key pin on that connection (`checkPeerPin` returns `upgrade`), so an
   upgrade never locks a network out. `certs.ts`: `keyFingerprintOf`; `trust.ts`:
   `checkPeerPin`, `pinnedIdentityCheck`.
4. **`POST /api/tls/renew` did not write the leaf to disk.** It swapped memory
   only, so the next restart served the stale (possibly expiring) leaf again. It
   now goes through `tlsContext.renew`, which writes through. The printed
   fingerprint is still the certificate's.

A pin that genuinely changed (a reinstalled Host) is cleared with
**`cafe host pin <host:port> --clear`** — the refusal message used to name
`cafe connect … --reset-pin`, which never existed. `tests/tls-cli.test.ts`.

### 10.2 Follow-up (same day): the recovery paths

Three more ways the fleet could get permanently stuck, found the same way:

5. **`ensureLeaf` never checked the issuer.** It kept a leaf whose SANs matched and whose expiry was
   fine even when a different CA had signed it. A Host that booted on the temporary local CA and
   then enrolled the real one therefore kept a leaf no peer accepts — across restarts, with no
   rescue. `certs.ts`: `issuedBy()`; `ensureLeaf` reissues (keeping the key) when the leaf is not
   issued by the CA in force. `tests/tls-lifecycle.test.ts`.
6. **The documented enrolment retry did not exist.** `bootstrap.ts` said a child runs on a temporary
   CA and "retries enrolment before the next dial to the Root", but nothing retried: a child started
   before its Root never left the temporary CA (`network` stayed false) and never connected.
   `daemon.ts`: `startEnrolmentRetry()` (immediate attempt, then on the leaf-check tick) calls
   `tlsContext.enrol`, which fetches the CA, reissues the leaf for the existing key, flips
   `network`, and re-points the uplink. `tests/tls-bootstrap.test.ts`.
7. **`cafe daemon renew-cert` on a stopped daemon rotated the key.** It called `issueLeaf` with no
   key, so it changed the identity exactly like the online renewal used to. It now re-signs the key
   on disk. `tests/tls-cli.test.ts`.
### 10.3 Joining by the main address, and TLS addresses between Daemons (2026-11-24, dogfooding #79 #80 #81A)

**Problem.** Two gaps left the Daemon↔Daemon traffic in plaintext under the default `security.mode: tls`:

- **#79 enrolment was fail-open.** `root:` holds the address people type: the Root's *main* port (what
  `cafe daemon status` prints, what README tells `cafe connect` to use). Enrolment sent HTTPS to that
  port, which speaks plaintext, so it always failed (`wrong version number`); the child then started on a
  temporary CA, `network` stayed false, and `connectRoot()` dialled `ws://` in plaintext. The Root showed
  it online. The retry reused the 6-hour leaf-check tick and the same wrong port.
- **#80 the address model never carried TLS.** `url()` was always `ws://<advertise>:<main port>`, so
  `/api/daemons`, `knownDaemons` and the children's `peerUrls` were plaintext; `link()` kept the stored
  scheme, so direct links (ADR-0004) were `ws://` even on an enrolled network and never checked a pin.

**Decision (owner: "按你的建议", 2026-11-24).**

1. **`root:` stays the main address.** Nobody has to know a second port. `GET /api/tls` (public, served
   on both listeners) now also returns `tlsPort`. A child discovers the Root's TLS port from the main
   address, over plaintext — safe, because the CA it receives is checked against `caFingerprint`
   (or recorded on first use, exactly as before) and the TLS port is only ever dialled with that CA.
   A `root:` that already names the TLS port keeps working (discovery tries HTTPS on it when plaintext
   fails), so existing configs are not broken.
2. **Fail-closed while not enrolled.** With `security.mode: tls` and a `root`, a child that has not
   enrolled the network CA does **not** dial the Root at all. It keeps serving its own machine (Web UI,
   local Agents) and reports "waiting to join the network: <reason>" in the log, `cafe doctor`,
   `/api/health` (`tls`) and `cafe daemon status`. Enrolment retries with backoff, 5 s doubling to 5 min
   (`timing.enrolRetryBaseMs` / `enrolRetryMaxMs`), not on the 6-hour leaf tick.
3. **A Daemon's address names its TLS endpoint.** On an enrolled network `url()` is
   `wss://<advertise>:<tls port>`; plaintext mode keeps `ws://<advertise>:<main port>`. Root records,
   `knownDaemons` and `peerUrls` therefore carry `wss://` once the Daemons run the new code.
4. **Every outgoing Daemon connection resolves its address the same way.** One resolver is used by
   `connectRoot()`, `link()` and the Root's probes (`Test connection`, address verification, reconnect,
   announce): `wss://` is used as is; a `ws://` or bare `host:port` (a hand-set pin, an address learnt
   from an older Daemon) is upgraded by discovering that Host's TLS port. On an enrolled network it never
   falls back to plaintext; an address whose TLS port cannot be found is an error, not a downgrade.
   HTTP probes follow it (`wss` → `https` with the network CA), so the token no longer crosses the LAN in
   plaintext on those paths either.
5. **Diagnosis (#81A).** `cafe doctor` / `GET /api/doctor` add a `tls` check: mode, TLS port, network CA
   fingerprint, leaf expiry (warn inside the 21-day window with `cafe daemon renew-cert`), whether the
   leaf's SAN covers `advertise` / the LAN address, and — on a child — enrolled vs waiting (with the
   reason). Plaintext mode says TLS is off instead of staying silent. Supervised Baristas that gave up
   (#82) are reported there too.

**Not changed.** The CA pin and the per-peer leaf-key pin stay separate; the pin key is the `host:port`
actually dialled (the TLS port). Plaintext 4777 still serves the Web UI and loopback. Mutual TLS and
ECDSA leaves remain phase 2.

**Upgrade note.** A child that used to run "connected" in plaintext because its `root:` named the main
port will, after upgrading, either join over TLS (the normal case) or show as waiting with the reason —
for example a Root still on an older release (no `tlsPort` in `/api/tls`, so only a `root:` naming the
TLS port works), or a container that cannot reach the Root's TLS port.

### 10.4 The accepting side is fail-closed too (2026-11-24, dogfooding #89)

§10.3 made every *dial* TLS, but a TLS Daemon still accepted a Daemon link on its plaintext port:
a child left on `security.mode: plaintext` (or an older build) joined a TLS Root over `ws://`, with the
token in its `initialize` frame, and showed as online. Both listeners share one upgrade handler, so the
handler now passes whether the socket is encrypted (`req.socket.encrypted`) to `Daemon.accept()`.

- With TLS on, an `initialize` of kind `daemon` or `peer` on the plaintext port is refused with
  `tls_required`; the message names the TLS port and the fix (upgrade, `security.mode: tls`, restart).
  `ui` and Agent connections are unchanged (the Web UI and loopback tools stay on the main port).
- The Root records the refused Host: `DaemonRecord.refused = { reason: "plaintext", at }` (offline, no
  address kept), `/api/health.tls.refused`, and a `tls-links` doctor check (fail) naming each Host and
  its cafe version. A later TLS join replaces the record and clears the refusal.
- The CLI `cafe doctor` no longer probes `http://<root>/api/health` with the token when TLS is on; it
  reports the hub as the local daemon sees it (the daemon holds the wss uplink), and says it cannot
  check while the daemon is down. Plaintext mode keeps the direct probe (the person chose plaintext).
- Web: the Network page shows "Refused: not encrypted" with the fix; "Online" now explains that it means
  connected to the hub, and Test reports "Reachable from this machine" (#83 point 4).
- Upgrade note: a child must be upgraded together with its Root; until then the Root refuses it.

Tests: `tests/tls-accept.test.ts` (refused uplink + reason, refused `peer`, `ui` still served, plaintext
Daemon unaffected, a refused Host that rejoins over TLS), `tests/doctor.test.ts` ("cafe doctor on a TLS
machine"), `tests/web-host-reason.test.ts`.

### perf:tls (#61 criterion 5, 2026-11-25)

`npm run perf:tls` starts one scratch TLS Root and compares its plaintext and TLS ports on loopback:
three alternating rounds, median p95 per transport. Measured on the owner's Mac (Node 22.23):
new connection (connect + handshake + `initialize`) **+2 to +6 ms p95** — target met every run;
steady round trip p95 is 0.05–0.1 ms on both, and the TLS difference is **within ±0.04 ms** — the
"within 10%" target flips between −14% and +55% across runs at that scale, so it is reported but
is not a meaningful gate on loopback. An absolute bound (e.g. "< 0.1 ms p95") is the honest form.

See also [v4-9](v4-9-lan-https.md): the TLS port serves the Web UI to other devices (`/ca.crt`, `/api/tls.web`).
