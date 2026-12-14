# Pi applied resource drill (#344)

**Status:** proposed evidence slice, December 15, 2026. Existing managed write workers keep their current launch behavior in this slice.

## User outcome

A managed Pi member should be able to recover the resources last applied by `team sync` after a crash or daemon restart. Editing a project should not silently change that member's model, tools, or skills on recovery. Ordinary repository context should still be current. A later successful sync should be able to adopt a different resource set without restarting unaffected members.

The [worker extension boundary](2026-12-12-cafe-headless-worker-extensions-design.md#round-132--offline-trusted-project-and-package-controls) documents a fixed synthetic profile, a mutable trusted-project package, and an inconclusive global-only lifecycle control. This drill asks whether the installed Pi CLI can run a prepared, reusable input set without an SDK fork, ambient discovery, or credential copying. It also closes the missing global-only control. It is not an implementation of resource materialization or atomic activation in `team sync`.

## Approaches

1. Run Pi from a private prepared profile using documented CLI controls and explicit local skill bytes. Compare it with trusted project discovery and a standalone declared global package. This tests the lowest-maintenance native consumption path and its interaction with the real Cafe lifecycle.
2. Use Pi's SDK resource loader in a Cafe-owned launcher. This could offer finer controls, but it forks the real CLI path and would couple Cafe to SDK internals and runtime version management. Only consider it if the installed CLI cannot express a required boundary.
3. Hash the installed paths and block recovery when they differ. This can detect some drift and is a useful failure check, but would turn ordinary edits into manual intervention and does not keep resources available. It is insufficient as the main recovery mechanism.

## Input boundary and isolation

- Canonicalize the explicit installed Pi release bundle and use the absolute running Node executable. Validate exact Pi 1.7.0 through that pair under the same sandbox baseline before starting any worker. Use a canonical private scratch root outside the checkout and actual Home, with separate HOME, CAFE_HOME, profile, temp and XDG paths per arm. Start fixture daemons and workers from a fresh environment containing only known fixture inputs. The installer wrapper, actual profiles, credentials, trust store, package manager, live daemon and launchd are outside the drill.
- On macOS deny Pi network access except to the exact scratch daemon and provider loopback ports. The version check has no allowed ports. Deny writes outside scratch and reads of the operator Home, with narrow read exceptions for the installed release/runtime, Cafe extension and dependencies. Fixture daemons and the provider bind to ephemeral loopback ports, without discovery or an uplink. Treat unsupported isolation as a blocked drill. A synthetic npm executable records only its invocations and returns the fixture's fake global module root for `root -g`. All other invocations fail. The release bundle runs directly without package-manager updates.
- Prepare a private profile and explicit skill copy once from the initial synthetic selection. Keep them fixed throughout the prepared arm. Use two synthetic models and a named environment credential checked by the loopback provider. The prepared arm uses `--no-approve --no-skills --skill <absolute copy>` with no model or tool override and no ambient package declaration in the applied profile. The trusted project control uses `--approve`. Both receive equivalent changes to project settings and package bytes plus fresh `AGENTS.md` content at each phase. Pi derives `auth.json` and `models.json` from the agent directory. Existing authenticated installs and refresh/writeback semantics remain separate product design questions.
- Give the global-only arm one user-profile package declaration and no competing local copy, including `<agentDir>/npm/node_modules` and `<cwd>/.pi/npm/node_modules`. Verify the actual worker HOME, profile and cwd, and require a `root -g` observation and the canonical fake-global skill location for each fresh worker. Require zero npm invocations in the project and prepared arms. Use a synthetic package extension with a module-load side effect to check the specific ambient code did not execute.

## Lifecycle and assertions

Use one shared fixture lifecycle and run the three arms in order on isolated Cafe Homes. Sync once through the real daemon API. A probe-only Pi shim appends the arm options and execs the installed bundle without changing production code. Each arm completes initial start, automatic retry after sending SIGTERM to its own verified guard PID/start time/group, and restore in a new daemon process on the same Home with no second sync. Require fresh idle registration as the same roster member and old-group exit. Bound waits, tear down the owned daemon and worker groups before the model fixture, and retain the private directory if process cleanup cannot be confirmed. Package and setup failure is a failed or blocked arm.

| Arm | Resource source | Expected after editing source between launches |
|---|---|---|
| Trusted project | Trusted project settings and a project-local package with a skill | Model and skill markers change. Ambient extension code does not load. |
| Global only | Profile declaration of a package resolved only through `npm root -g` | The same-version global package skill change is visible, and the sentinel attributes the lookup. |
| Prepared | Private profile and explicitly selected local skill copy, no ambient package declaration | Model and skill content remain fixed even when discovery sources change. Project context and the working directory remain live. No package-manager invocation. |

The provider checks the actual model ID, synthetic auth header, live context and Cafe/read/write schemas. It parses the advertised skill location, checks its canonical path against the expected source, and calls the built-in `read` on that path. It matches the following tool result by ID and checks a marker present only in the skill body. It then requests one relative workspace write, checks the tool result and actual file bytes, and gives a distinct final. Require exactly one final by the original Thread ID and Order ID and reread earlier results after restore. Missing evidence, a fallback model or a failed tool call fails the arm.

## Delivery boundary

Deliver a rerunnable, opt-in validation command over the explicit installed release with synthetic fixtures and bounded diagnostics. A human should need neither fixture setup nor recovery between phases. Ordinary test and product startup paths must not require having Pi installed. Record actual results, exact scope and blockers. The next product spec must address authorization of resources, atomic activation and process exit, compatibility for existing worker state and authentication. Do not infer a production default from synthetic credentials or add a roster option to enable the probe path.
