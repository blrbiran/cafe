# 参与贡献

[项目首页](README_zh.md) · [English](CONTRIBUTING.md)

## 提交 issue 或 pull request

请在 [GitHub Issues](https://github.com/blrbiran/cafe/issues) 报告问题或提建议。报告 bug 时附上最少复现命令、预期和实际结果、CLI 与 daemon 版本。问题涉及 agent 或跨机连接时，也请附上运行时和机器分工。粘贴输出前删掉令牌及私有仓库信息。请遵守[行为准则](CODE_OF_CONDUCT.md)。安全问题按[安全报告说明](SECURITY.md)处理。

提交 pull request 时写清改动和实际执行的校验。改动 Pages 首页时，从仓库根目录运行 `python3 -m http.server 8000 --bind 127.0.0.1 --directory docs`，检查桌面和手机宽度，打开改动涉及的链接，并运行 `git diff --check`。

## 开发

需要 Node.js 22.19 或更新版本与 npm。装好依赖后，运行 `npm run cafe -- --help` 确认当前 checkout 的 CLI 可用。Web 界面需单独构建。

```bash
npm install
npm run typecheck
npm run test:changed         # 第 1 层，每次改动后：只跑和 main 合并基点以来的 diff 相关的测试（按 import 图，含未跟踪文件）
npm test                     # 第 2 层，合并前跑一次：完整 vitest 套件（多 daemon 端到端测试，假 barista、假 LLM）；
                             #   worker 数随负载调整；与其他重型测试任务排队；失败文件单独重跑最多 2 次，
                             #   重跑通过的记为不稳定并追加到 tests/.flaky.jsonl
npm run test:stress          # 第 3 层，diff 涉及复制/存储时：多 Host 测试集在分支和合并基点上交替跑，只报基点没有的失败
npm run gate:release         # 第 4 层，发布前：完整套件、stress、页面门槛、routing:eval、authority drill、test:release（全新 Home 一次，npm 上更早版本建的 Home 升级一次）
npm run build:web            # 构建 web UI → packages/web/dist
npm run perf:tls             # 同一个临时 daemon 上 TLS 与明文的开销对比（只出报告，不当门槛）

npm link --workspace @cafe/cli    # 可选：把 `cafe` 装到 PATH
cafe daemon start --root
cafe barista start --dir ~/code/some-repo
cafe ask "这个问题谁懂？"
open http://127.0.0.1:4777/
```

### 升级已有的源码安装

Daemon 是长进程：`npm run build:web` **不会**让正在运行的 Daemon 切到新代码。更新文件后必须重启：

```bash
git pull
node --version                  # 使用 Node.js 22.19 或更新版本
npm install
npm run build:web
npm link --workspace @cafe/cli
cafe daemon restart             # 必须：构建不会自动重载 daemon
cafe extension install --agent pi
cafe extension install --agent omp   # 可选；omp install 是 omp plugin install 的别名
cafe daemon status              # version 应与 package.json 一致
cafe status                     # 一屏看 daemon / router / pending 配置
cafe doctor
```

换 Node 版本（或移动仓库）后，`cafe daemon install`、`cafe skill install`、`cafe claude install` 记录的绝对路径会失效，需要重跑。容器或 NAT 里要把 `advertise` 设成 Root 能访问的地址。正在运行的 pi / omp 会话要重启宿主才会加载新扩展。

发布由维护者操作。需要改版本号时运行 `npm version <x.y.z>`。如果版本号已经设置，确认 `v<x.y.z>` 指向已审核的发布提交，且该提交包含指南；缺少 tag 时在该提交上创建。运行 `npm run gate:release`：其中 `test:release` 打包、装进临时目录并做无模型冒烟测试，一次在全新 Home 上，一次在 npm 上更早的最新版本建好的 Home 上（这一步要从 npm 下载，需要联网），用户实际做的升级也一并验证。`main` 的 README 描述 `main`，安装的是 npm 上的最新版本，所以哪一轮改了用户看得到的行为，就在那一轮发布；文档不同时描述两个版本。`main` 领先 npm 期间，README、网络指南和站点在 `<!-- until-published -->` 标记之间放一句说明（发布包里不会带上）。要在发布提交本身里、打标签之前删掉所有这类说明：发布包里的 README 链接到该标签下的指南，留在那里的说明会一直说这个版本还没发布（用 `git grep -n until-published` 找）。发布包里的 README 指向该 tag；推送 tag 并确认链接可打开后，再执行 `npm publish ./release`。见 [`docs/specs/v2-7-publishing.md`](docs/specs/v2-7-publishing.md)。

## 包结构

| 包 | 作用 |
|---|---|
| `packages/protocol` | 线协议类型与 zod schema、`Peer`（请求/响应/通知）、`CafeClient`（agent 侧客户端）、`.cafe` 查找 |
| `packages/daemon` | Daemon/Root、Registry、Router（rules / LLM）、Store、HTTP+WS 服务器、headless Barista supervisor |
| `packages/cli` | `cafe` 命令；`src/bridge/` 是 Codex / Claude Code Barista 的桥接，`src/agent-hosts.ts` 是 `cafe skill install` 为 agent 宿主做的配置 |
| `packages/pi-extension` | pi 扩展：让 pi 成为 Barista（TUI 或 headless），并提供 `cafe_ask` 等工具 |
| `packages/web` | web UI（React 19 + Vite + Tailwind v4），构建后由 Daemon 托管 |
| `skills/cafe` | 给 Claude Code / Codex / pi 用的 skill |
