# The machine that invites becomes the hub (Round 165)

## Problem

To connect two machines a person must first know the concept "Root", choose one machine, and either
`cafe daemon start --root` on a fresh Home or `cafe config set mode root` + `cafe daemon restart`
on a running one (docs/guides/network.md, first paragraph). Forgetting it is a dead end, measured on
0.2.0 in an isolated Home:

```
$ cafe daemon start            # mode: daemon
$ cafe host invite --name laptop
cafe: not_root: Host invitations can only be created on the Root
```

No `next:`; the CLI does not handle the code. A second dead end on the same path: with a daemon
already running, `cafe daemon start --root` saves `mode: root` and prints "cafe daemon running …"
without restarting it, so the machine silently stays a plain daemon until some later restart.

## Design question

If this existed from the start, would a person ever name the role? The topology is decided by the
act of growing the network: the machine where someone creates an invitation is the hub; the machine
that runs `cafe connect` joins. One machine alone never needs a role (nothing differs for it).

Rejected: "every standalone Home is a Root". mDNS discovery would see many Roots (it auto-connects
only when exactly one is found), and joining would have to demote a Root that may already hold an
enrollment CA. Larger, riskier, and the person gains nothing over the rule below.

## Rule

`cafe host invite` on a machine that is not the Root:

1. **Already part of someone else's network** → refuse, `not_root`, and say which hub to run it on:
   `this machine joined the network through <root>; invitations come from the hub` +
   `next: run cafe host invite on <root>`. Evidence that this machine joined:
   - daemon running: `/api/health.rootExpected` (the daemon's `expectsRoot()`, the same rule the
     Web hub link and `hubOffline` use);
   - daemon not running: `config.root` or `config.security.tls.rootHostId` (what `cafe connect`
     saves; a real join on a TLS network always goes through it). This is the stored half of the
     same evidence, read without a daemon.
2. **Otherwise** this machine becomes the hub: say so on the first line
   (`this machine is now the hub of its network (mode: root in config.yml)`), then create the
   invitation as today.

Becoming the hub is one helper, `becomeRoot()` (CLI, `context.ts`), used by every path that asks
for the role:

- saves `mode: root` with `setConfigValue` (role lives in `config.yml` only — #386 / Round 163,
  unchanged);
- daemon not running → `ensureDaemon({ root: true })` (a managed job reads the role from config);
- daemon running and not Root → restart it through the same code as `cafe daemon restart`
  (extracted to one function, `restartDaemon()`, so managed jobs, lease wait and
  `awaitManagedStart` behave identically);
- already Root → nothing.

Callers: `cafe host invite` (implicit; does the "joined" check first), `cafe daemon start --root`
(explicit; fixes the silent no-restart). `cafe daemon install --root` keeps its Round 163
`InstallHooks.prepare` path: the install itself (re)starts the job, so the restart step is already
part of it; it only shares the wording.

Explicit `--root` keeps working on a joined machine (the person asked; Round 163 semantics), only
the implicit promotion by `invite` refuses there.

## Web

The Network page on a machine that is not the Root and expects no Root (a standalone) shows one hint
where the machine list ends: "To add another machine, run `cafe host invite --name <name>` on this
machine; it becomes the hub." (zh/en). The Web does not promote by itself: becoming the hub
restarts the daemon, which a page served by that daemon should not trigger.

## Docs

network.md / network_zh.md: machine B runs `cafe daemon start` (or nothing) then
`cafe host invite --name laptop`; the first paragraph says the machine that creates the first
invitation becomes the hub, and `--root` is mentioned only for scripted setups. SKILL.md line
`cafe daemon start --root   # optional` → note that `cafe host invite` does it.
operations*.md keep `install --root` (autostart of a chosen hub).

## Output contract

- `--json` invite receipt gains `becameRoot: true` when this call promoted the machine.
- Refusal on a joined machine: exit 1, error `not_root`, message as above (stderr text / one JSON
  object under `--json`).

## Costs and limits

- Promoting a running daemon restarts it once. In-flight Orders go through the existing restart
  recovery; on a machine about to become a hub this is normally none. The restart is said.
- Inviting on the wrong machine makes it the hub; undo with `cafe config set mode daemon` +
  `cafe daemon restart` before anyone joins.
- No daemon, protocol, schema or store change.

## Tests

- invite on a standalone running daemon → restarted as Root, invite printed, `becameRoot`.
- invite with no daemon running → started as Root.
- invite on a joined machine (config.root set / health.rootExpected) → `not_root` + hub named, mode
  unchanged, no restart.
- invite on a Root → unchanged output, no restart.
- `daemon start --root` with a running plain daemon → restarted, health `isRoot`.
- Web: hint shown only for `!isRoot && !rootExpected`.
- Native: `scripts/check-native-service.ts` unchanged paths stay green in CI (restart is the same
  function).

## Independent review (approve with changes) — applied

1. CRITICAL stale self `rootHostId`: a TLS Root stores its own ID as the Root's; demoted to a plain
   daemon it expected a hub that is itself. `setLocalHostIdentity` on a non-Root now drops a stored
   `rootHostId` equal to its own ID (test: `hub-by-invite.test.ts` "undoing the hub").
2. mDNS on TLS wrote `config.root` for a hub that only admits enrolled machines. Discovery on an
   encrypted Home now only logs how to join; plaintext keeps auto-connect (`discovery.test.ts`).
3. One predicate `usesHub(config)` (daemon `config.ts`) for `cafe init`, `cafe doctor` and
   `becomeRoot`; the implicit check reads config in both the running and stopped cases, so there is
   no second rule. Web hint uses the existing `hubLinkOf(s).kind === "local"` copy (`networkLocalOnly`).
4. `HUB_OPTION_ADVICE` (init + doctor) now says `cafe host invite --name <machine>` on the hub.
5. `CAFE_DAEMON` set and not a Root → refuse (never restart another daemon, never write this config).
6. In-progress work: before the restart, count `status=working` conversations and say they continue.
   No confirmation flag (defaults over knobs); the line also says how to undo.
7. `--replace` on a non-Root refuses with the hub as next step.
8. Stopped daemon: config predicate, no start-then-restart.
9. Behaviour change named: `cafe host invite` with no daemon now starts it as the Root.
10–11. `restartDaemon()` reads config after the save; hub named by `config.root` address or
   "the hub it joined".
