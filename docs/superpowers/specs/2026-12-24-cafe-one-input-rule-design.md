# One rule for what a person writes: `.cafe`, team sync and API bodies

Status: reviewed 2026-12-24 by an independent agent; the changes it led to are in the text and listed in §7.

Round 186. Covers ledger #539, #540, #541 and one defect found while analysing them (a broken `.cafe` stops the running team). Ships in 0.3.0.

## 1. What is wrong

Measured on `main` at `67882726` in scratch Homes.

1. **`cafe team sync` with an invalid `.cafe` stops every headless member.** The error only names the file problem. The stop dates from 11-30, when the file was the authority. Since v4-31 the last applied roster is the running team, and a changed file has no effect until it is applied; this path was missed.
2. **A misspelt `.cafe` field is dropped.** `acess: read-only` leaves the member with write access, `observr: true` leaves an ordinary member, `agentt: claude` starts pi.
3. **`.cafe` errors have three shapes.** Schema errors are `bad_request` with `issues`; cross-field and YAML errors are `failed`; through `/api/baristas` they are `error`.
4. **API bodies are checked by hand in each handler**, 35 times. Wrong types and unknown fields get through: `tooo: "dev"` or `to: ""` on `/api/orders` lets the router choose a recipient; `/api/config` answers `ok: true` to a misspelt setting.

Causes: the file a person writes and the roster the program computes share one schema, so that schema must be lenient; and nothing makes a handler validate a body.

## 2. Design

### 2.1 A `.cafe` file is valid or it is not

`packages/protocol/src/cafeFile.ts` gets the *authored* schema, used only to read the file:

- strict at every level (document, team, member); an unknown field is an issue that names the closest known field;
- without `gitTree` (computed from the disk) and without `collect` (retired in #170; its hint stays);
- the cross-field rules of today's `validateTeam` become one `check(raw)` function that returns issues with a path. It looks at the raw value and skips what it cannot read, so a wrong type elsewhere does not hide its findings (a zod refinement would be skipped then).

A pure `resolve` step then builds today's `CafeDocument`: default team name and channel, member channels, normalised `duty`, `gitTree`. `CafeDocument` / `TeamLaunchSpec` / `TeamMember` stay as they are for stored and replicated rosters, except that `collect` goes: no writer has set it since #170, and a non-strict read drops it.

Every failure to read the file (missing, not a file, YAML, schema, no team block where one is needed) is one `CafeFileError`: `code` (`bad_request`, or `no_roster` when the file has no team block), `file`, `problem: "missing" | "invalid" | "no_team" | "not_barista"`, `issues`, and a message with a `next:` line. `rosterDrift` uses `problem` instead of matching message text. The CLI maps it in one place, the daemon's HTTP error mapping in one place; handlers stop re-wrapping it.

There is no "warn here, refuse there". Every reader uses the same answer. What already happens for an invalid file stays: `team status` and `team context` describe the running team and say the file cannot be used; `doctor` fails the identity check; a session does not register from it, and says why (the Claude plugin hid the reason). `access` on a TUI member keeps its notice (it is valid, and the terminal decides).

Two reads must not lose anything over a bad file. A restored agent keeps its place in the saved list even when its `.cafe` cannot be read: the worker reports the problem itself. And an unusable copy below a valid roster is still skipped with a warning (#239).

### 2.2 A file that cannot be used changes nothing

An invalid file is refused before any effect: no quarantine, no stop, no hold. The message says that a running team keeps its last applied roster. `stopUnsafeTeamWorkers` and the `discoverInvalidOwner` / `savedRosterAncestor` path have no other caller and are deleted. A valid file that narrows access or removes a member still stops those workers through `syncTeam`, unchanged. Homes that already hold members from an old invalid-file stop stay held until the next good sync, as today.

Trade-off, accepted by the owner (Q130): someone who narrows access and makes a mistake in the same edit keeps the old access until the file is right. The command fails, says so, and prints the exact `cafe team stop --dir …`. `team stop` therefore finds the team from the applied rosters and never needs the file; today it fails in the team's own directory when the file is broken.

Only a file refused at the first read is covered. A valid file whose target fails later (a missing directory, a file changed mid-sync) can still leave revoked members stopped and held: revocation is durable first, on purpose.

### 2.3 Three operations, three routes

| Route | Body | Does |
|---|---|---|
| `POST /api/baristas` | `dir`, `agent`, `access`, `model`, `tui`, `thread` | start one agent |
| `POST /api/team-start` | `rosterDir`, `members` | start named members of an applied roster |
| `POST /api/team-sync` | `rosterDir`, `dryRun` | apply the file, or say what would change (loopback only) |

`barista start --member` uses `team-start` and refuses `--agent`, `--write`, `--model`, `--tui` and `--thread`, which were ignored: the roster decides them. `team-sync` becomes the only sync; it takes no member names, because the file is the roster. `team-start` answers with the workers of the members it was asked for.

### 2.4 A handler can only get a checked body

`readBody(req, schema)` in `api/http.ts` is the only exported way to read a JSON body; the raw readers become private. Its type accepts only strict object schemas (`invalidInput` writes the unknown-field message); all of them are listed in `api/bodies.ts`, so a lenient schema does not compile. It returns the typed value or throws `invalidInput`.

The schema is given where the body is read, not declared on the route: several routes must check transport or credentials before they read a body, and moving the read into the dispatcher would change which refusal a caller sees.

`CreateOrderParams` becomes strict itself, so HTTP and agent RPC share it. `to`, `threadId`, `parentOrderId`, `parentThreadId` and `via.address` refuse blank text there (`as` keeps its own customer-name rule). Stored `via` rows keep the lenient `OrderVia`. The `#` in front of a channel is removed by the `channel` field itself, so RPC accepts it too. The `cafe_ask` tool drops blank ids, because models fill unused parameters with `""`; a blank `to` is refused with the advice to omit it.

Enrolment (`/api/tls/leaf`) is read before protocols are compared and has two shapes: one strict object with optional fields, and the handler keeps its branches and its "older cafe" advice. `/api/drain` keeps accepting a fractional `timeoutMs` (an older updater may send one).

### 2.5 Small shared pieces

The daemon has two edit-distance functions and two "did you mean" helpers. One module in `packages/protocol` serves unknown fields, recipients and config keys.

## 3. Compatibility

- **Protocol 10 → 11.** The CLI's and agents' requests change, and the rule is that an observable change bumps it. All machines upgrade together; a child follows its hub.
- **Schema stays 15.** No stored form changes.
- **Existing `.cafe` files.** 27 files on the owner's machine have no unknown field. A file with one is refused with the field name.

## 4. Not done

No generated client types; no strict `config.yml` (a misspelt setting must not stop the daemon; it is already named by `doctor`); no sweep of other plain errors in the CLI.

## 5. Cost

Parsing a roster is 0.09 ms; strict validation adds about 0.2 µs per order. Neither decides anything.

## 6. Checks

1. Running team, invalid file, `team sync`: exit 1, message names the field and says the running team is unchanged; the same worker pids are still running; nothing held.
2. A valid file that narrows access still restarts that member.
2b. `cafe team stop` works in the team's directory while the file is invalid.
3. Each misspelling in §1.2 is refused by `team start`, `sync`, `context` (no running team), `barista start` and `serve`, with the suggestion; `doctor` shows it.
4. Several mistakes in one file are reported together.
5. Every write route that takes a JSON body refuses an unknown field and a wrong type with 400 `bad_request` and has no effect: a table test over the route list, so a new route without a case fails. Routes without a body are listed there as such.
6. A broken file of a running nested team: `team sync` is refused and does not touch the roster above it.
7. An agent whose `.cafe` became invalid is still listed after two daemon restarts.

## 7. What the review changed

`team stop` without the file; restored agents kept; `check(raw)` instead of refinements; the limits of §2.2 stated; enrolment as one optional object; the reason shown by the Claude plugin; blank ids from models; `#` in the channel field; ignored `--member` options refused. My first draft made an unusable copy below a valid roster stop `team sync`; that contradicted #239 and is gone.
