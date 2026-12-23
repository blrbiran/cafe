# 连接多台机器

[项目首页](../../README_zh.md) · [English](network.md)

在哪台机器上发出第一份邀请（`cafe host invite`），哪台就成为中心节点（Root Daemon）：命令会把角色存进 `config.yml`，必要时重启本机 daemon，并在第一行说明。已经加入别人网络的机器不会因此变成第二个中心节点，命令会告诉你去哪台机器上发邀请。脚本化部署也可以直接用 `cafe daemon start --root`（daemon 已在运行时会重启成中心节点）。每台机器先安装一次同一版本（之后通过加密网络加入的机器会自己跟上中心节点），再按[地址与访问](#地址与访问)登记。局域网发现不能替代登记所需的凭证。「连不上中心节点」表示本机有预期连接的中心节点，当前连接未建立。`cafe init` 配置当前目录的 agent 身份，不会把本机设为中心节点。

主监听端口默认是 4777，TLS 端口默认是 4778。由发起方的 daemon 按规则或配置的模型选择 agent。中心节点同步名册并转发跨机器的 Order。中心节点离线时，本机仍可接单，能够互通的机器可以直连。中心节点恢复后会补齐记录。详见[传输与恢复相关的架构决策](../adr)。

## 在笔记本上向工作站提问

**机器 A** 是提问用的笔记本。**机器 B** 是工作站，运行中心节点和答题 agent，也存放要问的仓库。

两台机器都用新的 Cafe Home（Cafe Home 是 cafe 存放状态的目录：`~/.cafe`，或 `CAFE_HOME` 指定的路径）。两台都安装同一个 Cafe（`npm install -g @blrbiran/cafe`），确认 `cafe --version` 打印的版本相同且不低于 0.2.0：版本不同的机器连不上，下面的一次性邀请需要 0.2.0。

<!-- until-published -->
> **0.2.0 还没发布到 npm。** 在那之前，`npm install -g @blrbiran/cafe` 装到的是 0.1.5，走不通本指南：请在两台机器上都从源码安装（[CONTRIBUTING_zh.md](../../CONTRIBUTING_zh.md)）。
<!-- /until-published -->

### 机器 B · 启动中心节点和 agent

登录 Codex CLI 后，在还没有 `.cafe` 文件的待提问仓库中执行下面的命令。

```bash
cafe init --yes --name project-agent --description "回答这个项目的问题"
cafe daemon start
cafe barista start --agent codex
cafe root show
cafe host invite --name laptop
```

看到 `registered as` 再继续。第一次邀请会先说明本机成为了中心节点。邀请会打印可直接执行的 `cafe connect` 命令，含共享 token、一次性邀请码和 CA 指纹。通过私下渠道把命令交给 A。命令里固定了 B 的 CA 指纹；如果传递渠道可能被人改动，就把 B 上 `cafe root show` 显示的指纹念给 A 那边的人，让对方在运行前核对和命令里的一致。选 A 能访问的 B 地址。邀请通常使用 B 的 TLS 端口（默认 4778）。如果改用 B 的主地址（默认端口 4777），A 还需要能访问 TLS 端口。

### 机器 A · 连接、提问并追问

执行 B 打印的 `cafe connect` 命令。A 以前用没用过 cafe 都可以：A 保留自己的身份和历史，正在运行的 daemon 由命令自动重启并接入网络。**加入后，A 以前的对话会和今后的对话一样，在 B 上可见**；不想公开的话，用一个单独的 Home 加入（在命令前加 `CAFE_HOME=<空目录>`）。A 加入 B 的网络后运行 B 的 cafe 版本：B 升级到新版本后，A 会自己跟上（立即执行用 `cafe update follow`；[跨协议升级](operations_zh.md#跨协议升级)）。

```bash
cafe daemon start      # 命令提示需要时才运行
cafe daemon status
cafe agents
```

确认 `cafe daemon status` 中的 `root:` 一行显示 `(online)`，且 `cafe agents` 已列出工作站的 agent。看到提示后粘贴该 agent 的完整地址。

```bash
printf 'Workstation agent address: '
read -r ADDRESS
cafe ask --to "$ADDRESS" "这个项目的测试放在哪？"
```

第一次回复应指出工作站仓库里的测试路径。复制首次提问输出中 `thread` 后的 ID，再按提示粘贴。

```bash
printf 'Thread ID: '
read -r THREAD_ID
cafe ask --thread "$THREAD_ID" "哪个测试覆盖了追问流程？"
```

追问应显示同一个 Thread ID，并送到 B 上刚才回答的 agent。

## 地址与访问

- Daemon 只接受属于本机的 `Host` 头（`localhost`、`127.0.0.1`、本机 host 名、`advertise` 或其 IP）。被 DNS rebinding 骗进本机的页面会被拒绝，连静态文件也不给。
- 带外部 `Origin` 的请求不能写。写请求只有在 `Origin` 与本次请求到达时的 scheme、主机、端口完全一致时才放行——同一主机名换个端口或 scheme 也会被拒。Web UI 与 CLI 不受影响；`curl` 不带 `Origin`，照常可用。loopback 仍免 token，远程访问仍需 token。
- `advertise` 可以只写主机（`192.168.1.20`），也可以写 `host:port`；已经带端口时不会再拼一遍。`cafe root set` 与 `cafe connect` 会先校验再写盘（`POST /api/root` 同样拒绝畸形地址），所以停着的 daemon 不会被写进一个它解析不了的地址。
- **移除已经不用的机器。** 在中心节点的 Network 页打开该离线机器的卡片，点「移除」，或执行 `cafe host forget <host>`。这台机器和其 agent 会从网络列表移除，对话记录保留。在 TLS 网络（默认）里，这台机器的证书会同时作废：它的 cafe 无法再接入网络，其他机器也会断开与它的连接。它仍知道网络 token，可以打开中心节点的网页和 API；如有必要，同时更换 token。已移除的机器列在中心节点 Network 页的「已移除的机器」里（也可用 `cafe host removed` 查看）。要让其中一台回来，在中心节点本机的这个列表里点「邀请回来」，或运行 `cafe host invite --replace <host>`，再在那台机器上运行它打印的 `cafe connect … --invite <code>`（机器以前登记过也会真正兑换新邀请）。在此之前，被移除机器上的 `cafe status`、`cafe doctor` 和 `cafe root test` 会说明中心节点拒绝了它，以及要运行什么。明文网络里，被移除的机器只要还有 token，连上来就会重新出现。[移除机器的设计](../specs/v4-8-forget-host.md) · [吊销](../superpowers/specs/2026-12-18-cafe-host-revocation-design.md)
- 子机 `advertise` 从 Root 不可达（Docker/NAT）时不再污染直连：Root 只广播验证过的地址，用 `cafe host address`（或 Network 页「改地址」）可以固定一个可用地址。手工固定的地址要等可达性探测成功才会下发给其它子机；`cafe host address <host> --clear` 会回退到 Root 最后验证过的地址。
- **机器叫什么。** 机器用自己的主机名加入。`cafe host invite --name <名字>` 会再给它一个显示名，写地址时也能用。如果中心节点已有同名机器：没用过的机器改叫 `<主机名>-2`；已经有对话或团队的机器不能改名，中心节点会拒绝并说明怎么办。被移除的机器用任何一份新邀请都能回来；`--replace <host>` 用于重装后的机器接替原来的位置，或密钥丢失的机器。
- **通过 TLS 登记机器。** 在中心节点运行 `cafe root show` 查看可达地址和 CA 指纹，`cafe host invite` 生成一次性邀请码，`cafe config get token` 查看共享 token。在要加入的机器上，把这些值填入 `cafe connect <host:port> --token <token> --invite <code> --ca-fingerprint <pin>`，正在运行的 daemon 会自动重启并接入网络，否则用 `cafe daemon start` 启动。用 `cafe daemon status` 确认连接。daemon 之间默认使用 TLS。如果 SSH 隧道只把中心节点的 TLS 监听映射到另一个端口，`cafe connect` 的地址填隧道端的 `host:port`，省略协议前缀。证书续期、自定义地址和排障见 [TLS 指南](../specs/v4-6-tls.md)。

## 从别的设备访问 Web

**从另一台设备打开 Web**（同一网络里的笔记本或手机）：用**加密地址** `https://<这台机器的地址>:4778/`（TLS 端口提供同一套 Web；`cafe daemon status` 的 `web:` 行会打印它，Web 设置 →「加密访问」列出所有地址）。第一次打开前，让那台设备信任 cafe 的证书：在设置里点「下载 cafe 证书」（或 `http://<地址>:4777/ca.crt`），装成受信任的根证书（macOS、iOS、Windows、Android、Firefox 的步骤都在那个面板里），并**在 cafe 那台机器的终端里用 `cafe root show` 核对指纹**，不要只看下载它的那个页面。信任它之后，持有 cafe CA 私钥的人可以冒充任何 https 网站给这台设备；不再用 cafe 时把它删掉。页面会要一次 token——粘贴 `cafe config get token` 的输出——之后保存在那个浏览器里（设置 →「在此浏览器忘记 token」）；链接 `…/#token=<token>` 可以免输入（`#` 后面的部分不会发到服务器，页面打开后会从地址栏去掉）。token 只放在 `Authorization: Bearer` 请求头里。**在那台设备上以你的身份操作：** 在 cafe 机器上运行 `cafe web --link`，在手机或笔记本上打开打印出来的链接（5 分钟内只能用一次，也带着 token）。页面会先问你是否关联；关联后，那个浏览器和终端一样能回答、取消和停止你的对话（也能取消或停止那台机器上的任何任务，包括 agent 发起的），「我的」页会列出它们。设备丢了？`cafe web --unlink-all` 会解除所有已关联的浏览器；每个浏览器也可以在 设置 →「这个浏览器」里自己取消关联。关联按地址区分（`127.0.0.1`、`localhost` 和 https 地址各算一个），明文 HTTP 上不能关联。明文的 `http://<地址>:4777/` 仍然能用，但会显示「未加密」提示，并给出一个带上 token 跳到加密地址的链接。还没加入网络的机器不提供证书（它在用临时证书）。见 [`docs/specs/v4-9-lan-https.md`](../specs/v4-9-lan-https.md)。

## 改名与别名

改名和别名（不影响路由键和历史；见 [ADR-0007](../adr/0007-display-names-and-aliases.md)）：

```bash
cafe host rename mac-mini-2         # 本机 Host 的展示名（热更新）
cafe host alias old-mac-mini        # 用户别名：优先展示，可删除
cafe host unalias old-mac-mini      # 删除用户别名（自动保留的旧名字仍可路由）
cafe agent rename billing@mac-mini billing-owner   # Agent 展示名，Address 不变
cafe agent alias billing@mac-mini invoices         # 用户别名（alias-first 展示）
cafe agent unalias billing@mac-mini invoices
cafe daemon rename ssh1 ssh1-docker # Root 上改另一台 Daemon 的展示名
cafe host address ssh1 192.0.2.10:4777   # 仅 Root：固定其他机器访问这台机器用的地址
cafe host address ssh1 --clear             # 清除固定的地址
cafe host forget ssh9                      # 仅 Root：移除一台离线机器和它的 Agent（Network 页「移除」）
cafe host removed                          # 仅 Root：列出已从 TLS 网络移除的机器，以及如何邀请回来
```

内部 `host`、`agentId` 和 Address 不变，旧 Thread/统计继续有效。改名不再把旧名字放进展示候选：旧名进入 `legacyAliases` 只用于路由；`aliases` 是用户显式添加的别名，展示优先级是 `alias → displayName → 稳定名`。Web 会把两类都显示为 chip，只有用户别名有删除按钮。
