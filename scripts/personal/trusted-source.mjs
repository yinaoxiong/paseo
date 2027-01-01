import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

export { personalApplicationInputPaths } from "./application-input-paths.mjs";

export const personalRepository = "yinaoxiong/paseo";

// The pinned upstream version starts the admitted lineage. Product identity
// is checked from the selected commit so a plain upstream tree cannot publish.
export const officialPersonalBase = "c5fe6c9d1b3555a069217630cb24a47bd1f29877";
const root = fileURLToPath(new URL("../../", import.meta.url));

export function resolvePersonalBuildBranch(context) {
  const { ref, eventName, buildScope, sourceSha, workflowSha } = context;
  if (eventName !== "workflow_dispatch") throw new Error("Personal builds require manual dispatch");
  if (buildScope === "android-delivery-only" && sourceSha !== workflowSha)
    throw new Error("Delivery must build its exact approved workflow source");
  if (ref === "refs/heads/personal/stable") return "personal/stable";
  throw new Error("Unapproved build branch");
}

export function assertTrustedPersonalSource(sha, cwd = root) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? "")) throw new Error("Invalid personal source SHA");
  execFileSync("git", ["merge-base", "--is-ancestor", officialPersonalBase, sha], {
    cwd,
    stdio: "pipe",
  });
  assertPersonalIdentity(sha, cwd);
}

// Review these executable configuration inputs when their behavior changes.
// Admission works from committed bytes before installing any checkout dependencies.
const reviewedIdentityFiles = {
  "packages/app/app.config.js": "b6b30ead8d417fa40932b1d4d1923de01b6647cb09720813193d48e11ea53902",
  "packages/desktop/electron-builder.personal.cjs":
    "4ee3e4b253dae6a89feb711bc05f39a43ebe3eb5313aa79e74e3c2a0a8f90da3",
};

function reviewedConfig(sha, cwd, file, description) {
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const entry = git("ls-tree", sha, "--", file).toString("utf8");
  if (!entry.startsWith("100644 blob ") && !entry.startsWith("100755 blob "))
    throw new Error(description + ": expected a regular committed file");
  const bytes = git("show", sha + ":" + file);
  if (createHash("sha256").update(bytes).digest("hex") !== reviewedIdentityFiles[file])
    throw new Error(description + ": configuration needs identity review");
  return bytes.toString("utf8");
}

function assertPersonalIdentity(sha, cwd) {
  const appError = "Personal Android package identity is missing";
  const app = reviewedConfig(sha, cwd, "packages/app/app.config.js", appError);
  const appImports = {
    "node:fs": { existsSync: () => false },
    "node:path": path.posix,
    "./package.json": { version: "0.0.0" },
    "./native-release-version": { getPersonalNativeReleaseVersion: () => ({}) },
    "./react-profiling": { shipsAndroidReactProfiling: () => false },
  };
  const appModule = {};
  // Execute only the reviewed config. Its plugin imports are inert and it sees the
  // personal build variant without reading secrets, the worktree or its dependencies.
  runInNewContext(
    app,
    {
      module: appModule,
      require: (name) => appImports[name],
      __dirname: "/packages/app",
      process: { env: { APP_VARIANT: "personal", PASEO_PERSONAL_REVISION: "1" } },
    },
    { timeout: 1000 },
  );
  const personalConfig =
    typeof appModule.exports === "function"
      ? appModule.exports({ config: { version: "0.23.2" } })
      : appModule.exports;
  if (personalConfig?.android?.package !== "sh.paseo.personal") throw new Error(appError);

  const desktopError = "Personal desktop identity or update isolation is missing";
  const desktop = reviewedConfig(
    sha,
    cwd,
    "packages/desktop/electron-builder.personal.cjs",
    desktopError,
  );
  const desktopModule = {};
  runInNewContext(
    desktop,
    {
      module: desktopModule,
      require: (name) => {
        if (name !== "node:path") throw new Error("Unexpected desktop configuration import");
        return path.posix;
      },
      __dirname: "/packages/desktop",
    },
    { timeout: 1000 },
  );
  const publish = desktopModule.exports?.publish;
  const target = publish?.[0];
  if (
    !Array.isArray(publish) ||
    publish.length !== 1 ||
    target?.provider !== "github" ||
    target.owner !== "yinaoxiong" ||
    target.repo !== "paseo" ||
    target.publishAutoUpdate !== false ||
    desktopModule.exports?.extraMetadata?.paseoPersonalBuild !== true
  )
    throw new Error(desktopError);
}

export function resolvePersonalDiffBase(supplied, cwd = root) {
  assertTrustedPersonalSource(
    execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim(),
    cwd,
  );
  if (/^[a-f0-9]{40}$/.test(supplied ?? "") && !/^0+$/.test(supplied)) {
    const object = spawnSync("git", ["cat-file", "-e", `${supplied}^{commit}`], { cwd });
    if (object.error) throw object.error;
    if (object.status === 0) {
      const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", supplied, "HEAD"], {
        cwd,
      });
      if (ancestor.error) throw ancestor.error;
      if (ancestor.status === 0) return supplied;
      if (ancestor.status !== 1) throw new Error("Cannot inspect personal diff ancestry");
    }
  }
  return officialPersonalBase;
}
