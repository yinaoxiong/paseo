import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertApkUnsigned,
  assertArm64OnlyEntries,
  parseAndroidArgs,
  parseBadging,
  stripReleaseDebugSigning,
} from "./build-android-cloud.mjs";
import { isMachOBinary, parseDesktopArgs, prunePtyArchitectures } from "./build-desktop-cloud.mjs";
import { personalVersion } from "./build-info.mjs";
import { resolveNpmRegistry } from "./environment-preferences.mjs";
import { writeArtifactManifest } from "./manifest.mjs";
import { repoRoot } from "./repo-paths.mjs";
import { scoopManifestUpdate } from "./scoop-pr.mjs";
import { validateNpm } from "./validate-npm.mjs";
import { atomicJson, portAvailable, processIdentity } from "./verification-resources.mjs";
import { verificationStartLine } from "./verification-start.mjs";
import { windowsArtifactConfig, windowsArtifactNames } from "./windows-artifacts.mjs";

const require = createRequire(import.meta.url);
const ts = require("typescript");

function collectRelativeModuleRefs(filePath, sourceText) {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const refs = [];
  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      if (/^\.\.?\//.test(node.moduleSpecifier.text)) refs.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      if (/^\.\.?\//.test(node.arguments[0].text)) refs.push(node.arguments[0].text);
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      node.arguments &&
      node.arguments.length >= 2 &&
      ts.isStringLiteral(node.arguments[0]) &&
      node.arguments[1].getText(sf).trim() === "import.meta.url"
    ) {
      if (/^\.\.?\//.test(node.arguments[0].text)) refs.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return refs;
}

test("all retained scripts/personal/*.mjs have complete relative import closure and zero legacy Docker refs", () => {
  const personalDir = path.join(repoRoot, "scripts/personal");
  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".mjs")) files.push(full);
    }
  }
  walk(personalDir);
  assert.ok(files.length > 0);
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    for (const target of collectRelativeModuleRefs(file, src)) {
      if (target.endsWith("/")) continue;
      const resolved = path.resolve(path.dirname(file), target);
      assert.ok(
        existsSync(resolved),
        `Broken relative import in ${path.relative(repoRoot, file)}: ${target}`,
      );
    }
    if (path.basename(file) !== "cloud-scripts.test.mjs") {
      assert.doesNotMatch(src, /local-environment\.mjs/, `Legacy Docker import in ${file}`);
      assert.doesNotMatch(src, /environment-python\.py/, `Legacy Python helper in ${file}`);
      assert.doesNotMatch(src, /playwright-cache\.mjs/, `Legacy Playwright cache in ${file}`);
    }
  }
});

test("runtime npm validation and support modules load cleanly without Docker helpers", () => {
  assert.equal(typeof validateNpm, "function");
  assert.equal(typeof atomicJson, "function");
  assert.equal(typeof portAvailable, "function");
  assert.equal(typeof processIdentity, "function");
  assert.equal(verificationStartLine, "PASEO_VERIFICATION_START");
  assert.equal(
    resolveNpmRegistry({ PASEO_NPM_REGISTRY: "official" }, () => ""),
    "https://registry.npmjs.org/",
  );
  const childPath = fileURLToPath(new URL("./verification-child.mjs", import.meta.url));
  assert.ok(existsSync(childPath));
});

test("build-android-cloud aligns badging with real app.config.js, strips debug signing, and verifies unsigned APKs", () => {
  const src = readFileSync(path.join(repoRoot, "scripts/personal/build-android-cloud.mjs"), "utf8");
  assert.doesNotMatch(src, /\/workspaces\//);
  assert.doesNotMatch(src, /export PATH=\/usr\/local\/bin/);
  assert.equal(existsSync(path.join(repoRoot, "scripts/personal/android-build-script.mjs")), false);

  const appConfigFactory = require("../../packages/app/app.config.js");
  for (const rev of [2, 5]) {
    const prevVariant = process.env.APP_VARIANT;
    const prevRev = process.env.PASEO_PERSONAL_REVISION;
    process.env.APP_VARIANT = "personal";
    process.env.PASEO_PERSONAL_REVISION = String(rev);
    let config;
    try {
      config = appConfigFactory({ config: { version: "0.23.2" } });
    } finally {
      if (prevVariant === undefined) delete process.env.APP_VARIANT;
      else process.env.APP_VARIANT = prevVariant;
      if (prevRev === undefined) delete process.env.PASEO_PERSONAL_REVISION;
      else process.env.PASEO_PERSONAL_REVISION = prevRev;
    }
    const info = personalVersion("0.23.2-personal.2", rev);
    assert.equal(config.android.package, "sh.paseo.personal");
    assert.equal(config.version, info.appVersion);
    assert.equal(config.android.versionCode, info.androidVersionCode);
    const parsed = parseBadging(
      `package: name='${config.android.package}' versionCode='${config.android.versionCode}' versionName='${config.version}'`,
    );
    assert.equal(parsed.versionName, info.appVersion);
    assert.equal(parsed.versionCode, info.androidVersionCode);
  }

  const templateGradle = execFileSync(
    "tar",
    [
      "-xOzf",
      path.join(repoRoot, "node_modules/expo/template.tgz"),
      "package/android/app/build.gradle",
    ],
    { encoding: "utf8" },
  );
  const cleaned = stripReleaseDebugSigning(templateGradle);
  assert.match(cleaned, /debug\s*\{\s*signingConfig signingConfigs\.debug/s);
  const releaseSection = cleaned.slice(cleaned.indexOf("release {"));
  assert.doesNotMatch(releaseSection.slice(0, releaseSection.indexOf("}")), /\bsigningConfig\b/);

  for (const errLine of ["Missing META-INF/MANIFEST.MF", "No JAR signatures"]) {
    assert.doesNotThrow(() =>
      assertApkUnsigned("apksigner", "unsigned.apk", () => ({
        status: 1,
        signal: null,
        stdout: "",
        stderr: `DOES NOT VERIFY\nERROR: ${errLine}\n`,
      })),
    );
  }
  assert.throws(
    () =>
      assertApkUnsigned("apksigner", "partial.apk", () => ({
        status: 1,
        signal: null,
        stdout: "",
        stderr: "DOES NOT VERIFY\nERROR: classes.dex entry not signed\n",
      })),
    /Unexpected apksigner error/,
  );
  assert.throws(
    () =>
      assertApkUnsigned("apksigner", "mixed.apk", () => ({
        status: 1,
        signal: null,
        stdout: "",
        stderr:
          "DOES NOT VERIFY\nERROR: Missing META-INF/MANIFEST.MF\nERROR: ZIP central directory corrupt\n",
      })),
    /Unexpected apksigner error/,
  );
  assert.throws(
    () =>
      assertApkUnsigned("apksigner", "signed.apk", () => ({
        status: 0,
        signal: null,
        stdout: "Verified",
        stderr: "",
      })),
    /valid signature/,
  );
  assert.throws(
    () =>
      assertApkUnsigned("apksigner", "corrupt.apk", () => ({
        status: 2,
        signal: null,
        stdout: "",
        stderr: "Failed to load APK",
      })),
    /exit status 1/,
  );
  assert.throws(
    () =>
      assertApkUnsigned("apksigner", "killed.apk", () => ({
        status: null,
        signal: "SIGKILL",
        stdout: "",
        stderr: "",
      })),
    /terminated by signal/,
  );

  assert.doesNotThrow(() =>
    assertArm64OnlyEntries(["AndroidManifest.xml", "lib/arm64-v8a/libhermes.so"]),
  );
  assert.throws(
    () => assertArm64OnlyEntries(["lib/arm64-v8a/a.so", "lib/x86_64/a.so"]),
    /arm64-v8a only/,
  );
  assert.throws(
    () => parseAndroidArgs(["build", "--revision", "2", "--output-dir", repoRoot]),
    /outside the repository/,
  );
});

test("build-desktop-cloud manifest finalization produces a single .sha256 without EEXIST", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "paseo-mac-manifest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tarName = "Paseo-0.23.2+personal.2-macos-arm64-adhoc.tar.gz";
  const tarPath = path.join(dir, tarName);
  writeFileSync(tarPath, "fixture-macos-archive\n");
  const manifest = await writeArtifactManifest(
    dir,
    "macos-arm64-adhoc",
    { schemaVersion: 1, version: "0.23.2+personal.2", signature: "apple-adhoc" },
    [tarPath],
    { codesignVerified: true },
  );
  assert.equal(manifest.assets.length, 1);
  assert.equal(manifest.assets[0].name, tarName);
  assert.ok(existsSync(`${tarPath}.sha256`));
  assert.equal(existsSync(`${tarPath}.sha256.sha256`), false);
  assert.equal(
    readFileSync(`${tarPath}.sha256`, "utf8"),
    `${manifest.assets[0].sha256}  ${tarName}\n`,
  );

  assert.throws(
    () => parseDesktopArgs(["--platform", "windows", "--revision", "2", "--output-dir", repoRoot]),
    /outside the repository/,
  );
  assert.deepEqual(windowsArtifactNames("0.23.2+personal.2"), {
    installer: "Paseo-Setup-0.23.2+personal.2-windows-x64.exe",
    zip: "Paseo-0.23.2+personal.2-windows-x64.zip",
  });
  assert.equal(
    windowsArtifactConfig("0.23.2+personal.2").nsis.artifactName,
    "Paseo-Setup-0.23.2+personal.2-windows-x64.exe",
  );
  assert.equal(typeof isMachOBinary, "function");
  assert.equal(typeof prunePtyArchitectures, "function");
});

test("scoop-pr targets yinaoxiong/paseo and refuses downgrades", () => {
  const current = {
    version: "0.23.2+personal.1",
    homepage: "https://github.com/yinaoxiong/paseo",
    architecture: {
      "64bit": {
        url: "https://github.com/yinaoxiong/paseo/releases/download/personal%2Fv0.23.2-r1/Paseo-0.23.2+personal.1-windows-x64.zip",
        hash: "a".repeat(64),
      },
    },
  };
  const updated = scoopManifestUpdate(
    current,
    { version: "0.23.2+personal.2", tag: "personal/v0.23.2-r2" },
    { name: "Paseo-0.23.2+personal.2-windows-x64.zip", sha256: "b".repeat(64) },
  );
  assert.equal(updated.changed, true);
  assert.equal(updated.manifest.version, "0.23.2+personal.2");
  assert.equal(
    updated.manifest.architecture["64bit"].url,
    "https://github.com/yinaoxiong/paseo/releases/download/personal%2Fv0.23.2-r2/Paseo-0.23.2+personal.2-windows-x64.zip",
  );
  assert.throws(
    () =>
      scoopManifestUpdate(
        updated.manifest,
        { version: "0.23.2+personal.1", tag: "personal/v0.23.2-r1" },
        { name: "Paseo-0.23.2+personal.1-windows-x64.zip", sha256: "a".repeat(64) },
      ),
    /downgrade refused/i,
  );

  const legacyCurrent = {
    version: "0.23.2+personal.2",
    homepage: "https://github.com/yinaoxiong/paseo-private",
    architecture: {
      "64bit": {
        url: "https://github.com/yinaoxiong/paseo-private/releases/download/personal%2Fv0.23.2-r2/Paseo-0.23.2+personal.2-windows-x64.zip",
        hash: "b".repeat(64),
      },
    },
    notes: [
      "Private release: use bin/Install-Paseo.ps1 from the personal bucket repository to download with GitHub CLI before Scoop installation/update.",
      "Close Paseo before updates.",
    ],
  };
  const migrated = scoopManifestUpdate(
    legacyCurrent,
    { version: "0.23.3+personal.1", tag: "personal/v0.23.3-r1" },
    { name: "Paseo-0.23.3+personal.1-windows-x64.zip", sha256: "c".repeat(64) },
  );
  assert.equal(migrated.changed, true);
  assert.equal(migrated.manifest.homepage, "https://github.com/yinaoxiong/paseo");
  assert.equal(
    migrated.manifest.architecture["64bit"].url,
    "https://github.com/yinaoxiong/paseo/releases/download/personal%2Fv0.23.3-r1/Paseo-0.23.3+personal.1-windows-x64.zip",
  );
  assert.deepEqual(migrated.manifest.notes, ["Close Paseo before updates."]);

  assert.throws(
    () =>
      scoopManifestUpdate(
        { ...legacyCurrent, homepage: "https://github.com/other/paseo" },
        { version: "0.23.3+personal.1", tag: "personal/v0.23.3-r1" },
        { name: "Paseo-0.23.3+personal.1-windows-x64.zip", sha256: "c".repeat(64) },
      ),
    /Unexpected Scoop homepage/,
  );
});
