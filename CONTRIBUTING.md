# Contributing to Cafe

[Project home](README.md) · [中文](CONTRIBUTING_zh.md)

## Open an issue or pull request

Use [GitHub Issues](https://github.com/blrbiran/cafe/issues) for bugs and proposals. For a bug, include the smallest failing command sequence, expected and actual results, CLI and daemon versions, and the agent runtime or network topology when relevant. Redact credentials and private project details. Follow the [Code of Conduct](CODE_OF_CONDUCT.md). Use the [security policy](SECURITY.md) for sensitive reports.

A pull request should describe the change and list the checks you ran. For changes to the Pages homepage, serve `docs/` with `python3 -m http.server 8000 --bind 127.0.0.1 --directory docs` from the repository root. Check the page at desktop and mobile widths, follow the changed links, and run `git diff --check`.

## Development

Use Node.js 22.19+ and npm. Install the dependencies, then run `npm run cafe -- --help` to check the CLI in this checkout. The browser UI has a separate build.

```bash
npm install
npm run typecheck
npm run test:changed         # Tier 1, after each change: only the tests related to the diff from
                             #   the merge base with main (import graph; untracked files count)
npm test -- tests/x.test.ts  # an explicit file list: also a light run
npm test                     # Tier 2, once before merging: the full vitest suite (multi-daemon
                             #   end-to-end tests, fake baristas, fake LLM). Two groups: "in-process"
                             #   (up to half the cores), then "process" (spawns the CLI/pi/TLS tools;
                             #   up to 4 workers); each gets half the idle cores at the current load
                             #   (at least 2), printed at the start. A full run waits for any other
                             #   heavy test job (lock file in the temp dir), then reruns each failing
                             #   file alone up to 2 times: one that passes is reported as intermittent
                             #   and appended to tests/.flaky.jsonl; one that keeps failing fails the run.
                             #   The wrapper uses a scratch CAFE_HOME and no CAFE_TOKEN.
                             #   CAFE_TEST_TIME_SCALE=2 enlarges every test timer.
npm run test:stress          # Tier 3, when the diff touches replication/storage: the multi-Host test
                             #   set on the branch and on the merge base, interleaved (--rounds 3);
                             #   fails only on failures the base does not have (--force to run anyway)
npm run gate:release         # Tier 4, before a release: full suite, stress, page gate, routing:eval,
                             #   authority drill, test:release on a fresh Home and on a Home the newest
                             #   npm release made (--upgrade-from published). Docs-only changes
                             #   need no test run.
CAFE_TEST_REAL_RUNTIMES=1 npm test -- tests/readonly-runtime.test.ts tests/self-reload-runtime.test.ts   # also run the installed pi/omp (test:release does)
npm run build:web            # build the web UI → packages/web/dist
npm run perf:tls             # TLS cost vs plaintext on one scratch daemon (report, not a gate)

npm link --workspace @cafe/cli    # optional: put `cafe` on PATH
cafe daemon start --root
cafe barista start --dir ~/code/some-repo
cafe ask "who knows about this?"
open http://127.0.0.1:4777/
```

### Release

`.github/workflows/release.yml` publishes; nobody runs `npm publish`.

1. In the release commit: set the version (`npm version <x.y.z> --no-git-tag-version`), write `docs/releases/v<x.y.z>.md`, and delete every note between `<!-- until-published -->` markers (`git grep -n until-published`). Those notes mark what `main` has and npm does not yet; the package never ships them.
2. Merge it to `main`, then push the tag: `git tag v<x.y.z> && git push origin v<x.y.z>`. The packaged README links to that tag.
3. The workflow refuses a tag that does not match, is not on `main` or still has those notes. It runs the CI gate and `npm run gate:release`, which packs, installs and smoke-tests the package on a fresh Home and on a Home the newest npm release made.
4. Approve the `npm` environment: open the run, **Review deployments**, tick `npm`, **Approve and deploy**. The tarball that was tested is uploaded, with provenance.
5. The workflow then downloads the package from npm, checks that it is the tested one, installs and smoke-tests it on a clean machine, and creates the GitHub Release from `docs/releases/v<x.y.z>.md`. If npm was slow or a runner was missing, rerun the failed jobs; no new tag is needed.

**Run workflow** on the Actions page rehearses it: everything except the upload and the GitHub Release. The docs on `main` describe `main`, never two versions at once. Not every round is released: collect the notes in `docs/releases/next.md`, and the maintainer decides when enough has been done and proven stable.

One-time setup, by the owner:

- GitHub, Settings → Environments: create `npm`, add yourself under *Required reviewers*. Without a reviewer the workflow refuses to publish.
- npmjs.com, package `@blrbiran/cafe` → Settings → Trusted publisher: GitHub Actions, repository `blrbiran/cafe`, workflow `release.yml`, environment `npm`, and allow `npm publish`. No token is needed.

### Upgrade an existing source install

The Daemon is a long-running process: `npm run build:web` does **not** switch a running Daemon to new code. Update the files, then restart it:

```bash
git pull
node --version                  # use Node.js 22.19 or later
npm install
npm run build:web
npm link --workspace @cafe/cli
cafe daemon restart             # required: builds do not reload the daemon
cafe extension install --agent pi
cafe extension install --agent omp   # optional; omp install is an alias of omp plugin install
cafe daemon status              # version should now match package.json
cafe status                     # daemon / router / pending config in one screen
cafe doctor
```

Changing the Node version (or moving the repo) invalidates the absolute paths recorded by `cafe daemon install`, `cafe skill install` and `cafe claude install`; run them again. In a container or behind NAT, set `advertise` to an address the Root can reach. Running pi / omp sessions keep their old extension until the host restarts.

## Package layout

| Package | Purpose |
|---|---|
| `packages/protocol` | Wire types and zod schemas, `Peer` (request/response/notification), `CafeClient` (agent-side client), `.cafe` discovery |
| `packages/daemon` | Daemon/Root, Registry, Router (rules / LLM), Store, HTTP+WS server, headless Barista supervisor |
| `packages/cli` | The `cafe` command; `src/bridge/` bridges Codex / Claude Code Baristas, `src/agent-hosts.ts` is what `cafe skill install` sets up for agent hosts |
| `packages/pi-extension` | pi extension: makes pi a Barista (TUI or headless) and provides `cafe_ask` and friends |
| `packages/web` | Web UI (React 19 + Vite + Tailwind v4), served by the Daemon after build |
| `skills/cafe` | Skill for Claude Code / Codex / pi |
