import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const scriptTestFiles = Object.freeze([
  "scripts/personal/history-audit.test.mjs",
  "scripts/personal/source-admission.test.mjs",
  "scripts/personal/verify-private-wiring.test.mjs",
  "scripts/personal/npm-distribution.test.mjs",
  "scripts/personal/cloud-scripts.test.mjs",
]);

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = spawnSync(
    process.execPath,
    ["--test", "--test-concurrency=1", ...scriptTestFiles],
    {
      cwd: repoRoot,
      stdio: "inherit",
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
