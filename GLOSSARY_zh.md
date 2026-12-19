# Cafe 术语表

[English](GLOSSARY.md) | 中文

Cafe 是一个 agent 网络：任意一方发出的消息，能被网络路由到最适合回答的一个或一组 agent，用网络（类 DNS）的思想让各 agent 各司其职。

## 参与者

**Agent**:
网络中的一个注册实体，对应一个正在运行的 agent 实例（TUI 或 headless）。同一 host、同一目录下的多个实例是多个 Agent。
_Avoid_: node, peer, client

**Barista**:
已注册且可接单的 Agent，带有身份、描述与可访问范围（scope），负责处理路由给它的 Order。
_Avoid_: producer, worker, provider

**Bridge**:
替没有扩展接口的 agent（Codex、Claude Code）当 Barista 的 cafe 进程（`cafe barista run --agent codex|claude`）。它注册 `.cafe` 身份，把每个 Order 交给 agent 的一个会话处理，再把回答交回。cafe Thread 和 agent 会话的对应关系存在 Daemon 里（ADR-0005）。加 `--tui` 时，Codex 的 Bridge 把 Order 放进用户正在用的 Codex 会话（ADR-0006）。

**Session host**:
替正在使用的 Claude Code 会话当 Barista 的 cafe 子进程（`cafe session-host`），由 cafe 的 Claude Code 插件（mod）在会话里启动；它连 Daemon、收 Order，mod 负责把 Order 作为新的一轮提交进会话并交回回答（ADR-0006）。
_Avoid_: adapter, proxy, wrapper

**Customer**:
某次 Order 的发起方。任何 Agent、CLI 调用者或人都可以作为 Customer；它是一次通信中的角色，不是 Agent 的类型。

**Owner（所有者）**：
一个 Order 属于的那个人：谁能回答它的问题、取消它、停止它的任务。在同一个 Home 上，这个人就是本机的 CLI key（替他运行 `cafe` 的 agent，如 Claude Code、Codex、pi，也用这把 key），加上用 `cafe web` 关联过的浏览器。通过扩展提问的已注册 Barista、未关联的浏览器是另外的 Customer，只拥有自己发起的 Order。本人（这把 CLI key 或关联过的浏览器）还能取消、停止、回答在这个 Home 上开始的任何工作，不论由谁的客户端发起。
_Avoid_: consumer, requester, client

**Daemon**:
Host 上的常驻路由进程，接受本机 Agent 注册并路由 Order。通常每台 Host 运行一个 Daemon。
_Avoid_: server, broker, hub, counter

**Root Daemon**:
多 Host 网络中的中心 Daemon，维护全网 Barista 注册表并分发给各 Daemon；它同时充当其所在 Host 的 Daemon。单机可以独立运行。
_Avoid_: master, central server

**Host**:
运行一个 Daemon 的机器。
_Avoid_: PC, machine, node

## 消息

**Order**:
Customer 发出的一条请求，带唯一 id，可单播、多播或广播。
_Avoid_: request, message, query, job

**Reply**:
Barista 对某个 Order 的回应；Barista 也可以 decline（声明不归自己处理）。
_Avoid_: response, answer

**Notice**:
不需要 Reply 的单向通知。
_Avoid_: event, fire-and-forget message

**Thread**:
一次完整对话：首个 Order、其后的 Follow-up，以及它们的全部 Reply。Thread 的状态即其最新一个 Order 的状态。
_Avoid_: conversation, session, 问答 pair

**Follow-up**:
在已有 Thread 中继续发出的 Order；默认发给该 Thread 中已经回答过的 Barista，并附带此前的对话记录。
_Avoid_: reply-to, continuation

**Routing Decision**:
Daemon 针对一个 Order 给出的去向结论：目标 Barista 列表、投递方式及理由。
_Avoid_: dispatch, plan

## 身份与配置

**Cafe File**:
目录下的 `.cafe` 文件，声明在该目录启动的 Agent 的身份；从启动目录向上查找最近的一个。
_Avoid_: manifest, profile

**Address**:
Agent 的可读地址 `name#n@host`；省略 `#n` 时指该 Host 上同名的 Agent。
_Avoid_: id, handle

**Registry**:
全网 Barista 的注册表，由 Root Daemon 维护并复制到每个 Daemon。
_Avoid_: directory, roster, zone

**Scope**:
Barista 声明的、它可访问和负责的目录或代码范围。
_Avoid_: workspace, domain
