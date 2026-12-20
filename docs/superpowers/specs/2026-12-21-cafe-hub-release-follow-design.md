# Cafe: a child runs its hub's release (Round 171, #27)

Status: **rev.2**, after independent review (§8). The owner approved the direction on 2026-12-21: children follow the hub, with no opt-out in v1.

This round delivers **A1**: everything a follow needs, triggered by one command on the child (`cafe update follow`). **A2**, where the daemon triggers the follow by itself, waits for the next round: its systemd and retry paths can only be accepted on CI's native-service job (§7).

## 1. Problem

Round 169 made the network run one release: a connection on another protocol is refused, with no negotiation. The rule is right, but nothing helps a person get there.

- **The managed updater cannot cross a protocol change.** `cafe update apply` refuses any release whose protocol differs (`update.ts` stage check). The protocol changed 10 times between 2026-11-18 and 2026-12-21, so the staging, drain, backup, health check and fallback cover only the upgrades nobody needs help with.
- **A real upgrade is three manual steps on every machine.** The operations guide says: stop every daemon, install everywhere, then restart sessions. The tester's ssh1 has stayed on schema v6 for several rounds, which blocks #376.
- **One machine runs several installations at once.** The terminal's `cafe`, the autostart job, the pi/omp settings path, the Claude plugin argv and the skill symlink each point at their own install. `update apply` moves only `current` and the job.
- **Release directories are keyed by version.** Every `main` build is `0.2.0`, so a second build with different contents gets `release_conflict`.
- **The refusal advice names a release that does not exist yet:** "npm i -g @blrbiran/cafe@0.2.0".
- **The Round 171 walkthrough found more on the same path:**
  - **P1-1:** `update check` offered a downgrade.
  - **P2-1:** a parallel health read showed the replaced daemon.
  - **P2-2:** the hub only said "offline: laptop".
  - **P2-6:** the guide told three upgrade stories, and its backup step fails without `--to`.

  P1-1, P2-1 and P2-2 are already fixed on this branch; see §3.9.
- **`cafe extension install --agent omp` cannot work from a published release.** omp installs package directories (`omp install <file>` fails with `ENOTDIR … /package.json`), and `extensionPackageDir` finds no `@cafe/pi-extension` package next to `dist/pi-extension.js`.

**Verified facts:**
- The release is pure JS: `node:sqlite` is built in and the optional `ws` natives are excluded. The tarball is 1.4 MB and runs on macOS and Linux.
- `build-release --skip-web` takes about 0.2 s. A web build takes about 4 s.
- pi 1.7.0 and omp 19.4.1 both load the extension through a symlink, including a link named `cafe.js` that points at the `.ts` source. omp also accepts a directory that holds `package.json` and that link, and keeps loading it after the link is retargeted. Checked with the no-model probe (`CAFE_PROBE=1`, `--mode rpc --no-session`).
- A static re-export shim works for pi but not for omp.

## 2. Goals and non-goals

Goals for A1:
- **G1.** Upgrading a TLS network across a protocol change means upgrading the hub, then running `cafe update follow` on each child. That one command fetches the hub's release over the authenticated link and applies it with the existing updater, with its drain, backup, switch, health check and forward-only fallback. There is no per-machine `git pull`, `npm ci` or job reinstall.
- **G2.** After a follow, every entry point on the child runs the followed release: the CLI on PATH, the daemon (job or spawned), headless and TUI pi/omp, the Claude plugin, the Codex hook and the skill.
- **G3.** Builds with the same version and different contents coexist, and the identity shows in `cafe --version`.
- **G4.** There is one upgrade story in the docs. The hub says why a machine is offline. `update check` never offers a downgrade. A health read never shows a daemon that the same command replaced.

Non-goals:
- The daemon triggering the follow (A2, next round).
- Canary rollout or batches.
- Following an older hub.
- Following on a plaintext network.
- Crossing protocols with `cafe update apply` on a hub.
- Compatibility windows.
- An opt-out switch.
- Windows. cafe does not support it today: it has no service job and relies on symlinks and `tar`.

## 3. Design

### 3.1 The rule

**A child runs its hub's release.** A Home's `current` is changed only by `cafe update apply` (same protocol) and `cafe update follow` (the hub's release). The CLI on PATH runs `current` only when `current` is a **healthy** release, recorded as `lastGood` by the updater after its health check, and speaks a **newer** protocol than the CLI's own install. In every other case it runs itself, as today. Hubs and standalones never get a newer `current` than their own install, so nothing changes for them.

### 3.2 Release identity

- `scripts/build-release.mjs` changes three ways:
  - It always writes `"cafe": { "protocol": N }` into the release `package.json`.
  - With `--build-id`, it stamps the version as `<version>+<id8>`, where `id8` is the first 8 hex digits of the release-tree digest computed before the stamp.
  - With `--out <dir>`, it writes elsewhere. The default stays `./release`.
- A publishing build does not stamp.
- `update.ts` keeps keying `releases/<version>` and keeps comparing health versions, because a stamped release reports its stamped version.
- `releaseVersion()` and `compareVersions()` in `@cafe/protocol/version` are already on this branch. They ignore build metadata when ordering versions or deciding that a network is mixed.

### 3.3 The cross-version contract (an exception to Round 169, needs owner sign-off)

An **older updater** drives a **newer release**: the child's installed `cafe update follow` stages and starts the hub's build, and may fall back by stopping it. These interfaces must therefore keep working between consecutive protocols. Everything else may change with the protocol.

`tests/release-contract.test.ts` pins them, and a comment in `packages/protocol/src/version.ts` lists them:

1. The hub's `initialize` reads `protocolVersion` from the raw parameters **before** schema parsing. A changed `InitializeParams` must still produce `protocol_mismatch`, not a validation error. Today `InitializeParams.parse(raw)` runs first; fix it. The refusal stays an RpcError with code `protocol_mismatch` on `/ws`, sent after the token check.
2. `GET /api/release` (hub, TLS) returns `{ version, protocolVersion, bytes, sha256 }`. `GET /api/release.tgz` returns those bytes as an npm-style tarball (`package/…`). A pre-10 hub answers 404, which means "upgrade the hub".
3. What the updater calls on the staged release:
   - the CLI's `--version`, `protocol-version` and `schema-version`, each printing one line;
   - the daemon's `GET /api/health`, which carries `version`, `pid` and `homeId`;
   - `GET /api/snapshot`, which answers 200;
   - `POST /api/drain` and its reply;
   - `POST /api/shutdown`, which honours the `x-cafe-expected-*` headers;
   - the job argv `<node> <current>/bin/cafe.js daemon run`.
4. The launcher (§3.5): `<CAFE_HOME>/current` → `releases/<v>`, `releases/<v>/package.json` `cafe.protocol`, `<CAFE_HOME>/update.json` `lastGood`, and `bin/cafe.js`.
5. The Home links (§3.6): `<CAFE_HOME>/extension/cafe.js`, `extension/package.json` and `<CAFE_HOME>/skill`.
6. TLS material: the CA pin, the Host ID encoding that `hostIdFromCertificate` reads, and client-certificate enrolment.

### 3.4 The hub serves the release it runs

**Gate.** `server.ts` serves `/api/release` and `/api/release.tgz` only on the TLS listener. The caller needs a certificate the listener verified (`tls.authorized`) for which `daemon.enrolledBinding(cert)` returns a binding. That method is the same predicate `initialize` uses; it is already on this branch.
- A revoked binding gets 403 `host_revoked`.
- No certificate, or a certificate that is not enrolled, gets 403 `host_auth_required`.
- There is no token path.

**Artifact** (`packages/daemon/src/release-artifact.ts`): made on the first request with a single-flight promise, then cached as `<CAFE_HOME>/release-cache/<version>.tgz` (mode 0600) with its sha256. Older cache files are deleted.

- **Running from a release tree** (`dist/cli.js` next to `bin/`): pack only the `package.json` `files` entries plus `package.json`. That leaves out `node_modules` and anything npm added (I4).
- **Running from a checkout:** at daemon start, a hub records a **source fingerprint**: the git `HEAD`, the `git diff HEAD --binary` digest and the contents digest of untracked files. Computing it costs one `git` call per hub start, and only on a TLS hub running from a checkout. On request, the hub:
  1. checks the fingerprint again; if it changed, it answers 503 `release_unavailable`: "this hub's files changed since its daemon started; restart it to serve them";
  2. runs `node scripts/build-release.mjs --build-id --out <scratch>`, including the web build, so the web matches the sources (I3);
  3. runs the staged `bin/cafe.js protocol-version` and compares it with the running `PROTOCOL_VERSION`; a mismatch is 503.

  A dirty checkout that has not changed since start is served: that is what runs.
- **Tar** is written in-process (`zlib` gzip plus a small ustar writer): sorted entries, mode from the file, mtime 0, uid/gid 0, no extended attributes or AppleDouble files, `package/` prefix, and the ustar prefix field for long paths. The archive is byte-stable for a given tree and the same on macOS and Linux (I5). The child keeps extracting with `tar -xzf` (`stageUpdate`), and the tree identity check refuses links out of the tree.

### 3.5 The launcher

`packages/cli/src/launch.ts` imports only `node:fs`, `node:path`, `node:os` and `PROTOCOL_VERSION`. `cafeHomeOf(env)` moves to `@cafe/protocol` and is shared with `cafeHome()`.

```ts
/** The bin to run instead of this install's own: this Home's healthy current release when it speaks a newer protocol. */
export function launchTarget(ownBin: string, env = process.env): string | undefined
```

It returns `<home>/current/bin/cafe.js` when all of these hold; any read error returns `undefined`:
- `current` resolves to `releases/<v>`;
- `update.json` `lastGood === v`;
- `releases/<v>/package.json` `cafe.protocol > PROTOCOL_VERSION`;
- the file exists, and its realpath is not `ownBin`'s.

`packages/cli/bin/cafe.js` and the release's `bin/cafe.js`, which imports a bundled `dist/launch.js`, call it first and `await import(target)` instead of their own entry. The target runs the same check, finds itself, and proceeds, so there is at most one hop. The cost is two small file reads and one realpath per command (under 1 ms). There is no second process.

Why `lastGood` (review C2): a first follow whose candidate fails its health check leaves `current` pointing at the candidate. The launcher ignores it, so `cafe update follow`, `daemon status`, `doctor` and the rest still run on the person's own install.

The launcher covers:
- the Codex hook, because `bin/codex-hook.mjs` starts the `bin/cafe.js` beside it;
- the Claude plugin argv, which the daemon keeps working (Round 161);
- the job, whose bin, if it is not `current`, goes through the launcher of the install it names.

### 3.6 Home links (TUI extensions and the skill)

`refreshHomeLinks(home)` in `packages/cli/src/home-links.ts` runs where `refreshClaudePlugin` runs (`cafe daemon run`, lease held) and in `cafe extension install` / `cafe skill install`. It atomically keeps three things, each written by tmp + rename:
- `<home>/extension/cafe.js` → a symlink to this process's `defaultExtensionPath()`;
- `<home>/extension/package.json` = `{"name":"@cafe/pi-extension","version":…,"type":"module","pi":{"extensions":["./cafe.js"]}}`;
- `<home>/skill` → a symlink to this process's `skills/cafe`.

`cafe extension install` writes `<home>/extension/cafe.js` into pi's settings, replacing an older cafe entry through the #313 migration. For omp it runs `omp install <home>/extension`, which also fixes omp installs from npm. `cafe skill install` links the two skill directories to `<home>/skill`.

`cafe extension status` and `cafe doctor` compare the realpath that pi/omp load with the daemon's extension. The same file is `ok`. A different file is `warn` with `next: cafe extension install`. That one rule covers legacy entries and stale follows.

pi/omp settings are per OS user, so a second `CAFE_HOME` under the same user shares them. The link belongs to the Home whose CLI ran the install, and that is documented. Headless workers already get the daemon's own extension through `-e`.

### 3.7 `cafe update follow` (on a child)

1. **Precondition.** This Home uses a hub over TLS with a pinned `security.tls.rootHostId`. Otherwise it refuses, without falling back to the plaintext `root` address (I7):
   - plaintext: "install cafe <hub version> on this machine";
   - no pin: "join the hub with cafe connect".
2. **Read** `/api/release` at the hub's TLS address (`tlsAddressOf(config.root)`) with this Home's client certificate. The server certificate is verified the way `linkOptions` does it: CA pin, and a Host ID equal to `rootHostId`. Answers:
   - 404: "the hub runs a release from before protocol 10; upgrade the hub";
   - 403 `host_revoked`: "this machine was removed from the network";
   - 503: the hub's message.
3. **Compare** the hub's release with this Home's running daemon (or this CLI when the daemon is stopped):
   - a lower protocol: "the hub runs an older release; upgrade the hub", exit 1;
   - the same version: "already runs the hub's release", exit 0;
   - otherwise, follow. That includes a newer build on the same protocol, because a child runs its hub's release.
4. **Download** `/api/release.tgz` into the maintenance scratch directory, capped at 64 MiB, and check `bytes` and `sha256`.
5. **Apply:** `applyUpdate({ home, file, sha256, protocol: release.protocolVersion })`. The stage check becomes `stagedProtocol !== (opts.protocol ?? PROTOCOL_VERSION)`, one predicate with the expected value passed in. Drain, stop, backup, switch, job retarget, start, health and the forward-only fallback stay as they are.
6. **Record** the attempt as `{ action: "follow", ok, from, to, error? }` in the update log. `cafe update status` shows it.

### 3.8 Starts wait for maintenance (review C4)

`startLocalDaemon` and `cafe daemon run` refuse to start while this Home's maintenance lock (`maintenance-lock.db`) is held by a live process: "cafe is being updated on this Home; try again in a moment" (`daemon_updating`). Without this, a TUI session's `cafe daemon start --auto` restarts the old daemon in the middle of an apply. It also closes the same existing race for `cafe update apply`.

### 3.9 Already on this branch

- **P2-1:** a health read waits for the process's protocol check. Only the probe path skips it.
- **P1-1:** `update check` orders versions with `compareVersions` and never offers an older release. A machine that uses a hub is told to upgrade the hub.
- **P2-2:** the hub remembers a machine it refused for its protocol, keyed by the **enrolled binding's** host on TLS (I2) or by the token-checked hello on plaintext. Its machines check names the release and the step. A successful link clears it.

### 3.10 One wording for protocol advice (review S3)

`protocolAdvice` moves to `@cafe/protocol`. The daemon's `refusalNext("protocol_mismatch")` and `mismatchMessage` use it, so the child's status and doctor, the CLI refusal and the hub's machines check share one sentence per case:
- this machine's daemon is older: `cafe daemon restart`;
- this cafe command is older: run the build the daemon runs;
- the hub is newer, on TLS: `cafe update follow`;
- the hub is newer, on plaintext: install the hub's version here;
- the hub is older: upgrade the hub.

No npm version is named unless it comes from npm.

### 3.11 Docs (P2-6)

The section "Upgrading across protocol versions" becomes one recipe:
1. Back up each Home with `cafe daemon backup`. `--to` becomes optional and defaults to `<CAFE_HOME>/backups/<version>-<yyyymmdd-hhmmss>.db`, which is never overwritten.
2. On the hub, install the release (`npm install -g @blrbiran/cafe@X`, or `git pull && npm ci` in a checkout), then run any `cafe` command at its terminal to restart its daemon.
3. On each child of a TLS network, run `cafe update follow`. On plaintext, install the same release there.
4. Restart TUI pi/omp/Claude sessions and reload Web tabs.

Children still on protocol 9 or older install by hand once; that is the bootstrap. `cafe connect`'s output and the guide say what following means: a child runs what its hub runs.

### 3.12 Protocol

Bump to **10**. The new endpoints, the `cafe.protocol` field and the raw-first protocol read are observable.

## 4. What this removes

- **Per-child manual upgrades.** On TLS networks a child needs one command, with no Git, npm or job steps.
- **The CLI/daemon/extension split after a follow,** because the launcher and the Home links cover every entry point.
- **The hard-wired protocol in the stage check.**
- **The `extensionPackageDir` walk for omp,** together with the broken npm omp install.
- **The guide's contradictory procedures.**

## 5. Risks

- **Trust.** A child runs code its hub built. The mitigations:
  - TLS only;
  - an enrolled binding checked on both sides (the child checks the CA pin and that the Host ID is `rootHostId`; the hub checks the client certificate);
  - a checksum over the authenticated channel;
  - consent text at `cafe connect`.
  
  In A1 a person also runs `cafe update follow` on the child.
- **A hub that changed files since its start.** The source fingerprint check (§3.4) refuses it with 503.
- **A first follow whose candidate fails.** Nothing restores automatically (Round 170). The launcher keeps the person's install for commands, and the report names the pre-update backup.
- **The launcher is on every command's path.** It is tiny and never throws, and it is tested with `current` absent, unreadable, not `lastGood`, older, equal, newer and pointing at itself.
- **Running TUI sessions keep old code** until a person restarts them. That is unavoidable, and the existing refusal and restart advice cover it.

## 6. Tests and verification

- **Unit tests:** `launchTarget`; `refreshHomeLinks`; the ustar writer (byte-stable output, long paths, no extended attributes); `enrolledBinding` gate answers for `/api/release` (none, not enrolled, revoked, enrolled); the source-fingerprint refusal; the stage check with an expected protocol; `daemon_updating`; advice wording.
- **`tests/release-contract.test.ts`:** §3.3, including a changed `InitializeParams` that still produces `protocol_mismatch`.
- **End to end** (`scripts/check-hub-follow.ts`, run by `gate:release`):
  1. Build R10 from this branch, and R11 from a scratch copy with `PROTOCOL_VERSION` patched to 11. Both are stamped.
  2. Set up a hub Home on R11 and a child Home on an R10 install: TLS, invite, connect, no service job.
  3. On the child, `cafe update follow` is refused and then follows.
  4. Then:
     - the child reconnects;
     - its `cafe --version` (R10's launcher) prints R11's version;
     - its extension link points into R11;
     - one question reaches a fake `serve --exec` agent and is answered.
  5. A forced failing candidate leaves the CLI on R10 (launcher) and records the failure.
- **Real runtime:** the pi/omp no-model probe through `<home>/extension`.
- **Native jobs:** the job retarget path is unchanged and covered by CI `native-service`. Never run that on the owner's Mac.

## 7. A2 (next round): the daemon triggers the follow

Left out of A1 because each of these needs the native-service CI job or a longer design:
- **C1:** under systemd, a child spawned by the daemon lives in the unit's cgroup and is killed when the updater stops the daemon. The trigger must run as its own unit (`systemd-run --user --collect`), proven on CI Ubuntu.
- **C5:** a transient fetch error must back off and retry, and only staging, apply or health failures are recorded.
- **I1:** the spawned updater scrubs `CAFE_DAEMON` and `CAFE_TOKEN` and passes `CAFE_HOME`.
- **S2:** trigger on a release change at connect (the hub's version in the handshake), not only on `protocol_mismatch`.
- **S1:** consider making the launcher the job's only selector, so a follow never retargets the job.

## 8. Review log

**rev.1 → rev.2 (independent review, 2026-12-21).**
- **CRITICAL**
  - **C1** (systemd kills the updater) and **C5** (one transient error stops auto-follow): the auto trigger moves to A2 (§7).
  - **C2** (the launcher bricks the CLI after a failed candidate): the launcher requires `lastGood` (§3.5).
  - **C3** (the frozen contract was incomplete): §3.3 now lists what the older updater calls on the newer release, including the raw-first protocol read.
  - **C4** (concurrent starts race an apply): §3.8.
- **IMPORTANT**
  - **I1:** A2.
  - **I2:** keyed by the enrolled binding (done).
  - **I3:** source fingerprint and web build.
  - **I4:** pack only `files`.
  - **I5:** an in-process ustar writer.
  - **I6:** `tls.authorized` plus `enrolledBinding`.
  - **I7:** fail closed without `rootHostId`.
  - **I8:** the §4 claim is corrected, and §3.3 is named as an exception that needs the owner's sign-off.
- **Simpler design**
  - **S1, S2:** A2.
  - **S3:** §3.10.
- **MINOR**
  - Accepted: the 404 wording, `host_revoked`, the Windows note, and the per-user note for the pi settings.
  - Not yet accepted: exposing the hub artifact id in health, which waits for A2.
  - Closed: honouring the person's stop during a follow. A person runs the follow in A1.

**rev.2 → rev.3 (re-review, same reviewer).** Accepted; these points override the sections above where they differ:
- **N1 CRITICAL:** `daemon_updating` lives only in the CLI's `startLocalDaemon`/`ensureDaemon`. That covers implicit starts, `daemon start --auto`, the #472 restart and a person's `daemon start`/`restart`. These *wait* up to 90 s for maintenance to end and continue if the daemon is healthy; otherwise they refuse. `cafe daemon run` and job starts are never refused, because the updater starts its candidate through them inside its lock. A test covers an apply while a concurrent `daemon start --auto` waits.
- **N2:** the checkout artifact builds its web into the scratch output (vite `--outDir`) and never writes `packages/web/dist` in the hub's checkout.
- **N3:** the source fingerprint also covers `package-lock.json` and `node_modules/.package-lock.json`. It is taken at daemon start; modules imported lazily later are what that start would load.
- **N4:** after a second follow whose fallback is refused, the launcher drops back to the person's install, not to the earlier healthy follow. This is accepted and documented: commands keep working, and the forward fix is the next follow.
- **N5:** the ustar writer refuses names it cannot encode, sizes over 8 GiB and links. Release files are written with mode 0644 or 0755 (executable bit kept).
- **I6:** the route passes the TLS socket to one method that checks `authorized`, then `enrolledBinding`.
- **§3.3 additions:**
  - the sidecar locks (`daemon-lease.db`, `maintenance-lock.db`, `daemon.lock`) and their meaning;
  - `update.json` as a schema (`current`, `lastGood`, `previousGood`, `pending`, `log[]` with `action` in `apply | rollback | follow`);
  - the `homeId(home)` derivation;
  - the `config.yml` `port` and `security.tls` fields the updater reads;
  - `/api/drain` authorization;
  - the JSON-RPC frame and error envelope and the method name `initialize`.
- **SIGHUP:** the guide says to run `cafe update follow` in tmux or under `nohup` over ssh. The same already holds for `update apply`.
- **MINOR:** `follow` compares the served artifact's version with the child's running version, never the hub's health version.
