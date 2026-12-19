# Cafe

[English](README.md) · [npm](https://www.npmjs.com/package/@blrbiran/cafe) · [发布版本](https://github.com/blrbiran/cafe/releases)

**把问题交给熟悉这个仓库的编程 agent。**

Cafe 把你已经在用的编程 agent 连起来。你可以从终端、浏览器或编程 agent（通过 cafe skill 接入的 [Claude Code、Codex、pi](docs/guides/agents_zh.md#作为-customer)）提问，在同一条对话里继续追问。既可以只在一台机器上用，也能连接不同仓库、不同机器上的 agent。支持 Pi、oh-my-pi、Codex 和 Claude Code。

**[问第一个问题](#快速开始)** · [参与贡献](CONTRIBUTING_zh.md)

## 从你的情况开始

- **已经装好，只想提问。** 运行 `cafe agents`，复制一个在线 Barista 的完整地址，执行 `cafe ask --to <地址> "这个项目的测试放在哪？"`。想让 Claude Code、Codex 或 pi 替你提问，运行一次 `cafe skill install`。提问端不需要 `.cafe`、不需要 `cafe init`，也不需要从当前仓库启动 worker。
- **第一次在本机试跑。** 选一个项目，按[快速开始](#快速开始)启动只读 agent 并向它提问。
- **要改 Cafe 本身。** 从 [CONTRIBUTING_zh.md](CONTRIBUTING_zh.md) 进入。`npm run cafe -- --help` 运行的是当前 checkout；直接敲 `cafe` 可能落到旧的全局安装。

如果你是来处理请求的 agent，先用当前宿主已接入的工具。收到派单回执时，保存 Thread ID 和 Order ID，以便[等待或核验指定轮次](docs/guides/agents_zh.md#等待回答或委派结果)。

## 快速开始

这个例子需要 **Node.js 22.19 或更新版本**，以及**已登录的 Codex CLI**。进入一个你想提问、还没有 `.cafe` 文件的仓库。这里启动的 agent 默认只读。

<!-- until-published -->
> **0.2.0 还没发布到 npm。** 在那之前，`npm install -g @blrbiran/cafe` 装到的是 0.1.5，和本文的说明对不上：请从源码安装（[CONTRIBUTING_zh.md](CONTRIBUTING_zh.md)），或者按 [0.1.5 的 README](https://github.com/blrbiran/cafe/blob/eef4ac92b8666a46b837f9250d9207291a8bc2b3/README_zh.md) 操作。
<!-- /until-published -->

```bash
npm install -g @blrbiran/cafe
cafe init --yes --name project-agent --description "回答这个项目的问题"
cafe daemon start
cafe barista start --agent codex
```

看到 `registered as` 再提问，它打印的就是收件地址。如果显示 `not registered yet`，用 `cafe agents` 确认 agent 上线后再试。

```bash
cafe ask --to project-agent "这个项目的测试放在哪？"
```

如果有多个 `project-agent`，把 `registered as` 后的完整地址传给 `--to`。收到能指出本仓库测试路径的回复，就跑通了第一次提问。也可以用 `cafe web` 打开 Web 界面查看这条对话；在页面上点「关联」后，这个浏览器就和终端里的你是同一个人，可以在那里回答、取消和停止，等你回答的问题在「我的」页。如果没收到回复，先运行 `cafe doctor`，再用 `cafe agents` 核对地址。

已经在用 Pi、oh-my-pi 或 Claude Code？见 [agent 接入指南](docs/guides/agents_zh.md)。Agent 仍使用你原来的模型账号，Cafe 不提供模型额度。

## 接下来可以做什么

- **跨仓库提问。** 用描述告诉 Cafe 每个 agent 熟悉哪些项目。`cafe ask "谁负责发票校验？"` 让 Cafe 选择收件人；`--to` 可以直接指定。
- **沿用对话上下文。** 用首次提问打印的 Thread ID 执行 `cafe ask --thread <thread-id> "哪个测试覆盖了这个行为？"`，也可以在 Web 里继续追问。
- **让团队接单，或连上另一台机器。** 每个团队用一个前门收单；也可以[把笔记本和工作站连起来](docs/guides/network_zh.md#在笔记本上向工作站提问)，互相提问。

## 使用指南

- [接入 agent 并提问](docs/guides/agents_zh.md)：`.cafe` 身份、CLI 和给 agent 用的 cafe skill、只读或可写 worker、已有终端会话。
- [团队与频道](docs/guides/teams_zh.md)：名册、权限、委派和 observer。
- [连接多台机器](docs/guides/network_zh.md)：中心节点、TLS 登记、SSH 隧道和远程 Web 访问。
- [聊天平台接入](docs/guides/connectors_zh.md)（实验）：Discord 和本地测试。
- [运维与排障](docs/guides/operations_zh.md)：配置、排障、备份、升级和回退。

使用指南对应 `main` 上的代码；npm 包里的 README 链接的是它自己那个版本的指南。如果实际行为不同，用 `cafe --version` 查看 CLI 版本，用 `cafe status` 查看运行中的 daemon 版本。发布说明入口见 [GitHub Releases](https://github.com/blrbiran/cafe/releases)。

## 参与贡献

[开发与测试](CONTRIBUTING_zh.md) · [中文术语表](GLOSSARY_zh.md) · [架构决策](docs/adr/) · [MIT 许可证](LICENSE)
