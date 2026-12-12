import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Use one spelling of the workspace root for both relative source files and workspace packages.
const cwd = realpathSync(fileURLToPath(new URL("../", import.meta.url)));
const require = createRequire(import.meta.url);
const tsc = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
for (const config of ["tsconfig.json", "tsconfig.scripts.json", "tsconfig.web-tests.json"]) {
  const result = spawnSync(process.execPath, [tsc, "-p", join(cwd, config)], { cwd, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exitCode = result.status ?? 1;
    break;
  }
}
