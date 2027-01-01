import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertArm64OnlyEntries, parseAndroidArgs, parseBadging } from "./build-android-cloud.mjs";
import { isMachOBinary, parseDesktopArgs, prunePtyArchitectures } from "./build-desktop-cloud.mjs";
import { resolveNpmRegistry } from "./environment-preferences.mjs";
import { repoRoot } from "./repo-paths.mjs";
import { scoopManifestUpdate } from "./scoop-pr.mjs";
import { validateNpm } from "./validate-npm.mjs";
import { atomicJson, portAvailable, processIdentity } from "./verification-resources.mjs";
import { verificationStartLine } from "./verification-start.mjs";
import { windowsArtifactConfig, windowsArtifactNames } from "./windows-artifacts.mjs";

const ts = createRequire(import.meta.url)("typescript");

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

test("build-android-cloud has no container /workspaces path or /usr/local/bin PATH override", () => {
  const src = readFileSync(path.join(repoRoot, "scripts/personal/build-android-cloud.mjs"), "utf8");
  assert.doesNotMatch(src, /\/workspaces\//);
  assert.doesNotMatch(src, /export PATH=\/usr\/local\/bin/);
  assert.equal(existsSync(path.join(repoRoot, "scripts/personal/android-build-script.mjs")), false);

  const parsed = parseBadging(
    "package: name='sh.paseo.personal' versionCode='23002002' versionName='0.23.2+personal.2' compileSdkVersion='36'",
  );
  assert.deepEqual(parsed, {
    packageName: "sh.paseo.personal",
    versionCode: 23002002,
    versionName: "0.23.2+personal.2",
  });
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

test("build-desktop-cloud rejects in-repo output directories and preserves Windows naming", () => {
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
});
