# 运维与排障

[项目首页](../../README_zh.md) · [English](operations.md)

## 配置

`~/.cafe/config.yml`（可用 `CAFE_HOME` 覆盖目录）：

```yaml
mode: daemon               # daemon | root（改这个需要重启）
host: mac-mini             # 地址的一部分；改名见网络指南
port: 4777                 # 改端口需要重启
token: <shared token>      # 来自局域网的连接必须携带；来自 loopback 的连接免 token
advertise: 192.168.1.10    # 其他机器可达的地址；容器/NAT 里必须显式设置
root: 192.168.1.10:4777    # mode=daemon 时填写
router:
  model: anthropic/claude-haiku-4-5   # 走 pi 的 auth.json；不填则用规则路由
  fallback: rules          # rules | root（本地没有 LLM 时请 Root 代为路由）
  learn: true              # 参考最近 7 天的婉拒记录，在描述同样匹配的 Barista 之间排先后
discovery: true            # 局域网 mDNS：Root 应答，未配 root 的 Daemon 自动查找
retention:
  days: 90                 # 可选；不设则永不自动清理，用 `cafe prune --older-than N [--yes]` 手动清
```

**哪些配置会热生效**：`router.*` 和 `root` 不需要重启。在线修改路由设置时，Daemon 先确认能用，再保存和切换；检查失败会保留原设置和正在工作的路由器。显式设置了 `CAFE_DAEMON` 时，路由修改只发给该 Daemon。手改 `config.yml` 后，可用 `cafe router apply` 应用已保存的路由设置；如果应用失败，文件仍保留修改，`cafe config diff` 会列出差异。`cafe config apply` 还会应用保存的中心节点地址。`mode`、`host`、`port`、`advertise`、`retention`、`discovery` 则在 `cafe daemon restart` 后生效。

`cafe root set <host:port>` 和 `cafe config set root <host:port>` 是同一个操作。Daemon 在线时会保存地址并开始重连；JSON 的 `applied: true` 表示地址已生效，不表示中心节点已经连上。用 `CAFE_DAEMON` 指定目标后只会修改该目标，连不到也不会改本机文件。未指定目标且本机 Daemon 已停止时，只保存，等下次启动生效。格式错误的地址不落盘；连接结果用 `cafe status` 查看。容器或 NAT 里的 Daemon 要把 `advertise` 设成 Root 能访问的地址，否则 Root 不会记录一个不可达的回连地址。

同一局域网内，没配 `root` 的 Daemon 会通过 mDNS 找到 Root，`cafe root discover` 可手动查看。明文网络上只找到一个时会自动连（token 仍需手动设置）。加密网络（默认）上中心节点只接受登记过的机器，所以 Daemon 只在日志里说明怎么加入：在中心节点上运行 `cafe host invite`，再在本机运行它打印的 `cafe connect` 命令。`cafe daemon install` 让 Daemon 开机自启、崩溃后自动重启（macOS launchd / Linux systemd --user），`cafe daemon uninstall` 撤销。`cafe daemon install --root` 同时把本机设为 Root，和 `cafe daemon start --root` 一样：角色先存进 `config.yml`，即使自启动没装上也保留；安装失败只撤掉它自己写的服务定义。如果 launchd 里这个作业被禁用了（`launchctl disable`），`cafe daemon install` 会重新启用并说明；`cafe daemon start` 不会替你启用。作业下的 daemon 起不来时（比如端口被占），install、start、restart 会直接打印 daemon 自己给出的原因，作业每 10 秒重试一次，原因消除后自己起来（`cafe daemon uninstall` 可停止重试）。Linux 上请在该用户的真实登录里运行：用 `su` 或 `sudo -u` 切过来的，先 `export XDG_RUNTIME_DIR=/run/user/$(id -u)`；完全没有用户会话的，用 `sudo loginctl enable-linger <用户名>`。详见 [`docs/specs/v2-3-discovery-autostart.md`](../specs/v2-3-discovery-autostart.md)。

### 备份数据库

对话记录以 SQLite（`cafe.db`）为准。`sessions/` 下的 JSONL 是单向导出，可用于阅读和搜索日志。[存储决策](../adr/0003-threads-in-jsonl-metadata-in-sqlite.md)

在要备份的机器上运行 `cafe daemon backup`（写到 `<CAFE_HOME>/backups/<版本>-<时间>.db`；用 `--to /path/to/cafe-backup.db` 指定文件）。命令对本机 `cafe.db` 取一致快照，包含快照时已经提交到 SQLite 预写日志（WAL）的数据，daemon 可以继续运行。不要只复制运行中的 `cafe.db`：副本可能正常打开，却缺少最近写入的数据。请在 Home 之外或其 `backups` 下的已有目录选择一个新文件名。macOS 和 Linux 的目标文件系统须支持私有文件权限和硬链接。副本可独立打开。附件、配置、Connector 状态及密钥仍是 Home 下的独立文件。[备份细节](../superpowers/specs/2026-12-12-cafe-online-backup-design.md)

### 升级与回退

同一协议的升级用 `cafe update apply --file <release.tgz>`（或 `--version <x>` 从 npm 下载）：由 daemon 原地更新自己。daemon 一边照常服务，一边把版本暂存到 `~/.cafe/releases/<版本>` 并检查（`--sha256` 校验和、文件与协议、能否打开本机数据库、能否在当前 Node 上运行）；然后排空进行中的 Order、停掉 agent、把数据库复制到 `~/.cafe/backups/<版本>-pre-update`，在同一个进程里换成新版本：launchd、systemd 和自启动任务看到的还是同一个 daemon，任务定义不会被改写。新版本先试运行：能服务后成为 `current`（它之前的版本就是 `cafe update rollback` 回到的版本）；一分钟内起不来，就自己换回原来的版本——如果它已把 schema 推进到旧版本打不开、且还没连上网络，会先恢复那份副本。schema 只向前走：每次 daemon 启动都会把数据库迁到所在版本的 schema。`cafe update status` 显示各版本和进行中的更新；`cafe update rollback` 经 daemon 回到上一个版本，daemon 没在运行时离线切换（`--restore` 还会放回当前版本之前的数据库副本，之后写入的内容会丢失）。更新、`connector install` 和 `connector remove` 在同一 Cafe Home 共用 `maintenance-lock.db`。[原地更新设计](../superpowers/specs/2026-12-21-cafe-in-place-handover-design.md) · [跨协议升级与恢复](#跨协议升级)

升级和回退只操作本机的 daemon：用 `CAFE_HOME` 选择 Home。它们需要该 Home 的本机 operator key，所以 `CAFE_DAEMON` 指向别的机器时会被拒绝。第一次更新之前的版本就是本机安装的 cafe（npm 或检出）：daemon 停止时 `cafe update rollback` 会回到它并启动它。

### 路由

路由主要看 Barista 的描述；`router.learn` 只是辅助：最近在类似问题上婉拒过的 Barista 会排到后面，但不会被排除，也不会盖过描述更匹配的 Barista。`cafe stats` 查看每个 Barista 最近 7 天回答、婉拒的次数和常婉拒的话题。详见 [`docs/specs/v2-1-routing-hints.md`](../specs/v2-1-routing-hints.md)。

## 验证与排障

用 `cafe --version` 核对 PATH 上的 CLI 版本，用 `cafe status` 核对当前 Home 对应的运行端版本。涉及版本差异时查看相应的发布文档。

```bash
cafe doctor               # daemon、身份、extension、skill、router、root 逐项检查，并给下一条命令
cafe daemon status
cafe agents               # 应该能看到自己的 Barista（address、role、status）
open http://127.0.0.1:4777/
```

“装了 extension，但 Web UI 里没有 Agent”按这个顺序查：

1. `cafe extension status`：pi 的 settings 里有没有 cafe 条目、omp 是否 link 成功；
2. 宿主要重启才会重新加载扩展；`cafe daemon status` 看 Daemon 是否在跑；
3. 确认当前目录有可解析的 `.cafe`；还没有时用 `cafe init` 创建；
4. `cafe doctor` 会把以上结果和下一步一起打印出来。

“有个 Agent，但哪个终端里都找不到它”：`cafe agents` 显示 `claude·bg`（Agents 页显示「后台会话」）的，是在后台运行的 Claude Code 会话（`claude --bg`）。接回这个会话后退出，或在会话里输入 `/cafe-barista off`。

“刚重启后 `cafe status` 显示 `router: loading`”：LLM 路由在后台加载（通常不到一秒，偶尔几十秒）；这期间 Web、Agents 和 CLI 都能用，这时提的问题会等路由加载完再分派，不会失败。

“`cafe daemon start` 说端口已被占用”：另一个 cafe daemon（或别的程序）占着主端口（4777）或 TLS 端口（4778）。同一台机器上的第二个 Daemon 要单独设置 `port` 和 `security.tls.port`（例如 `cafe config set security.tls.port 4788`），报错会写明是哪一个。

只有端口上确实没有服务在听时，命令才会自动启动 daemon。如果检查因为别的原因失败（典型是沙箱屏蔽了 localhost，比如 Codex 的只读模式），会直接说明连不上 daemon，而不是再启动一个。

需要 daemon 的命令（`cafe ask`、`cafe agents`、编辑器里的 cafe 扩展）在 daemon 没运行时会顺手启动它，并在 stderr 说明；但在 `cafe daemon stop` 之后不会：它们会说 daemon 已停止，并提示 `cafe daemon start`。停机也会阻止服务管理器中已排队的启动，下次登录仍保持停止。用 `cafe daemon start` 或 `restart` 恢复。主动运行 `cafe barista start` 或打开 `cafe web` 也会恢复 daemon。

`cafe daemon start`、`stop`、`restart` 和 `status` 只管理**当前 `CAFE_HOME`** 的 daemon，忽略继承的 `CAFE_DAEMON` 和 `CAFE_TOKEN`。`cafe status`、`cafe ask` 等普通请求仍遵循这两个变量。若测试时也要隔离普通请求，可以用 `env -u CAFE_DAEMON -u CAFE_TOKEN CAFE_HOME=/path/to/test-home cafe …`。停止前会核对进程属于当前 Home。

执行 `cafe config set port <空闲端口>` 后，未指定地址的本机 CLI 命令继续使用当前监听。`cafe status` 显示待生效设置，`cafe daemon restart` 应用新端口。若 `config.yml` 里的端口无效，`start` 和 `restart` 会提示如何修复，并保留当前 daemon；已确认归属的 daemon 仍可查看或停止。只读命令不再在空的 `CAFE_HOME` 里生成 `config.yml`，只有 `cafe daemon start`（或 `cafe config set`）才会。加 `--json` 时，所有错误（包括命令拼错）都在 stdout 输出一个 JSON 对象（`{"error","message","next"?,"suggestions"?}`，`next` 是下一步），退出码 1。

`GET /api/health` 还返回 `startedAt` 和分清口径的指标（整表的事件权威计数 `eventAuthority` 已移到 `GET /api/metrics`，鉴权为 loopback 或 daemon token，避免 100 ms 存活探测去跑全表）：`*SinceStart` 是本次启动以来的累计，重启归零（`eventsSinceStart`、`appendBytesSinceStart`、`metaWritesSinceStart`、`metaBytesSinceStart`）；`*Total` 是库里的总量（`threadsTotal`、`indexedEventsTotal`）；`last*` 是最近一次操作的耗时（`lastSnapshotMs`、`lastSearchMs`）；`subscribedThreads` 是当前的 thread 订阅数。

网络页的**测试连接**会说出具体原因（连接被拒、找不到主机、超时、token 不一致、证书问题），不再只说 "fetch failed"；保存一个中心节点连不上的地址时会明确提示，其他机器继续用上一个能连上的地址。如果这台机器连到中心节点的链路正常，即使中心节点直连不到它的地址，也会显示「在线」，并写明连不上的是哪个地址（只影响中心节点离线时的直连）。TLS 网络里地址显示为 `wss://…`，开启 TLS 之前记下的明文地址不再使用。

日志：`~/.cafe/daemon.log`（带时间戳，上限 16 MB，保留一份 `daemon.log.1`）、`~/.cafe/daemon.stdout.log`（启动阶段的原始输出）、`~/.cafe/logs/barista-*.log`。Thread 的只读镜像在 `~/.cafe/sessions/<date>/<threadId>.jsonl`。

`POST /api/baristas` 只接受 `pi` / `omp` / `codex` / `claude`，不再接受任意可执行文件与 argv。

## 跨协议升级

> 下文以本指南所在源码版本为准。使用 npm 安装时，请对照已安装版本的发布文档。

本文对应的源码使用协议 12。同一个网络里的机器运行同一个 cafe 版本：协议不同的连接一律被拒绝（另一台机器、CLI、Web 页面，或加载了旧扩展的 agent 会话），同一协议内不做任何能力协商。Daemon 启动时会把数据库迁到 schema 15。用邀请加入中心节点的机器运行中心节点的版本，并自己跟上：升级整个网络，就是升级中心节点。

1. **按需备份中心节点的 Home**：`cafe daemon backup`（写到 `<CAFE_HOME>/backups/<版本>-<时间>.db`，不会覆盖已有文件；`--to <文件>` 可换位置）。其余机器在更新自己之前会先复制自己的数据库。
2. **升级中心节点**：安装新版本（`npm install -g @blrbiran/cafe`，或在检出里 `git pull && npm ci`），然后在它的终端里运行任意 `cafe` 命令。CLI 运行已安装的文件，所以它遇到的第一个旧 daemon 会被重启到新版本（stderr 会说明），然后继续执行。脚本、`--json` 或 agent 的 shell 会得到 `protocol_mismatch`，`next` 为 `… cafe daemon restart`。如果重启后的 daemon 仍是旧协议，说明这个 Home 的自启动任务运行的是另一份安装：从你想让它运行的 cafe 执行 `cafe daemon install`。
3. **其余每台机器自己跟上**（通过加密网络加入）。它的 daemon 重新连上中心节点时，会通过已认证的连接（网络的 CA、固定的中心节点身份，加上本机自己的证书）取得中心节点正在运行的版本，并原地更新自己（见「升级与回退」）：中心节点协议变了就立即更新，否则等到本机没有 agent 在工作时再更新。在那台机器上 `cafe daemon status` 会说明它在做什么；`cafe update follow` 立即执行，也会重试在那里失败过的版本。之后这台机器上的每个 `cafe`、它的自启动任务和终端里的 pi/omp 会话都运行中心节点的版本。明文网络里则需要在每台机器上手动安装同一版本。
4. **已打开的会话**：Pi 和 Claude Code 会话、`cafe serve`、`cafe barista run` 会在空闲时自己加载新版本，对话保留。oh-my-pi 不能重新加载扩展，需要**重启**；用 cafe 0.3.0 或更早版本打开的会话也要重启一次（被拒的会话会说明这一点，`cafe daemon status` 也会列出）。重启 Connector，刷新 Web 页面。

还停在协议 9 或更早版本的机器还不会自己跟上：在它上面手动安装一次新版本即可。不支持 Windows。

`cafe update apply --file <tgz>` / `--version <x>` 只在本机安装*同一协议*的版本（见「升级与回退」），不会跨协议。

### 跨协议升级后的恢复

`cafe update rollback` 切换前会检查上一个版本能否打开数据库。降级不会撤销数据库迁移：如果更新已把 schema 推进到上一个版本打不开的程度，先停 daemon，再执行 `cafe update rollback --restore`，它会放回更新前的副本（之后写入的内容会丢失）；否则向前修复。如果旧版本是被 npm 覆盖的，请在装回旧版本之前执行它：它会放回数据库副本，并告诉你要装哪个版本。失败过或被回退的版本，在中心节点换成别的版本、或有人执行 `cafe update follow` 之前，不会再被自动跟随。即使本机安装的 cafe 比回退到的版本新，回退在重启后也仍然有效；重新安装别的版本、follow 或 apply 会结束它。[原地更新设计](../superpowers/specs/2026-12-21-cafe-in-place-handover-design.md) · [协议 7 设计记录](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v18-design.md)
