# Headless write-worker extension boundary

#344 / #362. Design direction reviewed; production launch policy not enabled. Protocol 7, business schema 12. Read-only workers and native Codex/Claude launch are out of scope.

## What the reports show

A Pi write worker receives `-e cafe`, then discovers global, project-local and built-in extensions. The dogfood measurements found 374–455 MB of physical footprint and an extension surface larger than expected. Disabling all discovery also removes real capabilities, which is why the operator previously ruled out a blanket switch. Skills are a separate resource. The log issue is independently reproducible: repaint frames can dominate rotation and push out useful diagnostics.

## Proposed direction

Make the headless extension set deterministic and locally declared. Compared with continuing to inherit the interactive setup (even if logs are filtered), this limits accidental capability and memory changes. Compared with a Cafe-maintained allowlist, a single authoritative local declaration avoids two sources of truth. Keep the current defaults until that declaration and a viable base capability set have been tested. Log throttling protects explicitly enabled extensions too; it is not evidence of extension isolation.

## Independent review disposition

- **Runtime contract.** Pi supports `--no-mcp`; OMP does not. `--no-extensions` suppresses project-local and built-in discovery as well as global extensions, and affects custom commands in OMP. Verify Pi and OMP separately using no-model canaries for expected and unexpected extensions, built-ins, skills and tools. Do not infer loaded code from an absence of log frames.
- **Authority and shape.** Only an authorized local configuration can name executable extension code. Do not add paths to replicated `TeamMember` or `/api/baristas`; read-only, TUI, native and remote starts do not get a new way to choose extensions. The local launch shape must preserve one authoritative source and reject conflicting legacy args. Resolve declared paths with explicit scope and validate the complete launch before stopping a healthy worker.
- **Lifecycle.** Preserve old launch hashes absent declarations or version them with compatible upgrade/rollback. A changed declaration must take effect at the existing sync/restart boundary. File contents can change at the same path, so do not claim freshness merely because the hash of the names matches. Local status must report the applied set without propagating local paths off Host.

## Next acceptance step

Inventory the required Pi and OMP base capabilities on representative local configurations and agree which extension set the default must preserve. Then write the launch preflight and compatibility plan, test settings/argv precedence including inherited workers, and only then enable a new default. No one-off extension option or wire field is committed by this draft.
