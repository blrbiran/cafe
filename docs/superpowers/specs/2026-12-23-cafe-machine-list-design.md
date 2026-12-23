# One list of machines on the hub (#533, Round 184)

**Problem.** After a hub restart a joined machine that is offline does not exist for most of the hub: `cafe daemon status` and the Network page leave it out, `cafe doctor` says "every known machine is online", and `cafe daemon rename` answers `not_found`. The hub keeps machines in five places: live records (`daemonRecords`, memory), member identities (`host_identities`), and `knownDaemons` / `pinnedDaemons` / `hostNames` (`config.yml`). Each reader merges some of them in its own way (`hostNameHolder`, `resolveHostId`, `setHostAddress.view()`, doctor's `legacyHosts`); the others read live records only.

**Rule.** On the hub `daemonRecords` is the list of every machine the hub remembers, and the hub saves it. Online is a property of a record, never the reason it exists.

- The list is saved in the key-value store (`machines`: names, address, version, last seen) whenever it changes, and when the hub stops. Rebuilding it from other places at every start would lose what only a connected machine tells: the name it gave itself, its aliases and its release. A record that exists only because of a refused plaintext link is not saved.
- At start (`machine-list.ts`) every remembered machine gets an offline record: the saved list, plus what a Home that never saved one knows: enrolled members (encrypted networks only, because plaintext `forgetHost` does not revoke) and the keys of `knownDaemons`, `pinnedDaemons` and `hostNames`. A removed machine and the hub itself are left out. A display name set on the hub (`hostNames`) wins over the machine's own; a `ws://` address left from before the network was encrypted is not shown.
- After that the existing writers keep it true: enrolling adds, connecting replaces, disconnecting sets `online: false` and `lastSeenAt`, `forgetHost` deletes.
- Adding an alias on the hub does not copy the machine's own display name into `hostNames`; that would freeze it.

**What goes away.** `setHostAddress.view()`'s made-up record, the config lookups in `resolveHostId` and `hostNameHolder`, and doctor's own union for `legacyHosts`. One lookup, `machine(name)`, serves rename, address and forget: an ID wins over a display name or alias.

**Consequences.**

- A machine nobody uses any more stays listed as offline, and `doctor` warns about it, until `cafe host forget`. The owner accepted this (2026-12-23).
- Children receive the offline records too (`daemons/changed`), with an address only when the hub has verified it; that path already carries offline machines.
- `<name>@<display name of an offline machine>` resolves after a hub restart.
- Testing or reconnecting a listed machine whose address is unknown says so (`no_address`), not that the machine does not exist.
- No protocol, schema or `config.yml` change. A child's view is unchanged.

**Not done.** Moving addresses from `config.yml` to the database: cleaner, but it needs a migration and changes nothing a person sees.

**Tests.** `tests/machine-list.test.ts`. Hub restart with an enrolled child offline: listed offline under its own name, doctor warns, rename works and survives the child's return; forget then restart: not listed; revoked: not listed; plaintext network with only `knownDaemons`: listed; unknown name: `not_found` with a next step.
