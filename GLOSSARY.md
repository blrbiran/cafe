# Cafe glossary

English | [中文](GLOSSARY_zh.md)

Cafe connects agents and routes each message to the agent or agents that can best handle it. The network design draws on DNS so each agent can focus on the work it knows.

## Participants

**Agent**

A registered entity that represents one running agent instance, either in a terminal or headless. Multiple instances on the same Host in the same directory are separate Agents.

_Avoid_ node, peer, client

**Barista**

A registered Agent that can receive Orders. Its identity, description and Scope tell Cafe what work to send it.

_Avoid_ producer, worker, provider

**Bridge**

A Cafe process that lets Codex or Claude Code act as a Barista (`cafe barista run --agent codex|claude`). It registers the `.cafe` identity, hands each Order to an agent session and returns the reply. The Daemon tracks which session belongs to each Thread. With `--tui`, the Codex Bridge uses the terminal session that is already running. See [ADR-0005](https://github.com/blrbiran/cafe/blob/main/docs/adr/0005-native-codex-claude-baristas.md) and [ADR-0006](https://github.com/blrbiran/cafe/blob/main/docs/adr/0006-tui-sessions-as-baristas.md).

**Session host**

The `cafe session-host` child process that lets a running Claude Code session act as a Barista. The Cafe plugin launches it and submits each Order it receives from the Daemon as a new turn in the session. See [ADR-0006](https://github.com/blrbiran/cafe/blob/main/docs/adr/0006-tui-sessions-as-baristas.md).

_Avoid_ adapter, proxy, wrapper

**Customer**

The party that sends a particular Order. A person, agent or CLI caller can act as the Customer for that Order.

_Avoid_ consumer, requester, client

**Owner**

The person an Order belongs to: who may answer its questions, cancel it or stop its task. On one Home the person is the CLI key, which the agents that run `cafe` for them (Claude Code, Codex, pi) also use, plus the browsers linked with `cafe web`. A registered Barista asking through its extension, or an unlinked browser, is a separate Customer and owns only its own Orders. The person (that CLI key or a linked browser) also cancels, stops and answers for any work that began on their Home, whoever's client started it.

_Avoid_ account, user (for this sense)

**Daemon**

The long-running process on a Host that registers local Agents and routes Orders. A Host typically runs one Daemon.

_Avoid_ server, broker, hub, counter

**Root Daemon**

The central Daemon in a multi-Host network. It maintains the network's Registry and distributes it to the other Daemons. It also serves as the local Daemon for its own Host. A single Host can run in standalone mode.

_Avoid_ master, central server

**Host**

A machine running a Daemon.

_Avoid_ PC, machine, node

## Messages

**Order**

A request from a Customer with a unique ID. It can go to one Barista, several Baristas or all eligible Baristas.

_Avoid_ request, message, query, job

**Reply**

A Barista's response to an Order. A Barista can also decline an Order outside its responsibility.

_Avoid_ response, answer

**Notice**

A one-way notification that expects no Reply.

_Avoid_ event, fire-and-forget message

**Thread**

The initial Order, its Follow-ups and all of their Replies. The Thread status follows the latest Order.

_Avoid_ conversation, session, question-answer pair

**Follow-up**

An Order that continues an existing Thread. By default it goes to previous responders and includes conversation history.

_Avoid_ reply-to, continuation

**Routing Decision**

The Daemon's chosen targets and delivery mode for an Order, together with the reason behind the choice.

_Avoid_ dispatch, plan

## Identity and configuration

**Cafe File**

The `.cafe` file that declares an Agent's identity. Cafe looks for the nearest file starting from the Agent's working directory and walking up.

_Avoid_ manifest, profile

**Address**

An Agent's readable address, `name#n@host`. Omitting `#n` refers to Agents with that name on the selected Host.

_Avoid_ id, handle

**Registry**

The network's directory of registered Baristas. The Root Daemon maintains it and replicates it to each Daemon.

_Avoid_ directory, roster, zone

**Scope**

The directories or parts of the codebase a Barista declares it can access and is responsible for.

_Avoid_ workspace, domain
