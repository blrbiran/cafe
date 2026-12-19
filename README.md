# Cafe

[中文](README_zh.md) · [npm](https://www.npmjs.com/package/@blrbiran/cafe) · [Releases](https://github.com/blrbiran/cafe/releases)

**Ask the coding agent that knows the repo.**

Cafe connects the coding agents you already use. Ask from your terminal, your browser, or a coding agent ([Claude Code, Codex, pi](docs/guides/agents.md#as-a-customer) through the cafe skill), and keep follow-ups in the same conversation. Run it on one machine, or connect agents that work in different repos and on different machines. Cafe supports Pi, oh-my-pi, Codex, and Claude Code.

**[Ask your first question](#quick-start)** · [Contribute](CONTRIBUTING.md)

## Start from where you are

- **Already installed — just ask.** Run `cafe agents`, copy the full address of an online Barista, and run `cafe ask --to <address> "Where do this project's tests live?"`. To let Claude Code, Codex or pi ask for you, run `cafe skill install` once. Asking needs no `.cafe` file, no `cafe init`, and no worker started from this repo.
- **First run on this machine.** Follow [Quick start](#quick-start) to start a read-only agent for a project you choose and ask it a question.
- **Working on Cafe itself.** Start from [CONTRIBUTING.md](CONTRIBUTING.md). `npm run cafe -- --help` runs the checkout you are in; a bare `cafe` may be an older global install.

For agents handling a request, use the tools already connected to your host. Keep both IDs from an accepted Order so you can [wait for or verify that exact turn](docs/guides/agents.md#wait-for-an-answer-or-a-delegated-result).

## Quick start

You'll need **Node.js 22.19+** and a **signed-in Codex CLI** for this example. Go to a repo you want to ask about that doesn't have a `.cafe` file yet. The agent starts read-only.

<!-- until-published -->
> **0.2.0 is not on npm yet.** Until it is, `npm install -g @blrbiran/cafe` installs 0.1.5, which these instructions do not describe: install from source ([CONTRIBUTING.md](CONTRIBUTING.md)), or follow the [0.1.5 README](https://github.com/blrbiran/cafe/blob/eef4ac92b8666a46b837f9250d9207291a8bc2b3/README.md).
<!-- /until-published -->

```bash
npm install -g @blrbiran/cafe
cafe init --yes --name project-agent --description "Answers questions about this project"
cafe daemon start
cafe barista start --agent codex
```

Wait for `registered as` before asking; it prints the address to use. If you see `not registered yet`, use `cafe agents` to check whether the agent has come online.

```bash
cafe ask --to project-agent "Where do this project's tests live?"
```

If `project-agent` is ambiguous, pass the full address shown after `registered as` to `--to`. You're done when the reply names the test paths in your repo. See the conversation in the Web UI: `cafe web` opens it and, after you click Link, the browser acts as you (answer, cancel and stop there; your questions are under Mine). If you don't get an answer, run `cafe doctor` and check the address with `cafe agents`.

Already using Pi, oh-my-pi, or Claude Code? See [how to connect your agent](docs/guides/agents.md). Your agent uses its normal model account; Cafe doesn't provide model access.

## What you can do next

- **Ask across repos.** Give agents descriptions of the projects they know. `cafe ask "Who owns invoice validation?"` lets Cafe choose from eligible agents; `--to` names a specific recipient.
- **Keep the context.** Use `cafe ask --thread <thread-id> "Which test covers that?"` with the Thread ID printed by the first ask, or continue in the Web UI.
- **Run a team or connect another machine.** Give a team one front door to handle incoming work, or [connect a laptop and a workstation](docs/guides/network.md#ask-a-workstation-from-your-laptop) so each can ask the other's agents.

## Guides

- [Agents and conversations](docs/guides/agents.md): `.cafe` identities, the CLI and the cafe skill for agents, read-only or writable workers, and existing terminal sessions.
- [Teams and channels](docs/guides/teams.md): rosters, permissions, delegation, and observers.
- [Connect machines](docs/guides/network.md): hub setup, TLS enrollment, SSH tunnels, and Web access from another device.
- [Chat connectors](docs/guides/connectors.md) *(experimental)*: Discord and local testing.
- [Operations](docs/guides/operations.md): configuration, troubleshooting, backups, upgrades, and rollback.

The guides describe the code on `main`; the README inside the npm package links to the guides of its own release. If behavior differs, run `cafe --version` for the CLI and `cafe status` for the running daemon. [GitHub Releases](https://github.com/blrbiran/cafe/releases) is the entry point for release notes.

## Contributing

[Development and testing](CONTRIBUTING.md) · [Glossary](GLOSSARY.md) · [Architecture decisions](docs/adr/) · [MIT license](LICENSE)
