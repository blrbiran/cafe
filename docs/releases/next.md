# Next release (notes so far)

The version is decided when the maintainer releases. See `docs/handoff/handoff.md`.

## Changes

- **Open sessions survive an update.** When this machine's Cafe moves to a new protocol, open pi and Claude Code sessions, `cafe serve` and `cafe barista run` load the new version by themselves once they are idle. The conversation stays. oh-my-pi cannot reload an extension; its status line asks you to restart it. **Sessions opened with 0.3.0 or older need one last restart.**
- **A read-only pi or oh-my-pi member can call only the read-only tools.** Cafe now refuses every other call inside the member. Before, a read-only oh-my-pi member could call the tools of MCP servers in your own configuration, also ones that change things.
- **A read-only Codex or Claude Code agent no longer loads the MCP servers of your own configuration.** They run outside the agent's sandbox. Give an agent `--write` (or `access: write`) if it needs them. `cafe serve --preset codex` still loads them.
- **Read-only pi and oh-my-pi members start as fast as any other.** Cafe no longer runs a trial copy first, which on a busy machine could keep a member offline for minutes.
- `cafe barista list --json`: `probeCode`, `probeRetries` and `probeRetryLimit` are gone; `failureCode` says `not_found` or `unsupported_runtime`.
- A background pi or oh-my-pi that runs without joining the network points to its log.
