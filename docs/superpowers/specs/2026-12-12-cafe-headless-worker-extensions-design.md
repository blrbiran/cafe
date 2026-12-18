# Headless worker extension boundary (#344 / #362)

Status: first slice decided and shipped as the default, 2026-12-18 (Round 149). Originally a draft (2026-12-12) defining evidence rules.

**Round 149 decision and evidence.** A no-model canary probe of the installed runtimes in a throwaway HOME (a canary global extension that writes a marker on load, a canary MCP server that writes a marker on start, `get_state` only, no prompt):

- Pi 1.7.0 inherited (`-e cafe`): ambient extension loaded, MCP server started. `--no-extensions --no-mcp -e cafe`: neither; the Cafe tools and the built-in write tools (`bash`, `edit`, `write`) remain; built-in extension tools such as `codemode`/`tool_search` are gone.
- OMP 19.4.1 `--no-extensions -e cafe`: ambient extension not loaded, MCP server still started. `--no-tools` would stop MCP but OMP refuses it together with `-e`, and the settings expose no MCP off switch. OMP MCP stays a documented residual.
- Independent review: Pi's `--no-extensions` also drops providers registered by extensions (the built-in llama.cpp, any `pi.registerProvider`), so a headless member whose default model comes from one fails on its first prompt; the guides say to use a `models.json` provider. A renamed executable is recognised by the installed package that owns it (Round 150); only an unidentifiable wrapper script keeps the old inherited launch. Running workers pick up the new arguments only when relaunched (daemon restart or `team sync`).

Every headless Pi/OMP worker now uses the same isolation arguments; access only adds the read-only tool list. No knob keeps the inherited behaviour (it was the reported problem); a member that genuinely needs an extension would get an explicit roster declaration later, keeping isolation the default. The matrix below remains the reference for wider cross-version claims.

## What the reports show

A Pi write worker is launched as `pi --mode rpc --no-session -e <cafe extension>`. The write branch in `packages/daemon/src/supervisor.ts` (`runtimeArgs()`) passes only the explicit Cafe extension; the read-only branch uses `readonlyToolArgs()` from `packages/daemon/src/proc/runtime-probe.ts`. The write worker therefore discovers the operator's global, project-local, and built-in extensions. The dogfooding measurements found 374–455 MB of physical footprint, activity from extensions the roster never named, and an 80-skill package notification. The read-only path already uses `--tools … --no-extensions` (plus `--no-mcp` on Pi); the write path inherits everything.

This is not only a memory problem. A roster member with a narrow duty was given subagent spawning, web access, background tasks, a programmable tool runtime, session backfill, and UI widgets. The log issue in #362 is separate: repaint frames can dominate rotation and push out useful diagnostics. Log throttling protects explicitly enabled extensions too; it is not evidence of extension isolation.

The measured 18-extension set is one operator's local setup on one machine. It is evidence of the problem, not a product default, an allowlist, or a support matrix. Conversely, inherited mode is not a security sandbox: Pi/OMP extensions run with the user's permissions.

## Product contract and first slice

The first slice is deliberately narrow:

1. **Cafe-only launch on an exact tested runtime.** A headless worker starts with the Cafe extension and the runtime's required tool/skill surface, and with the operator's ambient extensions excluded. This is the only capability change the first slice may make. It is not a claim of full runtime determinism.
2. **No new policy knobs.** No general extension declaration, no per-roster extension override, no MCP policy switch, and no skill allowlist is introduced before the capability inventory warrants it. A failed capability is reported; it is not solved by adding another knob.
3. **Inherited stays the default.** Existing workers keep their current behavior until the Cafe-only slice and both runtime matrices have evidence. A default change is separate and reversible.
4. **Only local authority.** Replicated rosters, remote Hosts, read-only starts, TUI starts, and native launches do not gain a new way to choose executable code.
5. **Applied plan is pinned.** A retry or restore uses the plan that was applied, even if settings or declaration files changed. An explicit sync replaces it.
6. **Deterministic is not sandbox.** The slice reduces accidental capability and variance; it does not confine a malicious local operator or a runtime that loads ambient executable features.

Non-goals:

- do not change the read-only probe's tool allowlist;
- do not add extension paths or preference fields to replicated `TeamMember`, `/api/baristas`, or other wire messages;
- do not change the existing `cafe extension install` settings migration;
- do not claim network, filesystem, or process isolation;
- do not use unverified runtime flags, and do not treat behavior observed in one version or SDK as a contract for another.

## Evidence classes

The design distinguishes three evidence classes. A row may advance only on the class the claim requires.

| Class | Meaning | May support |
|---|---|---|
| `observed` | Source or documentation present in this workspace for a specific version. | A hypothesis and a test case, not a product promise. |
| `tested-runtime` | A no-model canary run against the exact runtime version and production launch shape that Cafe will use. | The first slice and a default-change decision for that exact runtime. |
| `cross-version` | Behavior reproduced on every runtime major Cafe supports. | A cross-version contract. It is not inferred from one SDK or one CLI version. |

The workspace currently contains Pi 1.5.2 documentation and OMP 18.17.0 source. Cafe's read-only table names Pi 1.7 and OMP 19.4 as tested majors (`READONLY_RUNTIMES` in `runtime-probe.ts`). That mismatch is the reason `observed` cannot stand in for `tested-runtime`.

## Observed runtime surface

The table records what was observed and what it may be used for. It is not a flag commitment.

| Runtime | Surface | Observed behavior | Evidence class | First-slice use |
|---|---|---|---|---|
| Pi | `-e`, `--extension <path>` | Loads an extension file/directory or a built-in name such as `builtin:mcp`; repeatable. | 1.5.2 docs | Always use for Cafe; verify exact runtime. |
| Pi | `-ne`, `--no-extensions` | Disables discovered, configured, and built-in extensions; explicit `-e` paths still load. | 1.5.2 docs | Candidate Cafe-only switch; verify exact runtime. |
| Pi | `--no-mcp` | Disables built-in MCP support for the run; does not affect an extension that replaces built-in MCP. | 1.5.2 docs | Candidate MCP control; verify exact runtime. |
| Pi | `--skill <path>`, `-ns`/`--no-skills` | Explicit skills still load under `--no-skills`; discovered/configured skills are disabled. | 1.5.2 docs | Only if the inventory proves a required skill; verify exact runtime. |
| Pi | Package resolver | Configured packages are installed at startup; `-e npm:<source>` is checked/installed at start and cached, independent of `--no-extensions`. A startup install failure warns and continues. | 1.5.2 docs | A network/install canary must run with the exact launch shape; `--no-extensions` alone is not proof of no install. |
| Pi | Tools | `defaultTools` comes from user/project settings; plain `--tools` names replace the selection, `+name`/`-name` modify it, and `--no-tools` overrides it. Extension flags do not pin the tool surface. | 1.5.2 docs | Record the resolved tool policy in the applied plan; test settings variants. |
| Pi | Built-in extensions | Can be restored explicitly with `-e builtin:<name>`. | 1.5.2 docs | Only if the inventory proves the capability is required. |
| OMP | `-e`, `--extension <path>` | Loads an extension file; repeatable. Explicit roots remain authorized under `--no-extensions`; a package root may contribute `skills/`, `hooks/`, `tools/`, `commands/`, `rules/`, `prompts/`, and `.mcp.json` sub-trees. | 18.17.0 source | Always use for Cafe; verify exact runtime. |
| OMP | `--no-extensions` | Explicit-only discovery: ambient configured extensions, installed plugins, and disk config are skipped; explicit `-e` roots still load and may expose package sub-capabilities. | 18.17.0 source | Candidate Cafe-only switch; verify 19.4 CLI. |
| OMP | `--no-skills` | Disables skills discovery and loading by setting the session skills list to empty. | 18.17.0 source | Candidate; explicit/package skill behavior and 19.4 CLI are unverified. |
| OMP | `--no-mcp` | **Not observed.** | none | Do not use. MCP is a residual capability until a verified control exists. |
| OMP | `--skill` | **Not observed.** | none | Do not invent an equivalent or assume Pi semantics. |
| OMP | SDK plugin roots / MCP | 18.17 SDK paths preload plugin roots and MCP independently of the CLI; this is not proof that the 19.4 CLI behaves the same way. | 18.17.0 SDK source | Test the exact CLI; do not cite SDK behavior as CLI evidence. |
| OMP | `--trusted-extension` | 18.17 source shows an exact module-path allowlist that disables extension discovery; it requires an absolute file and is not a directory/package mechanism. | 18.17.0 source | Considered, not relied on. Exact-runtime tests decide whether it is useful at all. |

Consequences:

- "No extension log frames" is not proof that code did not load. Use a canary side effect or a verified introspection surface.
- Pi `--no-extensions` still loads explicit `-e`; OMP behaves similarly for explicit roots. An explicit extension or package root can add far more than its entry file.
- OMP `--no-extensions` does not imply Pi's `--no-mcp`. A configured MCP server may still connect. Do not claim OMP MCP isolation.
- Pi package resolution and tool selection are settings-sensitive. Disabling extensions does not disable package installation, built-in tools selected by settings, or an ambient executable feature.
- OMP 18.17 SDK behavior is not OMP 19.4 CLI evidence. The spike must run the exact runtime version.

## What deterministic cannot mean

Cafe can control the arguments it passes and the explicit paths it names. It cannot, from that alone, claim the whole runtime is deterministic. The following remain ambient unless the exact runtime test proves otherwise:

- the executable and its resolver: PATH selection, launcher/wrapper logic, package cache, self-update, and package installation;
- settings that affect tools (`defaultTools`, project overlays), built-in extension selection, context files, rules, prompt templates, and themes;
- MCP servers configured outside the launch flags;
- skills discovered from ambient user/project locations when discovery is not disabled;
- an explicitly declared package root's sibling capabilities;
- network access performed by the runtime or by an extension that is loaded intentionally.

The product claim for the first slice is therefore: "the operator's ambient extensions are excluded on the tested runtime; the Cafe extension and the required surface are preserved." It is not "the worker is deterministic" in the abstract.

## Pi package resolution and installation

Pi can install or reconcile packages at startup from `settings.packages`, and a `-e npm:<source>` argument is checked/installed at start with a cache under the Pi agent directory. This can happen before extension discovery is disabled, because it is package resolution, not extension discovery. `--no-extensions` is not an install/network switch.

The spike must therefore use a no-network/no-install canary that matches the production launch:

- same executable, argv, cwd, environment, agent directory, and package cache location as the worker;
- an isolated agent directory and project, never the operator's real settings;
- network blocked (for example `PI_OFFLINE=1` plus a namespace/network guard) and a sentinel package manager/npm shim that records any attempted install;
- a canary package source that would be observable if resolved or installed;
- a canary `-e` local file that proves the explicit Cafe path loads without an install;
- a row fails if the runtime attempts a network fetch, install, update, or cache reconciliation that the production launch would perform.

If the exact runtime cannot start the Cafe-only plan without an install/network step, that is a finding. Do not hide it by pre-warming a cache in the canary or by changing the tested launch shape.

## OMP preload and exact-runtime testing

OMP 18.17 source shows SDK preloading of plugin roots, extension discovery providers, and MCP management. It also shows `--trusted-extension` as an exact module allowlist. Neither observation is proof for the 19.4 CLI that Cafe actually supports:

- SDK preloading may differ from CLI startup order;
- plugin roots and MCP may be wired independently of extension discovery;
- `--no-extensions` may not govern package sub-capabilities or MCP;
- `--trusted-extension` may have different semantics or may not exist.

The spike runs OMP 19.4 with the Cafe-only argv and records the exact CLI behavior. Until then, OMP rows are `observed` only. `--trusted-extension` is a hypothesis to test, not a selected candidate and not a reason to skip the exact-runtime matrix.

## Applied plan, retry, restore, and drain

The first slice stores one applied launch plan per worker/member, locally:

```text
runtime: exact executable path, reported version, binary hash
argv: the exact post-binary argument list
cafe: resolved Cafe extension path and content hash
tools: the resolved tool policy, including settings that affected it
skills/mcp: the applied mode and any explicit paths
evidence: the observed runtime/extension evidence class and timestamp
```

Rules:

- **Pin on retry and restore.** A crash retry or daemon restore uses the stored applied plan, even if settings, package manifests, or declaration files were edited in the meantime. It does not re-resolve current files and call the result authorized. Local status shows that an edit is pending; only an explicit `team sync` validates and replaces the plan.
- **Hold across drain.** When a worker is stopped for a changed plan, the old plan and its authorization stay held until the process group is confirmed exited. The new plan is validated and rechecked immediately before start/commit, not only before the stop.
- **Scratch preflight proves only what it observed.** A preflight in a temporary Home/project proves the scratch runtime, argv, and canary result. It does not prove the production package cache, settings, mount, network, or launcher wrapper. Production evidence requires the exact production launch shape; scratch evidence is labeled as such.
- **No silent re-resolution.** A missing/edited declared path, a changed package, or a changed settings file does not silently change a running worker. It is a pending sync event with a diagnostic.

This pinning is separate from the directory-identity design in [the stable directory identity spec](2026-12-12-cafe-stable-directory-identity-design.md); both require holding applied evidence through process exit.

## Test matrix

Every row is run separately on Pi and OMP, against the exact runtime major Cafe supports, in a temporary Home and project, with no real model, no external service, and no mutation of the operator's real settings or live daemon. A Pi result does not generalize to OMP. An 18.17/source observation does not satisfy a 19.4 CLI row.

Observation rules:

- a canary extension writes a unique marker when its module loads; this proves code loading, not a log line;
- tool/command/skill/MCP presence is checked through a verified local introspection surface, never inferred from the absence of frames;
- a row with no trustworthy observation surface is `unverified` and cannot support a default change;
- the network/install canary uses the production launch shape and a sentinel package manager, as described above.

| Case | Pi setup | OMP setup | Cafe-only first slice | Inherited reference |
|---|---|---|---|---|
| Empty agent/project configuration | only Cafe `-e` | only Cafe `-e` | Cafe loaded; no ambient extension | Same |
| Global ambient extension | canary in the global extension root | canary in configured/global root | canary absent | canary present |
| Project-local extension | canary in `.pi/extensions` | canary in project config/root | canary absent (project trusted in both runs) | canary present |
| Configured/settings extension | canary in settings `extensions` | canary in configured `extensions` | canary absent | canary present |
| Installed package/plugin | package-provided canary | installed plugin/package canary | canary absent | canary present |
| Package resolver install/network | configured package + sentinel npm/network guard | installed/plugin source + guard | no install/fetch in the exact launch shape; failure is a finding | record whether inherited installs |
| Explicit `-e` package | `-e npm:<canary>` | `-e` package root | not used in first slice; if used, test exact resolution | record |
| Built-in extension | observable built-in; `-e builtin:<name>` | inspect exact CLI | absent unless inventory requires it | present |
| Cafe-only explicit extension | `-e <cafe>` | `-e <cafe>` | cafe canary present; required tools still load | cafe present |
| Ambient skill | canary `SKILL.md` in a discovered root | canary skill in a discovered root | absent if the exact runtime supports disabling discovery | present |
| Explicit/declared skill | `--skill <canary>` + `--no-skills` | no verified explicit-skill flag; test package/configured skill | Pi: canary present; OMP: unverified | record |
| MCP server | local mock + `--no-mcp` | local mock; no verified switch | Pi: no connection; OMP: residual recorded, not claimed isolated | Pi: connection; OMP: connection |
| OMP package sub-capabilities | n/a | package root with `skills/`, `commands/`, `.mcp.json` | exact CLI test; ambient package absent; declared package bounded | record |
| OMP custom command/hook | n/a | canary from ambient and declared package | ambient absent; declared behavior tested | ambient present |
| Pi prompt template | canary + `--no-prompt-templates` | no verified equivalent | absent if used | present |
| Tools from settings | `defaultTools` variants and project overlay | exact settings variants | the applied tool policy is recorded; not assumed stable | record |
| OMP `--trusted-extension` | n/a | exact CLI with an absolute module | considered only; not relied on | n/a |
| Legacy conflicting args | caller supplies extension args | caller supplies extension args | refused before stopping a healthy worker | refused or current behavior recorded |
| Missing/invalid path | nonexistent or wrong type | nonexistent or wrong type | healthy worker not stopped; clear error | n/a |
| Retry with edited settings | edit settings after apply | edit config after apply | pinned plan reused; pending edit reported | current behavior |
| Restore after edited files | daemon restart | daemon restart | pinned plan reused; no silent re-resolution | current behavior |
| Change during drain | edit/replace during stop | edit/replace during stop | new plan rechecked before commit; no stale start | n/a |
| Runtime version/major | supported major | supported major | exact version recorded; unknown version fails closed | current behavior |
| Scratch vs production | scratch preflight | scratch preflight | label the evidence; scratch does not prove production | n/a |
| Migration/rollback | old state, no new plan | old state, no new plan | no mass restart from plan/version introduction; inherited preserved | inherited |

The matrix records the applied argv, resolved paths, hashes, and the observation surface per row. Memory measurements and UI events are #344's symptom evidence; they are not isolation proof.

## Required capabilities and preservation

The inventory is a decision input, not a claim that the operator's setup is required.

| Capability | Why it may be required | Pi evidence needed | OMP evidence needed | First-slice rule |
|---|---|---|---|---|
| Cafe extension | Registration, Orders, results, team tools | exact-runtime canary | exact-runtime canary | Must preserve |
| Runtime built-in tools | Read/write/search a workspace | resolved tool policy on exact runtime | resolved tool policy on exact runtime | Preserve the tools the roster duty needs; do not use `--no-tools` |
| Built-in extensions | An explicitly required runtime feature | test the exact built-in | test the exact CLI | Only if inventory proves it |
| MCP | External tools/resources | `--no-mcp` exact test; mock server | no verified switch; test residual | Pi may disable; OMP records residual, not isolation |
| Skills | Domain instructions the product relies on | explicit `--skill` + `--no-skills` exact test | `--no-skills` exact test; explicit/package unverified | Preserve only a verified required set; never treat global skills as defaults |
| Prompt templates, rules, context files | Operator workflow or repository rules | separate flags and test | verify before use | Separate capability, not bundled into extensions |
| Operator's global extensions | One machine's local setup | canary absent in Cafe-only | canary absent in Cafe-only | Not loaded; not a product default |
| Package resolver/cache | Runtime startup behavior | no-install/network canary | exact CLI guard | Record and gate; not assumed fixed by `--no-extensions` |

If the inventory shows that Cafe-only excludes a capability the product requires, the first slice stops and reports the gap. It does not add a declaration knob to work around it. The 18 measured extensions are not a baseline, and none is assumed required.

## Migration and rollout

1. **Spike only.** Record exact-runtime behavior, the applied-plan shape, and the capability inventory. Do not change the default or add a knob.
2. **Cafe-only opt-in.** Enable Cafe-only launch for isolated deployments/tests. Run the full Pi and OMP matrix, including package resolver/no-network canaries, settings-dependent tools, MCP residual, retry/restore with edits, and drain recheck. Keep inherited available.
3. **Default decision.** Change the default only after the inventory and both exact-runtime matrices pass, and only for the runtime whose matrix is complete. Preserve required tools and the verified skill set. If OMP cannot exclude a required-ambient capability, leave OMP inherited and document why.
4. **Upgrade/rollback.** Version the applied plan and launch hash. An older record or absent plan keeps the old behavior. A rollback to inherited must not rewrite saved rosters. Never stop a healthy worker merely because the plan format was introduced. Old readers must fail closed on a plan version they do not understand rather than silently re-resolve.

Default changes are reversible. A failed matrix row blocks the default change; it is not a reason to add a hidden switch that keeps the old problem.

## Local reporting

`cafe doctor` and `cafe team status` expose, for the local Host only:

- the runtime and exact version, and the evidence class of the applied plan;
- the applied extension/package names and a digest, not absolute local paths in replicated or Web views;
- the applied tool policy, skill mode, and MCP mode, or `unknown` where the runtime has no verified control;
- whether the plan is pinned, whether a settings/declaration edit is pending the next sync, and whether a change was held across drain;
- a clear statement when the set is inherited, Cafe-only, or unknown.

Runtime-freshness observations (executable, package root, Pi chunk directory) remain separate. They answer "did the installed runtime change under a running worker", not "which extensions did the worker choose".

## Acceptance gates and open questions

Acceptance requires:

- exact-runtime Pi and OMP matrices, each row with a verdict, the observation surface, and the evidence class;
- a capability inventory for required tools, built-ins, skills, and MCP on representative local configurations;
- proof that ambient, project, configured, and package-provided extensions do not load in Cafe-only mode on the exact runtime;
- proof that the Cafe extension, required tools, and required skills still load;
- a no-network/no-install canary using the production launch shape, with a sentinel package manager and no operator settings;
- recorded package-resolver and settings-dependent tool behavior; no full determinism claim;
- pinned plan behavior on retry and restore with edited files, and held/rechecked behavior across drain;
- OMP MCP residual either eliminated by a verified control or explicitly documented as inherited;
- a versioned plan/hash and a tested upgrade/rollback path, including old-reader fail-closed behavior;
- no real model, no external calls, and no live-state mutation in the evidence run;
- a clear statement that Cafe-only is not a sandbox.

Still open, to be resolved with evidence rather than assumption:

- the exact required capability set for Pi and OMP;
- whether Pi's exact tested major behaves like the observed package/tool documentation;
- whether OMP 19.4 CLI matches the 18.17 source observations for `--no-extensions`, `--no-skills`, package sub-capabilities, and MCP;
- whether OMP has any supported per-run MCP control that does not mutate configuration;
- whether `--trusted-extension` is usable on the exact OMP runtime (considered, not relied on);
- whether the first slice can be Cafe-only for both runtimes or only for one;
- whether any later declaration knob is warranted by a concrete required capability.

## Installed runtime spike (Round 121)

Darwin Pi 1.7.0 and OMP 19.4.1, scratch Home and project, loopback-only fake model. `--mode rpc --no-session -e <Cafe> --no-extensions` excluded the settings-configured extension's marker and command (both present in the inherited control). Cafe tools and commands registered; real scratch write calls succeeded. Both kept the profile skill visible and in the model prompt; `--no-skills` removed it, and Pi's explicit `--skill` restored it.

Pi's configured stdio MCP canary did not run in the explicit-only or `--no-mcp` arms. Settings still controlled a built-in tool; offline resolution still invoked the sentinel `npm root -g`, with no observed install. OMP's cold profile still started and invoked its configured stdio MCP canary under `--no-extensions`. OMP has no verified `--no-mcp` flag. OMP needed a valid loopback-only model configuration even to reach its startup event.

This is a configured-extension, tool, skill and MCP observation, not a complete production matrix. Do not flip the default or extrapolate to project/package discovery, resolver side effects, production launcher profiles or pinned-plan recovery. No paid model or user settings were used.

This draft commits no flag beyond the observed table, no wire field, no new default, and no policy knob. The next step is to complete the exact-runtime spike, the package/network guard, the capability inventory, and the applied-plan behavior. Not a production launch change.

### Round 125 — Inherited profile changes across identical launches

The Pi 1.7.0 and OMP 19.4.1 CLI probes used private profiles, no model, the packaged Cafe extension, and the extension's tool inventory hook. Adding a local canary to the profile between otherwise identical launches changed Pi's registered tools from 15 to 16 and OMP's from 28 to 29. The explicit-only control omitted the canary and exposed 13 tools in Pi and 28 in OMP. These are tool registrations in those profiles. They do not measure memory or enumerate every capability. Keep inherited behavior for existing write workers. To reproduce a launch on retry, first prove the runtime can reuse the same resolved profile and resources. An argv hash cannot make that promise.

### Round 129 — Paired measurement and capability checks

Apple M1 Pro, macOS 26.6.2 arm64, Node 24.22.3. Pi 1.7.0 and OMP 19.4.1 each used eight pairs of fresh scratch profiles and randomized inherited / explicit-only RPC launches. All 32 measurement launches succeeded. Startup means successful `get_state` and the Cafe startup capability probe; RSS and `phys_footprint` are runtime-only at readiness plus two seconds, before any prompt. Figures are group medians, not warm-session or production supervisor measurements.

| Runtime | Startup ms, inherited → explicit | RSS MiB | Physical MiB |
|---|---:|---:|---:|
| Pi | 538 → 409 | 180.5 → 150.9 | 141.1 → 108.0 |
| OMP | 2270 → 2277 | 671.6 → 667.6 | 107.8 → 99.0 |

All Pi pairs favored explicit-only on those three measures (median paired savings 135 ms, 31.0 MiB RSS and 34.4 MiB physical). OMP paired differences crossed zero, so the arm did not establish a performance win. A separate argv check proved the applied flags. Pi suppressed three extension canaries (the project canary was absent also from its inherited baseline); OMP suppressed four. Across both arms the Cafe tool registrations, profile skill and scratch built-in write survived. Pi's loopback provider saw the Cafe tool schemas, and Pi's configured mock MCP child was absent under explicit-only. OMP's configured direct-stdio MCP child still started in both arms, and its loopback provider did not expose Cafe or MCP schemas in either arm. The trial did not use a live Cafe registration, exercise a production supervisor retry/restore, or measure first real Order latency. No paid model or external requests were used.

Do not switch defaults from this evidence. Prioritize the Pi production-shaped capability and pinned-resource retry matrix; OMP first needs a verified safe MCP boundary and model-facing tool acceptance. The test fixtures and per-run data are local scratch evidence, not shipped resources.

### Round 130 — Pi restart resource controls

A sandboxed scratch run used the real supervisor, process guard and installed Pi 1.7.0 with a synthetic loopback provider. Both the inherited arm and a probe-only explicit-extension arm completed initial spawn, retry after terminating their own guard, and restore through a new supervisor from persisted worker state (six launches). The explicit arm suppressed the profile extension marker in every launch; both arms exposed the Cafe and ordinary write tool schemas to the provider. With argv, Cafe entry bytes and model definitions unchanged, edits to profile settings and to a skill at the same path changed the selected model and skill prompt on both retry and restore. No package-manager sentinel fired in that run. This is evidence against treating argv, an entry hash or resolved paths as an applied resource snapshot.

A follow-up arm supplied a fixed synthetic profile and loaded a skill explicitly with discovery off. Edits to the separate ambient fixture did not change the model or skill prompt across spawn, retry and restore. A tool call wrote the expected file in the scratch workspace. A project-settings arm without a trust decision did not select the overriding model the probe expected; the full follow-up run exited on that assertion. Pi 1.7 documents that its default RPC trust behavior skips protected project settings, so this is not evidence about trusted projects. No trusted-project control was run. A separate loopback-only drill booted a real Cafe daemon and deployed the same prototype launch arguments to a synthetic write-enabled team member using the normal start API. The member registered on initial start, automatic retry and team restoration after a daemon stop/start. Each lifecycle phase completed a distinct real Cafe Order with one exact final and one built-in write to the scratch workspace. The fake provider saw the fixed model, skill marker and required tool schemas (six calls, two per Order); no package-manager sentinel fired. That drill closes the basic team lifecycle/Order proof for the synthetic profile, not the trusted project case, full package resolver surface, or OMP. It used a probe-only launch override, not a default change. Keep the defaults unchanged.

The next decision is whether the supported launch shape can select only the declared settings/resources without reading mutable discovery on a restart. Prefer built-in runtime controls to duplicating Pi's resolver. The probe is not a design for copying an operator profile: do not snapshot credentials or trust databases. Explicitly distinguish task context files, which may need to stay current, from applied tools/skills/settings, which must not silently change on retry. Validate those boundaries and the product worker lifecycle before choosing a persisted plan shape.

### Round 131 — Pi resolver source audit (no runtime launch)

Inspection of the installed Pi 1.7.0 distribution, not the repository's older SDK dependency: `dist/main.js` applies agent-directory choice early, reads startup settings for session initialization, decides project trust, then loads resources. Explicit trust decisions bypass the default decision chain. The resource loader (`dist/core/resource-loader.js`) reloads settings, resolves settings packages and explicit extension inputs, then applies discovery filters to tools/resources. `--no-extensions` and `--no-skills` are not a package-resolver switch. `dist/core/package-manager.js` distinguishes installed or locally discoverable packages from missing or outdated ones; offline mode does not eliminate local or global lookup. A lookup invocation is not itself an installation or network request. `--skill` and a model ID select inputs, not immutable contents. Skills may also come from explicit packages or extension discovery hooks; non-profile discovery can consult HOME. No runtime launch, trust change, personal settings read, package install, or network verification was performed.

The next approved synthetic control should isolate both HOME and profile. Contrast approved project settings vs protected resources ignored, without explicit model/tool overrides hiding the difference. Separately contrast no declared packages, locally resolved packages and an unavailable package with offline lookup/install/refresh sentinels distinguished. Use real Cafe Order evidence on retry/restore only for the selected arm(s), not a full repeat of the previous three lifecycle cases. Do not accept mutable trusted project settings as a reproducible plan merely because discovery is off or argv is stable.

### Round 132 — Offline trusted-project and package controls

Seven fresh Pi 1.7.0 RPC launches used the installed release entry directly (no managed-install wrapper), a cleared environment, private HOME/profile/project and a macOS sandbox denying all network and writes outside the scratch directory. Both trust arms used the same flags `--no-session --offline --no-extensions --no-mcp`, differing only in `--approve` / `--no-approve` for that invocation, with no model/tool override. `get_state` read the actual model; `get_commands` independently checked an inert package skill and extension. No personal project or trust store was read or registered. The fixture's `npm` selector recorded arguments and returned a synthetic path for `root -g` without invoking the real package manager.

| Project approval | Declared package source | Actual model | Package skill | Package extension | npm selector |
| --- | --- | --- | --- | --- | --- |
| Ignore | none | profile | absent | absent | none |
| Approve | none | project | absent | absent | none |
| Approve | managed user package | project | present | absent | none |
| Approve | locally discoverable global package | project | present | absent | `root -g` |
| Approve | unavailable user package | project | absent | absent | `root -g` |
| Ignore | project package | profile | absent | absent | none |
| Approve | locally installed project package | project | present | absent | none |

The local fixtures used a pinned npm source and supplied both a declared skill and an extension command. An absent extension therefore did not imply an absent package skill. No startup arm used a provider or observed install, update or registry lookup. This proves only the offline control; it does not establish online behavior or immutable package contents.

A selected trusted-project-package arm then ran the real loopback Cafe daemon, team sync, supervisor and guard with the same installed Pi entry, private paths, an absolute scratch npm sentinel and a synthetic loopback OpenAI-compatible provider. The sandbox allowed loopback only. A private `pi` shim in the fixture PATH passed the fixed options; no production launch code or default changed. Between initial registration, automatic retry after terminating its own guard, and normal daemon stop/start restore, the harness edited the trusted project model setting and the skill at the same declared package version and path. All three launches registered the same team member; each completed a distinct exact Order with one expected final and a real built-in scratch write. Both previous results were read back after restore. The provider saw two calls per Order (tool and completion), the required Cafe and write tools, and the **new** model and package skill marker on both retry and restore without changes to the shim, launch options or declared package version. The npm sentinel had zero invocations. Earlier probe attempts failed on harness syntax, a non-schema roster `bin` value and a readiness predicate that expected `online` instead of `idle`; the recorded run used clean scratch Homes after correction.

This is a negative pinning control: the tested native options and offline package version string do not keep applied resources fixed. Compare a proposed resolved-input boundary to Round 130's fixed-profile positive arm and this mutable-project negative arm. Preserve the needed tools and live task context, and reject an unavailable or changed applied resource before granting a replacement worker execution, or reuse an admitted copy. No new default or package resolver is selected; OMP remains a separate runtime matrix.

The seven-arm matrix separately proved a scratch fake-global package discovery invokes `root -g` once; unavailable packages invoke it and skip the resource, while managed/project-local packages resolve without it. The lifecycle wrapper was only the project-local control. A subsequent global-only lifecycle attempt is invalid: it left the project-local copy available during startup and its `HOME` was the fixture root rather than the arm's private home. It observed no npm call, so it cannot establish discovery timing, lookup count or resource pinning. Its initial worker restart also logged an unrelated `SIGTERM` (exit 143), then recovered. Keep the global fallback as an unresolved production-shape boundary; OMP remains separate.

The local lifecycle result is a mutable-resource negative control only. It does not establish online behavior, a reusable launch-plan format, or a default change. Keep inherited defaults unchanged until that decision has evidence.

### Round 133 — Prepared profile design and remaining evidence

The [independently reviewed drill design](2026-12-15-cafe-pi-applied-resource-drill-design.md) and [implementation plan](../plans/2026-12-15-cafe-pi-applied-resource-drill.md) specify three managed lifecycle controls: mutable trusted project, global-only fallback, and prepared profile with an explicit skill copy. The extension/tool discovery filters act at different points from package resolution. The test therefore checks the model-facing skill path and body through an actual read request, per-launch package lookup, and current repository context independently. A separate check with two fresh loopback listeners proved that the macOS sandbox could permit one fixture port while denying the other. The local scripted model's positive path and wrong-path, wrong-call-ID, wrong-credential and failed-write controls passed over HTTP. A repository-owned fake worker also exercised team sync, guard retry and restoration in a fresh fixture daemon process without running the installed Pi.

The permission check rejected invoking the installed Pi release entry from the three-arm drill. The end-to-end evidence is pending, including the global-only control. The earlier standalone version readback does not establish a lifecycle result. The prepared-profile model configuration uses a synthetic environment credential. Pi 1.7.0 constructs its authentication and model stores from the chosen agent directory, so a private prepared settings profile changes where it looks for `auth.json` and `models.json`. Preserve existing credential selection and refresh semantics in a product design before rollout. The intended recovery contract is reuse of the last authorized applied resources on automatic recovery, with a failure only for genuinely unavailable or revoked inputs. OMP, production credentials, pinning storage, activation and defaults remain open.
