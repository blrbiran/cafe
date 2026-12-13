# Cafe homepage and contribution rollout

## Version references

Checked on 2026-12-13. npm `latest` was **0.1.5**. Use [its npm metadata](https://registry.npmjs.org/@blrbiran%2fcafe/0.1.5) and [the documentation at its npm gitHead](https://github.com/blrbiran/cafe/blob/eef4ac92b8666a46b837f9250d9207291a8bc2b3/README.md). The public remote has no tags or GitHub Releases, so the README links to that commit directly.

The reviewed `origin/main` base is [`ec029bbad9fed2580276bf72a79ca24f33a61c81`](https://github.com/blrbiran/cafe/commit/ec029bbad9fed2580276bf72a79ca24f33a61c81). It declares **0.2.0**, and the [source guides](../../README.md#guides) follow the checkout. The laptop/workstation walkthrough uses the newer one-use TLS enrollment.

Before the next npm release, check `npm view @blrbiran/cafe@latest version gitHead --json` and confirm the intended release commit and its docs. Update the Quickstart package pins and version-specific links in both READMEs and the homepage when the published example changes. Build and test the tarball with `npm run test:release`. The packer resolves relative README links against `v<version>`. Put the matching tag on the reviewed commit and open those URLs from an unauthenticated browser before publishing. See the [publishing notes](../specs/v2-7-publishing.md).

## Maintainer setup

1. Serve a local preview from the repository root with `python3 -m http.server 8000 --bind 127.0.0.1 --directory docs`. Open [the local homepage](http://127.0.0.1:8000/) while the preview is running.
2. After merge, set **Settings → Pages → Deploy from a branch** to **main** and **/docs**. Once deployed, open the URL shown by GitHub from a signed-out browser and verify the homepage, stylesheet, icon, Quickstart and contribution links. Set **About → Website** to that exact public URL. Use the verified URL for any README homepage link. [GitHub Pages settings](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)
3. Upload [the 1280 × 640 PNG](../assets/cafe-social.png) under **Settings → Social preview**. [GitHub social preview settings](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/customizing-your-repositorys-social-media-preview)
4. Enable **Private vulnerability reporting** under **Settings → Advanced Security**, then confirm that a signed-in contributor sees **Report a vulnerability**. The setting was disabled at review. [GitHub private reporting settings](https://docs.github.com/en/code-security/how-tos/report-and-fix-vulnerabilities/configure-vulnerability-reporting/configure-for-a-repository)
5. Once Orca Studio has a confirmed public URL, add it to the existing integration sections in the [English agent guide](../guides/agents.md#consult-a-cafe-reviewer-from-orca-studio) and the [Chinese agent guide](../guides/agents_zh.md#从-orca-studio-咨询-cafe-reviewer).
6. Publish the issue drafts after checking for overlapping open work. Pin **Start here** and apply `good first issue` and `documentation` to the two starter issues.

## Verification and sign-off

- npm 0.1.5 completed a single-machine first question and follow-up with the repository's fake Codex app-server. The packed local Web UI responded.
- Source 0.2.0 enrolled a laptop role into a workstation Hub using a real TLS invitation. Both roles ran as separate Cafe Homes on one Mac, with separate ports and loopback transport. The laptop's first question and follow-up used the same Thread ID and reached the same fixture session on the workstation side.
- The homepage rendered from the `/cafe/` project path in Chromium at 1440 and 390 pixels. Keyboard navigation, focus, internal code scrolling and reduced motion were checked. The two sizes passed the automated WCAG checks.
- Physical two-machine acceptance and a signed-in provider reply still need verification. Maintainers own the Pages, GitHub settings, release and issue steps above.

## Draft issue · Start here

Thanks for trying Cafe. Cafe connects the coding agents that work in your repos, so you can ask a question and follow up in the same thread.

- If you are new to Cafe, run the [first-question example](https://github.com/blrbiran/cafe#quick-start) or [快速开始](https://github.com/blrbiran/cafe/blob/main/README_zh.md#快速开始).
- If you already have Cafe running, use `cafe agents` to find an agent address. Try the [laptop and workstation walkthrough](https://github.com/blrbiran/cafe/blob/main/docs/guides/network.md#ask-a-workstation-from-your-laptop) to connect a second machine from matching source builds.
- If something breaks, open a bug report with the smallest steps, CLI and daemon versions, and redacted output. See the [contribution guide](https://github.com/blrbiran/cafe/blob/main/CONTRIBUTING.md) for the development checks.
- To make a first contribution, pick an issue labeled [good first issue](https://github.com/blrbiran/cafe/labels/good%20first%20issue) or propose a small improvement you ran into while trying Cafe.

## Draft issue · Show how to read an agent address

The quick start asks readers to copy a full agent address, but that address can look unfamiliar among the columns of `cafe agents`.

Add a short, labeled `cafe agents` example to the English and Chinese agent guides. Use a fixture or redact private host and project details. Point out the status and the full address, including the instance suffix when shown. Show how to pass that exact address to `cafe ask --to`.

The change is ready when someone with two similarly named agents can tell which address to copy. Verify the example against CLI output and run `git diff --check`.

## Draft issue · Check local links in the public docs

A move or rename can break a link in the bilingual README or guides. Add a small local check for Markdown links between the two READMEs, the contribution guides, and the files in `docs/guides/`.

Use Node's standard library. Resolve each relative target from its source file and report the file and target for missing paths. Leave HTTP and fragment-only links to their existing review checks. Document one command to run it. Show a successful run and the failure output for a deliberately invalid link.
