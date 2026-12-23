#!/usr/bin/env node
// Build the publishable npm package into ./release (docs/specs/v2-7-publishing.md).
//
//   npm run release:build            # builds web + bundles, writes release/
//   npm pack ./release               # inspect the tarball
//   npm publish ./release            # done by the user
//
// Node does not strip types under node_modules, so the package ships JS bundles:
//   bin/cafe.js            warning filter, then imports dist/cli.js
//   dist/cli.js            cli + daemon + protocol (npm deps inlined)
//   dist/pi-extension.js   pi / oh-my-pi extension (host packages stay external)
//   dist/proc/guard.mjs    worker guard, copied as is
//   dist/readonly-runtime-probe.mjs  isolated read-only preflight
//   dist/pi-models-worker.mjs        the thread that loads pi's SDK for model routing
//   web/                   built web UI
//   skills/cafe/           the cafe skill
//   claude-plugin/         the cafe Claude Code plugin (a mod), installed by `cafe claude install`
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { PROTOCOL_VERSION } from "../packages/protocol/src/version.ts";
import { releaseTreeIdentity } from "../packages/daemon/src/release/artifact.ts";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
// Round 171 (#27): `--out <dir>` builds elsewhere (a hub building the release it serves); `--build-id`
// stamps `<version>+<id8>` so two builds of one version are two releases (a publish never stamps).
const out = resolve(arg("--out") ?? join(root, "release"));
const buildId = process.argv.includes("--build-id");
const rootPkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const NAME = process.env.CAFE_PACKAGE_NAME ?? "@blrbiran/cafe";
const repository = "https://github.com/blrbiran/cafe";

const skipWeb = process.argv.includes("--skip-web");
if (skipWeb && !existsSync(join(root, "packages/web/dist/index.html"))) throw new Error("packages/web/dist is missing; run npm run build:web");

rmSync(out, { recursive: true, force: true });
mkdirSync(join(out, "dist", "proc"), { recursive: true });
// The web is built straight into the release (Round 171 review N2): never into packages/web/dist, which
// a running daemon of this checkout may be serving. --skip-web copies the existing build instead.
if (skipWeb) cpSync(join(root, "packages/web/dist"), join(out, "web"), { recursive: true });
else execFileSync("npm", ["run", "build", "--workspace", "@cafe/web", "--", "--outDir", join(out, "web"), "--emptyOutDir"], { cwd: root, stdio: ["ignore", "ignore", "inherit"] });

// Optional native add-ons of `ws`; it works without them.
const optionalNative = ["bufferutil", "utf-8-validate"];
const common = {
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: false,
  legalComments: "none",
  logLevel: "warning",
  // Bundled CommonJS deps (ws, multicast-dns) call require(); give ESM output one.
  banner: { js: 'import { createRequire as __cafeCreateRequire } from "node:module"; const require = __cafeCreateRequire(import.meta.url);' },
};

await build({
  ...common,
  entryPoints: [join(root, "packages/cli/src/main.ts")],
  outfile: join(out, "dist/cli.js"),
  // Only needed when router.model is set; loaded lazily from the optional dependency.
  external: [...optionalNative, "@earendil-works/pi-coding-agent"],
});

// Round 171 (#27): the launcher the release's bin/cafe.js runs first (a Home's newer healthy release wins).
await build({
  ...common,
  entryPoints: [join(root, "packages/cli/src/launch.ts")],
  outfile: join(out, "dist/launch.js"),
  banner: undefined,
});

await build({
  ...common,
  entryPoints: [join(root, "packages/pi-extension/src/cafe.ts")],
  outfile: join(out, "dist/pi-extension.js"),
  // Provided by pi / oh-my-pi when they load the extension.
  external: [...optionalNative, "@earendil-works/*", "typebox"],
});

cpSync(join(root, "packages/daemon/src/proc/guard.mjs"), join(out, "dist/proc/guard.mjs"));
cpSync(join(root, "scripts/readonly-runtime-probe.mjs"), join(out, "dist/readonly-runtime-probe.mjs"));
cpSync(join(root, "packages/daemon/src/pi-models-worker.mjs"), join(out, "dist/pi-models-worker.mjs"));
// The connector SDK ships with the CLI so `cafe connector install` can resolve `@cafe/connector`
// for a connector installed from a published cafe (#28). It lives at connector/ (npm refuses to pack
// node_modules); `linkSdkPackages` finds it next to dist/. esbuild inlines runtime
// protocol subpaths (including the SSE decoder), so the SDK needs no workspace package.
const connectorDir = join(out, "connector");
mkdirSync(connectorDir, { recursive: true });
for (const [from, to] of [["index.ts", "index.js"], ["mock.ts", "mock.js"], ["discord-core.ts", "discord.js"], ["discordjs.ts", "discordjs.js"]]) {
  await build({
    ...common,
    entryPoints: [join(root, "packages/connector/src", from)],
    outfile: join(connectorDir, to),
    external: ["node:*", "discord.js"],
  });
}
mkdirSync(join(connectorDir, "discord"), { recursive: true });
// The shipped connector runs the bundled JS, not the source .ts.
const discordManifest = JSON.parse(readFileSync(join(root, "packages/connector/discord/cafe-connector.json"), "utf8"));
discordManifest.entry = "./index.js";
writeFileSync(join(connectorDir, "discord/cafe-connector.json"), JSON.stringify(discordManifest, null, 2) + "\n");
writeFileSync(
  join(connectorDir, "discord/index.js"),
  'import { createDiscordConnector } from "@cafe/connector/discord";\nimport { isEntryPoint } from "@cafe/connector/mock";\nconst main = createDiscordConnector();\nexport default main;\nif (isEntryPoint(import.meta.url)) main.run().catch((err) => { process.stderr.write(`discord connector: ${err?.message ?? err}\\n`); process.exitCode = 1; });\n',
);
writeFileSync(
  join(connectorDir, "package.json"),
  JSON.stringify(
    {
      name: "@cafe/connector",
      version: rootPkg.version,
      type: "module",
      exports: {
        ".": "./index.js",
        "./sdk": "./index.js",
        "./client": "./index.js",
        "./state": "./index.js",
        "./mock": "./mock.js",
        "./discord": "./discord.js",
      },
    },
    null,
    2,
  ) + "\n",
);
cpSync(join(root, "skills/cafe"), join(out, "skills/cafe"), { recursive: true });
for (const part of [".claude-plugin/plugin.json", "hooks"]) cpSync(join(root, "claude-plugin", part), join(out, "claude-plugin", part), { recursive: true });
// The source READMEs work on any branch or tag. npm renders them outside the Git tree,
// so resolve repository links to the matching release tag without bundling the guides.
const docsRef = `v${encodeURIComponent(rootPkg.version)}`;
for (const file of ["README.md", "README_zh.md"]) {
  const source = join(root, file);
  if (!existsSync(source)) continue;
  // A note that holds only until this version is on npm (`<!-- until-published -->`) never ships in it.
  const text = readFileSync(source, "utf8").replace(/<!-- until-published -->[\s\S]*?<!-- \/until-published -->\n*/g, "").replace(/\]\((?![#/])(?:\.\/)?([^():\s]+)\)/g, (_link, target) => {
    const tree = target.split("#", 1)[0].endsWith("/") ? "tree" : "blob";
    return `](${repository}/${tree}/${docsRef}/${target})`;
  });
  writeFileSync(join(out, file), text);
}
if (existsSync(join(root, "LICENSE"))) cpSync(join(root, "LICENSE"), join(out, "LICENSE"));

mkdirSync(join(out, "bin"));
cpSync(join(root, "packages/cli/bin/node-check.mjs"), join(out, "bin/node-check.mjs"));
// Round 162: the Codex session hook (plain Node; starts bin/cafe.js beside it).
cpSync(join(root, "packages/cli/bin/codex-hook.mjs"), join(out, "bin/codex-hook.mjs"));
writeFileSync(
  join(out, "bin/cafe.js"),
  `#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { checkNode } from "./node-check.mjs";
checkNode();
// Silence node:sqlite's ExperimentalWarning; keep other warnings.
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name !== "ExperimentalWarning") console.warn(w);
});
// Round 171 (#27): this Home's newer, healthy release runs instead (a child that followed its hub).
const { launchTarget } = await import("../dist/launch.js");
const target = launchTarget(fileURLToPath(import.meta.url));
if (target) await import(target);
else await import("../dist/cli.js");
`,
  { mode: 0o755 },
);

const piVersion = JSON.parse(readFileSync(join(root, "packages/pi-extension/package.json"), "utf8")).devDependencies["@earendil-works/pi-coding-agent"];
const pkg = {
  name: NAME,
  version: rootPkg.version,
  description: "cafe: a DNS-like network of coding agents — ask a question, the right agent answers",
  type: "module",
  bin: { cafe: "bin/cafe.js" },
  files: ["bin", "dist", "connector", "web", "skills", "claude-plugin", "README.md", ...(existsSync(join(root, "README_zh.md")) ? ["README_zh.md"] : []), ...(existsSync(join(root, "LICENSE")) ? ["LICENSE"] : [])],
  engines: rootPkg.engines,
  // Model-based routing (router.model) only; rules routing works without it.
  optionalDependencies: { "@earendil-works/pi-coding-agent": `^${piVersion}` },
  pi: { extensions: ["./dist/pi-extension.js"] },
  repository: { type: "git", url: `git+${repository}.git` },
  ...(rootPkg.license ? { license: rootPkg.license } : {}),
  keywords: ["agents", "pi", "claude-code", "codex", "multi-agent", "routing"],
  publishConfig: { access: "public" },
  // Round 171 (#27, the cross-version contract): the protocol this release speaks, read by an older
  // launcher and updater without running it. Round 172 (A2): `handover: 1` — its launcher honours a
  // handover's trial record and its `daemon run` the trial (spec 2026-12-21 in-place handover §3.10).
  cafe: { protocol: PROTOCOL_VERSION, handover: 1 },
};
writeFileSync(join(out, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
if (buildId) {
  pkg.version = `${rootPkg.version}+${releaseTreeIdentity(out).slice(0, 8)}`;
  writeFileSync(join(out, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
}
console.log(`${out} ready: ${pkg.name}@${pkg.version}`);
