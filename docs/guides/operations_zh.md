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

**哪些配置会热生效**：`router.model`、`root` 会通过 `/api/reload` 应用到运行中的 Daemon；`mode`、`host`、`port`、`advertise`、`retention`、`discovery` 需要重启。`cafe config set` 会直接告诉你属于哪种（`applied` 或 `saved; restart required: cafe daemon restart`）；`cafe config diff` 列出文件与运行值的全部差异，`cafe config apply` 应用热更新项，`cafe daemon restart` 应用其余项。`cafe status` 一屏显示 daemon、router、root、流量、pending 配置和下一条命令。

`cafe root set <addr>` 和 `cafe config set <k> <v>` 会同时更新文件；`cafe root set` 还会更新正在运行的连接。容器或 NAT 里的 Daemon 要把 `advertise` 设成 Root 能访问的地址，否则 Root 不会记录一个不可达的回连地址。

同一局域网内，没配 `root` 的 Daemon 会通过 mDNS 找到 Root，`cafe root discover` 可手动查看。明文网络上只找到一个时会自动连（token 仍需手动设置）。加密网络（默认）上中心节点只接受登记过的机器，所以 Daemon 只在日志里说明怎么加入：在中心节点上运行 `cafe host invite`，再在本机运行它打印的 `cafe connect` 命令。`cafe daemon install` 让 Daemon 开机自启、崩溃后自动重启（macOS launchd / Linux systemd --user），`cafe daemon uninstall` 撤销。`cafe daemon install --root` 同时把本机设为 Root，和 `cafe daemon start --root` 一样：角色先存进 `config.yml`，即使自启动没装上也保留；安装失败只撤掉它自己写的服务定义。如果 launchd 里这个作业被禁用了（`launchctl disable`），`cafe daemon install` 会重新启用并说明；`cafe daemon start` 不会替你启用。作业下的 daemon 起不来时（比如端口被占），install、start、restart 会直接打印 daemon 自己给出的原因，作业每 10 秒重试一次，原因消除后自己起来（`cafe daemon uninstall` 可停止重试）。Linux 上请在该用户的真实登录里运行：用 `su` 或 `sudo -u` 切过来的，先 `export XDG_RUNTIME_DIR=/run/user/$(id -u)`；完全没有用户会话的，用 `sudo loginctl enable-linger <用户名>`。详见 [`docs/specs/v2-3-discovery-autostart.md`](../specs/v2-3-discovery-autostart.md)。

### 备份数据库

对话记录以 SQLite（`cafe.db`）为准。`sessions/` 下的 JSONL 是单向导出，可用于阅读和搜索日志。[存储决策](../adr/0003-threads-in-jsonl-metadata-in-sqlite.md)

在要备份的机器上运行 `cafe daemon backup`（写到 `<CAFE_HOME>/backups/<版本>-<时间>.db`；用 `--to /path/to/cafe-backup.db` 指定文件）。命令对本机 `cafe.db` 取一致快照，包含快照时已经提交到 SQLite 预写日志（WAL）的数据，daemon 可以继续运行。不要只复制运行中的 `cafe.db`：副本可能正常打开，却缺少最近写入的数据。请在 Home 之外或其 `backups` 下的已有目录选择一个新文件名。macOS 和 Linux 的目标文件系统须支持私有文件权限和硬链接。副本可独立打开。附件、配置、Connector 状态及密钥仍是 Home 下的独立文件。[备份细节](../superpowers/specs/2026-12-12-cafe-online-backup-design.md)

### 升级与回退

同一协议代的受控升级可用 `cafe update apply --file <release.tgz>`。升级器会先排空并停 daemon，备份本机数据库，再启动新版本。新版本健康检查失败时，若旧版本能打开数据库就自动换回；若新版本已把 schema 推进到旧版本读不了的程度，不会自动恢复任何数据：新版本保持为当前版本，报告里写明升级前备份的位置。schema 只向前走：每次 daemon 启动都会把数据库迁到所在版本的 schema。如果使用本地 tarball，传入 `--sha256` 校验；省略时，升级器会提示未校验 SHA-256。`update apply`、`update rollback`、`connector install` 和 `connector remove` 在同一 Cafe Home 共用 `maintenance-lock.db`。遗留的 `update.lock` 会报 `legacy_update_lock`；确认所有维护进程都退出后，才移除这个标记。[升级器说明](../specs/v4-2-update-rollback.md) · [跨协议升级与恢复](#跨协议升级)

升级和回退只操作本机：用 `CAFE_HOME` 选择要维护的 Home，使用其配置中的固定端口。`CAFE_DAEMON` 若指向另一个地址，命令会拒绝执行。遇到 `update_writer_unconfirmed` 时，先核对该 Home 的运行进程及服务作业，确认是否仍有旧进程，再重试；不要通过改目标地址绕过检查。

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

需要 daemon 的命令（`cafe ask`、`cafe agents`、编辑器里的 cafe 扩展）在 daemon 没运行时会顺手启动它，并在 stderr 说明；但在 `cafe daemon stop` 之后不会：它们会说 daemon 已停止，并提示 `cafe daemon start`。停止状态一直保持，直到人再次启动 cafe（`cafe daemon start` / `restart`、`cafe barista start`、`cafe web`），或装了自启动时下次登录。`cafe daemon stop` / `restart` 只会操作**当前 `CAFE_HOME`** 的 daemon：daemon 在 `/api/health` 里报告自己 home 的标识，属于别的 home 的 daemon（或没有 `config.yml` 的 `CAFE_HOME`）会被拒绝，而不是被关掉。只读命令不再在空的 `CAFE_HOME` 里生成 `config.yml`，只有 `cafe daemon start`（或 `cafe config set`）才会。加 `--json` 时，所有错误（包括命令拼错）都在 stdout 输出一个 JSON 对象（`{"error","message","next"?,"suggestions"?}`，`next` 是下一步），退出码 1。

`GET /api/health` 还返回 `startedAt` 和分清口径的指标（整表的事件权威计数 `eventAuthority` 已移到 `GET /api/metrics`，鉴权为 loopback 或 daemon token，避免 100 ms 存活探测去跑全表）：`*SinceStart` 是本次启动以来的累计，重启归零（`eventsSinceStart`、`appendBytesSinceStart`、`metaWritesSinceStart`、`metaBytesSinceStart`）；`*Total` 是库里的总量（`threadsTotal`、`indexedEventsTotal`）；`last*` 是最近一次操作的耗时（`lastSnapshotMs`、`lastSearchMs`）；`subscribedThreads` 是当前的 thread 订阅数。

网络页的**测试连接**会说出具体原因（连接被拒、找不到主机、超时、token 不一致、证书问题），不再只说 "fetch failed"；保存一个中心节点连不上的地址时会明确提示，其他机器继续用上一个能连上的地址。如果这台机器连到中心节点的链路正常，即使中心节点直连不到它的地址，也会显示「在线」，并写明连不上的是哪个地址（只影响中心节点离线时的直连）。TLS 网络里地址显示为 `wss://…`，开启 TLS 之前记下的明文地址不再使用。

日志：`~/.cafe/daemon.log`（带时间戳，上限 16 MB，保留一份 `daemon.log.1`）、`~/.cafe/daemon.stdout.log`（启动阶段的原始输出）、`~/.cafe/logs/barista-*.log`。Thread 的只读镜像在 `~/.cafe/sessions/<date>/<threadId>.jsonl`。

`POST /api/baristas` 只接受 `pi` / `omp` / `codex` / `claude`，不再接受任意可执行文件与 argv。

## 跨协议升级

> 下文以本指南所在源码版本为准。使用 npm 安装时，请对照已安装版本的发布文档。

本文对应的源码使用协议 10。同一个网络里的机器运行同一个 cafe 版本：协议不同的连接一律被拒绝（另一台机器、CLI、Web 页面，或加载了旧扩展的 agent 会话），同一协议内不做任何能力协商。Daemon 启动时会把数据库迁到 schema 14。用邀请加入中心节点的机器运行中心节点的版本：升级整个网络，就是先升级中心节点，再在其余每台机器上执行一条命令。

1. **备份每个 Home**：`cafe daemon backup`（写到 `<CAFE_HOME>/backups/<版本>-<时间>.db`，不会覆盖已有文件；用 `--to <文件>` 指定别的位置）。Daemon 可以继续运行。
2. **升级中心节点**：安装新版本（`npm install -g @blrbiran/cafe`，或在源码检出里 `git pull && npm ci`），然后在它的终端里随便敲一条 `cafe` 命令。CLI 直接运行安装好的文件，遇到还在跑旧版本的 daemon 时会用新版本重启它（在 stderr 说明）并继续执行；脚本、`--json` 和 agent 的 shell 则收到 `protocol_mismatch`，`next` 是 `cafe daemon restart`。重启后仍是旧协议，说明本 Home 的自启动任务跑的是另一份安装：在想用的那份 cafe 里执行 `cafe daemon install`。
3. **在其余每台机器上**（通过加密网络加入）：`cafe update follow`。它通过已认证的连接（网络的 CA、固定的中心节点身份，加上本机自己的证书）取得中心节点正在运行的版本，再由升级器排空进行中的工作、备份数据库、切换到这个版本、启动并做健康检查；新版本起不来时，如果上一个版本还能打开数据库，就换回去。中心节点的 `cafe doctor` 会列出还在跑别的版本的机器，并给出这一步。之后这台机器上的每个 `cafe`、它的自启动任务和终端里的 pi/omp 会话都运行中心节点的版本。通过 ssh 执行时，请在 tmux 或 `nohup` 下运行，避免连接断开导致中途停止。明文网络里则需要在那台机器上手动安装同一版本。
4. **重启**使用 Cafe 的 Pi、oh-my-pi 和 Claude Code 会话（它们加载的是旧扩展），重启 Connector，刷新 Web 标签页。`cafe daemon status` 会显示 schema 和已连接的机器。

还停在协议 9 或更早版本的机器还没有 `cafe update follow`：在它上面手动安装一次新版本即可。不支持 Windows。

`cafe update apply --file <tgz>` / `--version <x>` 只在本机安装*同一协议*的版本（见「升级与回退」），不会跨协议。

### 跨协议升级后的恢复

`cafe update rollback` 切换二进制前会检查数据库兼容性。旧版程序无法反向迁移数据库。新版接收写入之前，可以停机，把经过验证的升级前数据库恢复到同一 Home，并保留原有 operator key。新版接收写入之后，应向前修复以保留新数据。每个版本最多打开自己的 schema，升级器会拒绝换回打不开当前数据库的旧版本，而不会启动一个无法运行的版本（上限同为 14 的版本之间仍可回退）。[升级器规格](../specs/v4-2-update-rollback.md) · [协议 7 设计记录](../superpowers/specs/2026-12-10-cafe-architecture-master-plan-v18-design.md)
