import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initPersonalSourceFixture } from "./test-support/source-fixtures.mjs";
import {
  assertTrustedPersonalSource,
  personalRepository,
  resolvePersonalBuildBranch,
  resolvePersonalDiffBase,
} from "./trusted-source.mjs";

test("source admission requires upstream ancestry and both committed personal product identities", (t) => {
  assert.equal(personalRepository, "yinaoxiong/paseo");
  const cwd = mkdtempSync(path.join(os.tmpdir(), "paseo-admission-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const { git, official, personal } = initPersonalSourceFixture(cwd);
  const tree = git("rev-parse", personal + "^{tree}");
  const missingLineage = git("commit-tree", tree, "-m", "no upstream ancestry");
  const upstreamOnly = git("commit-tree", git("mktree"), "-p", official, "-m", "upstream only");
  assert.doesNotThrow(() => assertTrustedPersonalSource(personal, cwd));
  for (const rejected of [missingLineage, upstreamOnly, "f".repeat(40)])
    assert.throws(() => assertTrustedPersonalSource(rejected, cwd));
  assert.throws(() => assertTrustedPersonalSource("personal/stable", cwd), /Invalid personal/);
  git("commit", "--quiet", "--allow-empty", "-m", "next reviewed source");
  for (const absent of [undefined, "0".repeat(40), "f".repeat(40), missingLineage])
    assert.equal(resolvePersonalDiffBase(absent, cwd), official);
  assert.equal(resolvePersonalDiffBase(personal, cwd), personal);

  const android = path.join(cwd, "packages/app/app.config.js");
  const desktop = path.join(cwd, "packages/desktop/electron-builder.personal.cjs");
  const originalApp = readFileSync(android, "utf8");
  const originalDesktop = readFileSync(desktop, "utf8");
  for (const [file, config, expected] of [
    [
      android,
      originalApp.replace("package: variant.packageId", "package: variants.production.packageId"),
      /Android package identity/,
    ],
    [
      desktop,
      originalDesktop + "\nmodule.exports.publish[0].publishAutoUpdate = true;\n",
      /desktop identity/,
    ],
    [
      desktop,
      originalDesktop.replace("paseoPersonalBuild: true", "paseoPersonalBuild: false"),
      /desktop identity/,
    ],
  ]) {
    writeFileSync(file, config);
    git("add", ".");
    git("commit", "--quiet", "-m", "effective identity config changed");
    assert.throws(() => assertTrustedPersonalSource(git("rev-parse", "HEAD"), cwd), expected);
    git("reset", "--hard", personal);
  }
  writeFileSync(
    desktop,
    'module.exports = { owner: "yinaoxiong", repo: "paseo", publishAutoUpdate: true };\n',
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "reenabled updates");
  assert.throws(
    () => assertTrustedPersonalSource(git("rev-parse", "HEAD"), cwd),
    /desktop identity or update isolation/,
  );
  git("reset", "--hard", personal);
  writeFileSync(
    path.join(cwd, "packages/app/app.config.js"),
    'module.exports = { packageId: "sh.paseo" };\n',
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "official Android identity");
  assert.throws(
    () => assertTrustedPersonalSource(git("rev-parse", "HEAD"), cwd),
    /Personal Android package identity/,
  );
});

test("personal build branch resolution restricts publication to personal/stable", () => {
  assert.throws(
    () =>
      resolvePersonalBuildBranch({
        ref: "refs/heads/main",
        eventName: "workflow_dispatch",
      }),
    /Unapproved build branch/,
  );
  assert.throws(
    () =>
      resolvePersonalBuildBranch({
        ref: "refs/heads/personal/stable",
        eventName: "push",
      }),
    /manual dispatch/,
  );
  assert.equal(
    resolvePersonalBuildBranch({
      ref: "refs/heads/personal/stable",
      eventName: "workflow_dispatch",
    }),
    "personal/stable",
  );
});
