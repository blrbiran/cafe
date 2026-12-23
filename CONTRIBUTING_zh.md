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

### 发布

发布由 `.github/workflows/release.yml` 完成，不需要任何人执行 `npm publish`。

1. 在发布提交里：设置版本号（`npm version <x.y.z> --no-git-tag-version`），写好 `docs/releases/v<x.y.z>.md`，并删除所有 `<!-- until-published -->` 标记之间的说明（用 `git grep -n until-published` 查找）。这些说明标出 `main` 已有、npm 还没有的内容，不会进入发布包。
2. 合并到 `main`，然后推送 tag：`git tag v<x.y.z> && git push origin v<x.y.z>`。包内 README 的链接指向这个 tag。
3. 如果 tag 与版本号不符、不在 `main` 上，或者还留有上述说明，工作流会拒绝发布。通过后，它运行 CI 的全部检查和 `npm run gate:release`：打包、安装并冒烟测试，分别使用全新的 Home 和由上一个 npm 版本创建的 Home。
4. 批准 `npm` 环境：打开该次运行，点 **Review deployments**，勾选 `npm`，再点 **Approve and deploy**。上传的就是刚才测试过的那个包，并附带来源证明。
5. 工作流随后从 npm 重新下载这个包，确认与测试过的包一致，在全新的机器上安装并冒烟测试，再用 `docs/releases/v<x.y.z>.md` 创建 GitHub Release。如果 npm 较慢或缺少 runner，重跑失败的任务即可，不用新 tag。

在 Actions 页面点 **Run workflow** 可以演练整个过程，但不会上传，也不会创建 GitHub Release。`main` 上的文档只描述 `main`，不会同时描述两个版本，但不必每轮都发布：平时把说明写进 `docs/releases/next.md`，做到一定程度并稳定之后，由维护者决定何时发版。

所有者需要做一次的设置：

- GitHub 的 Settings → Environments：新建 `npm`，在 *Required reviewers* 里加上自己。没有审批人时，工作流拒绝发布。
- npmjs.com 上 `@blrbiran/cafe` 的 Settings → Trusted publisher：选择 GitHub Actions，仓库 `blrbiran/cafe`，工作流 `release.yml`，环境 `npm`，并允许 `npm publish`。不需要令牌。

## 包结构

| 包 | 作用 |
|---|---|
| `packages/protocol` | 线协议类型与 zod schema、`Peer`（请求/响应/通知）、`CafeClient`（agent 侧客户端）、`.cafe` 查找 |
| `packages/daemon` | Daemon/Root、Registry、Router（rules / LLM）、Store、HTTP+WS 服务器、headless Barista supervisor |
| `packages/cli` | `cafe` 命令；`src/bridge/` 是 Codex / Claude Code Barista 的桥接，`src/agent-hosts.ts` 是 `cafe skill install` 为 agent 宿主做的配置 |
| `packages/pi-extension` | pi 扩展：让 pi 成为 Barista（TUI 或 headless），并提供 `cafe_ask` 等工具 |
| `packages/web` | web UI（React 19 + Vite + Tailwind v4），构建后由 Daemon 托管 |
| `skills/cafe` | 给 Claude Code / Codex / pi 用的 skill |
