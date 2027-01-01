import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBuildInfo, repoRoot } from "./build-info.mjs";
import { runCliTool } from "./cli-platform.mjs";
import { writeArtifactManifest } from "./manifest.mjs";

const require = createRequire(import.meta.url);
const { shipsAndroidReactProfiling } = require("../../packages/app/react-profiling.js");

const REQUIRED_SDK_PACKAGES = [
  { check: "platforms/android-36", pkg: "platforms;android-36" },
  { check: "build-tools/36.0.0", pkg: "build-tools;36.0.0" },
  { check: "cmake/3.22.1", pkg: "cmake;3.22.1" },
  { check: "ndk/27.1.12297006", pkg: "ndk;27.1.12297006" },
];

export function parseAndroidArgs(argv) {
  const command = argv[0];
  assert.ok(["build", "sign"].includes(command), "Usage: build-android-cloud.mjs <build|sign> ...");
  const args = {};
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    if (flag.startsWith("--")) args[flag.slice(2)] = argv[++i] ?? "";
    else throw new Error(`Unsupported argument: ${flag}`);
  }
  if (command === "build") {
    const revision = Number(args.revision ?? 1);
    assert.ok(Number.isInteger(revision) && revision >= 1 && revision <= 999, "Invalid --revision");
    assert.ok(args["output-dir"], "Require --output-dir outside the repository checkout");
    const outputDir = path.resolve(args["output-dir"]);
    const rel = path.relative(path.resolve(repoRoot), outputDir);
    assert.ok(
      rel.startsWith("..") || path.isAbsolute(rel),
      "Output directory must live outside the repository checkout",
    );
    return { command, revision, outputDir };
  }
  assert.ok(args.input && args.output && args.keystore && args["password-env"]);
  return {
    command,
    input: path.resolve(args.input),
    output: path.resolve(args.output),
    keystore: path.resolve(args.keystore),
    passwordEnv: args["password-env"],
    keyPasswordEnv: args["key-password-env"] || args["password-env"],
  };
}

function compareSemverDesc(a, b) {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0);
  const pb = b.split(/[.-]/).map((x) => Number(x) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pb[i] ?? 0) !== (pa[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0);
  }
  return b.localeCompare(a);
}

export function resolveAndroidTools(env = process.env) {
  const sdkRoot = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  assert.ok(sdkRoot && existsSync(sdkRoot), "ANDROID_HOME or ANDROID_SDK_ROOT is required");
  const buildToolsParent = path.join(sdkRoot, "build-tools");
  let buildToolsDir = "";
  if (existsSync(buildToolsParent)) {
    const versions = readdirSync(buildToolsParent).sort(compareSemverDesc);
    for (const v of versions) {
      const candidate = path.join(buildToolsParent, v);
      if (
        existsSync(path.join(candidate, "aapt2")) &&
        existsSync(path.join(candidate, "apksigner"))
      ) {
        buildToolsDir = candidate;
        break;
      }
    }
  }
  const cmdlineCandidates = [
    path.join(sdkRoot, "cmdline-tools/latest/bin/sdkmanager"),
    ...(existsSync(path.join(sdkRoot, "cmdline-tools"))
      ? readdirSync(path.join(sdkRoot, "cmdline-tools")).map((v) =>
          path.join(sdkRoot, "cmdline-tools", v, "bin/sdkmanager"),
        )
      : []),
  ];
  const sdkmanager = cmdlineCandidates.find((p) => existsSync(p)) ?? "";
  return {
    sdkRoot,
    sdkmanager,
    buildToolsDir,
    aapt2: buildToolsDir ? path.join(buildToolsDir, "aapt2") : "",
    zipalign: buildToolsDir ? path.join(buildToolsDir, "zipalign") : "",
    apksigner: buildToolsDir ? path.join(buildToolsDir, "apksigner") : "",
  };
}

function ensureAndroidSdkComponents(env = process.env) {
  let tools = resolveAndroidTools(env);
  const missing = REQUIRED_SDK_PACKAGES.filter(
    ({ check }) => !existsSync(path.join(tools.sdkRoot, check)),
  ).map(({ pkg }) => pkg);
  if (missing.length > 0) {
    assert.ok(tools.sdkmanager, "Missing Android SDK components and sdkmanager was not found");
    const licenses = spawnSync(tools.sdkmanager, [`--sdk_root=${tools.sdkRoot}`, "--licenses"], {
      input: "y\n".repeat(64),
      encoding: "utf8",
      stdio: ["pipe", "inherit", "inherit"],
    });
    if (licenses.error) throw licenses.error;
    execFileSync(tools.sdkmanager, [`--sdk_root=${tools.sdkRoot}`, ...missing], {
      stdio: "inherit",
    });
    tools = resolveAndroidTools(env);
  }
  assert.ok(tools.aapt2 && tools.zipalign && tools.apksigner, "Android build-tools not found");
  return tools;
}

export function stripReleaseDebugSigning(gradleSource) {
  const buildTypesIdx = gradleSource.indexOf("buildTypes {");
  assert.ok(buildTypesIdx >= 0, "Generated android/app/build.gradle is missing buildTypes block");
  const releaseMatch = /\brelease\s*\{/.exec(gradleSource.slice(buildTypesIdx));
  assert.ok(releaseMatch, "Generated android/app/build.gradle is missing release block");
  const releaseStart = buildTypesIdx + releaseMatch.index;
  let depth = 0;
  let releaseEnd = -1;
  for (let i = releaseStart; i < gradleSource.length; i++) {
    if (gradleSource[i] === "{") depth++;
    else if (gradleSource[i] === "}") {
      depth--;
      if (depth === 0) {
        releaseEnd = i + 1;
        break;
      }
    }
  }
  assert.ok(releaseEnd > releaseStart, "Unterminated release block in android/app/build.gradle");
  const releaseBlock = gradleSource.slice(releaseStart, releaseEnd);
  assert.match(
    releaseBlock,
    /^\s*signingConfig\s+signingConfigs\.debug\s*$/m,
    "Expected Expo debug signingConfig in generated release block",
  );
  const cleanedRelease = releaseBlock.replace(
    /^\s*signingConfig\s+signingConfigs\.debug\s*\r?\n/gm,
    "",
  );
  assert.doesNotMatch(
    cleanedRelease,
    /\bsigningConfig\b/,
    "Unexpected signingConfig remained in release block",
  );
  return gradleSource.slice(0, releaseStart) + cleanedRelease + gradleSource.slice(releaseEnd);
}

const ALLOWED_UNSIGNED_APK_ERRORS = new Set(["Missing META-INF/MANIFEST.MF", "No JAR signatures"]);

export function assertApkUnsigned(apksignerPath, apkPath, runner = spawnSync) {
  const result = runner(apksignerPath, ["verify", "--verbose", "--print-certs", apkPath], {
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  assert.equal(result.signal ?? null, null, `apksigner terminated by signal ${result.signal}`);
  assert.notEqual(
    result.status,
    0,
    "Expected an unsigned Phase 1 APK, but apksigner reported a valid signature",
  );
  assert.equal(
    result.status,
    1,
    `Expected apksigner exit status 1 for an unsigned APK, got ${result.status}`,
  );
  const lines = `${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  assert.ok(
    lines.includes("DOES NOT VERIFY"),
    `Expected DOES NOT VERIFY from apksigner, got: ${lines.join(" | ")}`,
  );
  const errorLines = lines.map((line) => /^ERROR:\s*(.+)$/.exec(line)?.[1]?.trim()).filter(Boolean);
  assert.ok(
    errorLines.length > 0,
    `Expected explicit unsigned APK ERROR line from apksigner, got: ${lines.join(" | ")}`,
  );
  for (const err of errorLines) {
    assert.ok(
      ALLOWED_UNSIGNED_APK_ERRORS.has(err),
      `Unexpected apksigner error for unsigned APK: ${err}`,
    );
  }
}

export function parseBadging(text) {
  const pkgMatch = /package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/.exec(text);
  assert.ok(pkgMatch, "Failed to parse aapt2 package badging");
  return {
    packageName: pkgMatch[1],
    versionCode: Number(pkgMatch[2]),
    versionName: pkgMatch[3],
  };
}

export function assertArm64OnlyEntries(entries) {
  const abis = new Set();
  for (const entry of entries) {
    const m = /^lib\/([^/]+)\//.exec(entry);
    if (m) abis.add(m[1]);
  }
  assert.deepEqual(
    [...abis],
    ["arm64-v8a"],
    `Expected arm64-v8a only, got: ${[...abis].join(", ")}`,
  );
}

async function buildUnsigned(revision, outputDir) {
  assert.equal(process.platform, "linux", "Android cloud build requires Linux");
  const info = createBuildInfo(revision);
  const tools = ensureAndroidSdkComponents();
  mkdirSync(outputDir, { recursive: true });

  runCliTool(process.execPath, ["scripts/personal/android-skia-assets.mjs"], {
    cwd: repoRoot,
    stdio: "inherit",
  });
  runCliTool(
    process.execPath,
    [
      "--import",
      "./scripts/downloads-android-assets.mjs",
      "packages/react-native-enriched-markdown/vendor-grammars.mjs",
      "--from-npm",
      "--vendor-dir",
      "packages/react-native-enriched-markdown/cpp/highlight/vendor",
      "--manifest",
      "packages/react-native-enriched-markdown/cpp/highlight/grammar-versions.json",
    ],
    { cwd: repoRoot, stdio: "inherit" },
  );
  runCliTool("npm", ["run", "build:app-deps"], { cwd: repoRoot, stdio: "inherit" });

  const appDir = path.join(repoRoot, "packages/app");
  const buildEnv = {
    ...process.env,
    APP_VARIANT: "personal",
    PASEO_PERSONAL_REVISION: String(revision),
    PASEO_REACT_PROFILING: "0",
    PASEO_WATCHDOG_BUILD: "0",
    ANDROID_HOME: tools.sdkRoot,
    ANDROID_SDK_ROOT: tools.sdkRoot,
  };
  const profilingEnabled = shipsAndroidReactProfiling(buildEnv);
  assert.equal(profilingEnabled, false, "Release Android build must not enable React profiling");

  runCliTool(
    "npm",
    ["exec", "--", "expo", "prebuild", "--platform", "android", "--no-install", "--clean"],
    { cwd: appDir, env: buildEnv, stdio: "inherit" },
  );

  const androidDir = path.join(appDir, "android");
  const appGradlePath = path.join(androidDir, "app/build.gradle");
  const cleanedGradle = stripReleaseDebugSigning(readFileSync(appGradlePath, "utf8"));
  writeFileSync(appGradlePath, cleanedGradle);

  execFileSync(
    "./gradlew",
    [
      ":app:assembleRelease",
      "-PreactNativeArchitectures=arm64-v8a",
      "-x",
      "lint",
      "-x",
      "test",
      "--no-daemon",
      "-Dorg.gradle.jvmargs=-Xmx4096m -XX:MaxMetaspaceSize=1024m",
    ],
    { cwd: androidDir, env: buildEnv, stdio: "inherit" },
  );

  const unsignedApk = path.join(
    androidDir,
    "app/build/outputs/apk/release/app-release-unsigned.apk",
  );
  assert.ok(existsSync(unsignedApk), `Expected unsigned APK at ${unsignedApk}`);

  const outApk = path.join(outputDir, `paseo-personal-${info.version}-android-arm64-unsigned.apk`);
  copyFileSync(unsignedApk, outApk);

  const badging = parseBadging(
    execFileSync(tools.aapt2, ["dump", "badging", outApk], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    }),
  );
  assert.equal(badging.packageName, "sh.paseo.personal", "Unexpected Android package ID");
  assert.equal(badging.versionName, info.appVersion, "Unexpected Android versionName");
  assert.equal(badging.versionCode, info.androidVersionCode, "Unexpected Android versionCode");

  const entries = execFileSync("unzip", ["-Z1", outApk], {
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  })
    .split(/\r?\n/)
    .filter(Boolean);
  assertArm64OnlyEntries(entries);
  assertApkUnsigned(tools.apksigner, outApk);

  await writeArtifactManifest(
    outputDir,
    "android-arm64",
    { ...info, signature: "unsigned" },
    [outApk],
    { abi: "arm64-v8a", profilingEnabled, aapt2Verified: true, unsignedVerified: true },
  );
  console.log(`Built and verified unsigned Android arm64 APK in ${outputDir}`);
}

function signApk({ input, output, keystore, passwordEnv, keyPasswordEnv }) {
  const tools = resolveAndroidTools();
  assert.ok(tools.zipalign && tools.apksigner, "Android build-tools zipalign/apksigner missing");
  assert.ok(process.env[passwordEnv], `Missing keystore password env: ${passwordEnv}`);
  assert.ok(process.env[keyPasswordEnv], `Missing key password env: ${keyPasswordEnv}`);
  const pin = JSON.parse(
    readFileSync(path.join(repoRoot, "scripts/personal/android-signing.json"), "utf8"),
  );
  assert.match(pin.certificateSha256, /^[a-f0-9]{64}$/);
  mkdirSync(path.dirname(output), { recursive: true });

  const scratch = mkdtempSync(path.join(os.tmpdir(), "paseo-android-sign-"));
  try {
    const aligned = path.join(scratch, "aligned.apk");
    execFileSync(tools.zipalign, ["-p", "-f", "4", input, aligned], { stdio: "inherit" });
    execFileSync(
      tools.apksigner,
      [
        "sign",
        "--ks",
        keystore,
        "--ks-type",
        "PKCS12",
        "--ks-key-alias",
        pin.alias,
        "--ks-pass",
        `env:${passwordEnv}`,
        "--key-pass",
        `env:${keyPasswordEnv}`,
        "--out",
        output,
        aligned,
      ],
      { stdio: "inherit" },
    );
    const verified = execFileSync(
      tools.apksigner,
      ["verify", "--verbose", "--print-certs", output],
      {
        encoding: "utf8",
      },
    );
    const digestMatch = /certificate SHA-256 digest:\s*([0-9a-f]{64})/i.exec(verified);
    assert.ok(digestMatch, "apksigner verify did not report certificate SHA-256");
    assert.equal(
      digestMatch[1].toLowerCase(),
      pin.certificateSha256.toLowerCase(),
      "Signed APK certificate SHA-256 does not match android-signing.json",
    );
    console.log(`Signed and verified Android APK certificate fingerprint: ${output}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const parsed = parseAndroidArgs(process.argv.slice(2));
  if (parsed.command === "build") {
    await buildUnsigned(parsed.revision, parsed.outputDir);
  } else {
    signApk(parsed);
  }
}
