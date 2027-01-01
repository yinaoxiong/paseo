import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createBuildInfo, repoRoot } from "./build-info.mjs";
import { runCliTool } from "./cli-platform.mjs";
import { writeArtifactManifest } from "./manifest.mjs";
import {
  archiveWindowsApp,
  windowsArtifactConfig,
  windowsArtifactNames,
} from "./windows-artifacts.mjs";

const MACHO_MAGICS = new Set([
  0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca,
]);

export function parseDesktopArgs(argv) {
  let platform = "";
  let revision = 1;
  let outputDir = "";
  let skipBuild = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--platform") platform = argv[++i] ?? "";
    else if (arg === "--revision") revision = Number(argv[++i]);
    else if (arg === "--output-dir") outputDir = argv[++i] ?? "";
    else if (arg === "--skip-build") skipBuild = true;
    else throw new Error(`Unsupported argument: ${arg}`);
  }
  assert.ok(["windows", "macos"].includes(platform), "Require --platform windows|macos");
  assert.ok(Number.isInteger(revision) && revision >= 1 && revision <= 999, "Invalid --revision");
  assert.ok(outputDir.length > 0, "Require --output-dir outside the repository checkout");
  const resolvedOut = path.resolve(outputDir);
  const rel = path.relative(path.resolve(repoRoot), resolvedOut);
  assert.ok(
    rel.startsWith("..") || path.isAbsolute(rel),
    "Output directory must live outside the repository checkout",
  );
  return { platform, revision, outputDir: resolvedOut, skipBuild };
}

export function isMachOBinary(filePath) {
  let fd;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size < 4) return false;
    fd = openSync(filePath, "r");
    const buf = Buffer.alloc(4);
    if (readSync(fd, buf, 0, 4, 0) < 4) return false;
    return MACHO_MAGICS.has(buf.readUInt32BE(0));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export function prunePtyArchitectures(thirdPartyDir, target) {
  if (!existsSync(thirdPartyDir)) return;
  const keepArch = target === "windows-x64" ? "x64" : "arm64";
  const dropPattern = target === "windows-x64" ? /^(?:arm64|ia32|x86)$/i : /^(?:x64|ia32|x86)$/i;
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(dir, entry.name);
      if (dropPattern.test(entry.name) && entry.name.toLowerCase() !== keepArch) {
        rmSync(full, { recursive: true, force: true });
      } else {
        walk(full);
      }
    }
  }
  walk(thirdPartyDir);
}

function signMacAppInsideOut(appPath) {
  const contentsDir = path.join(appPath, "Contents");
  const mainExe = path.join(contentsDir, "MacOS", "Paseo");
  const binaries = [];
  const bundles = [];

  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        if (/\.(?:framework|app|xpc|appex|plugin)$/i.test(entry.name)) {
          bundles.push(full);
        }
      } else if (entry.isFile()) {
        if (full === mainExe) continue;
        if (/\.(?:dylib|so|node)$/i.test(entry.name) || isMachOBinary(full)) {
          binaries.push(full);
        }
      }
    }
  }
  walk(contentsDir);

  const codesign = (targetPath) =>
    execFileSync("codesign", ["--force", "--sign", "-", "--timestamp=none", targetPath], {
      stdio: "inherit",
    });

  for (const bin of binaries) codesign(bin);
  bundles.sort((a, b) => b.split(path.sep).length - a.split(path.sep).length);
  for (const bundle of bundles) codesign(bundle);
  codesign(appPath);
  execFileSync("codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], {
    stdio: "inherit",
  });
}

function buildJsInputs() {
  const run = (cmd, args, options = {}) =>
    runCliTool(cmd, args, { cwd: repoRoot, stdio: "inherit", ...options });
  run("npm", ["run", "build:app-deps:clean"]);
  run("npm", ["run", "build:clean", "--workspace=@getpaseo/server"]);
  run("npm", ["run", "build:clean", "--workspace=@getpaseo/cli"]);
  run("npm", ["exec", "--", "expo", "export", "--platform", "web"], {
    cwd: path.join(repoRoot, "packages/app"),
    env: { ...process.env, PASEO_WEB_PLATFORM: "electron" },
  });
  run(process.execPath, ["scripts/precompress-assets.mjs", "packages/app/dist"]);
  run("npm", ["run", "build:main", "--workspace=@getpaseo/desktop"]);
}

async function main() {
  const { platform, revision, outputDir, skipBuild } = parseDesktopArgs(process.argv.slice(2));
  if (platform === "windows")
    assert.equal(process.platform, "win32", "Windows build requires win32");
  if (platform === "macos") assert.equal(process.platform, "darwin", "macOS build requires darwin");

  const info = createBuildInfo(revision);
  mkdirSync(outputDir, { recursive: true });
  if (!skipBuild) buildJsInputs();

  const desktopDir = path.join(repoRoot, "packages/desktop");
  const desktopRequire = createRequire(path.join(desktopDir, "package.json"));
  const { build, Platform, Arch } = desktopRequire("electron-builder");
  const base = desktopRequire("./electron-builder.personal.cjs");
  const originalAfterPack = desktopRequire(base.afterPack);
  const originalHook = originalAfterPack.default ?? originalAfterPack;
  const target = platform === "windows" ? "windows-x64" : "macos-arm64";
  const releaseDir = mkdtempSync(path.join(os.tmpdir(), `paseo-desktop-${target}-`));

  try {
    if (platform === "macos") process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
    const builtFiles = await build({
      projectDir: desktopDir,
      targets:
        platform === "windows"
          ? Platform.WINDOWS.createTarget(["nsis"], Arch.x64)
          : Platform.MAC.createTarget(["dir"], Arch.arm64),
      publish: "never",
      config: {
        ...base,
        extraMetadata: {
          ...base.extraMetadata,
          version: info.version,
          paseoPersonalBuild: true,
          paseoPersonalBuildInfo: info,
        },
        directories: { output: releaseDir },
        buildVersion: `${info.upstreamVersion}.${info.revision}`,
        ...(platform === "windows"
          ? windowsArtifactConfig(info.version, base.nsis)
          : {
              mac: {
                ...base.mac,
                icon: "assets/icon.icns",
                hardenedRuntime: false,
                notarize: false,
                identity: null,
                sign: null,
              },
            }),
        afterSign: null,
        afterPack: async (context) => {
          await originalHook(context);
          const resources =
            platform === "windows"
              ? path.join(context.appOutDir, "resources")
              : path.join(context.appOutDir, "Paseo.app/Contents/Resources");
          const unpacked = path.join(resources, "app.asar.unpacked/node_modules");
          if (existsSync(unpacked)) {
            function prune(parent) {
              for (const entry of readdirSync(parent, { withFileTypes: true })) {
                if (!entry.isDirectory()) continue;
                const next = path.join(parent, entry.name);
                if (entry.name === "node-pty") {
                  prunePtyArchitectures(path.join(next, "third_party"), target);
                } else {
                  prune(next);
                }
              }
            }
            prune(unpacked);
          }
        },
      },
    });

    if (platform === "windows") {
      const names = windowsArtifactNames(info.version);
      const installer = builtFiles.find((file) => path.basename(file) === names.installer);
      assert.ok(installer && existsSync(installer), `NSIS installer ${names.installer} missing`);
      const finalExe = path.join(outputDir, names.installer);
      copyFileSync(installer, finalExe);
      const sevenZip = await desktopRequire("app-builder-lib/out/toolsets/7zip.js").getPath7za();
      if (process.platform !== "win32") chmodSync(sevenZip, 0o755);
      const finalZip = path.join(outputDir, names.zip);
      archiveWindowsApp(path.join(releaseDir, "win-unpacked"), finalZip, sevenZip);
      await writeArtifactManifest(
        outputDir,
        "windows-x64",
        { ...info, signature: "unsigned", windowsFormats: ["nsis", "zip"] },
        [finalExe, finalZip],
        { archiveRoundtrip: "passed" },
      );
      console.log(`Built Windows x64 NSIS and Scoop ZIP in ${outputDir}`);
    } else {
      const macDir = path.join(releaseDir, "mac-arm64");
      const appPath = path.join(macDir, "Paseo.app");
      assert.ok(
        existsSync(path.join(appPath, "Contents/Resources/icon.icns")),
        "Packaged macOS app icon.icns missing",
      );
      signMacAppInsideOut(appPath);
      const tarName = `Paseo-${info.version}-macos-arm64-adhoc.tar.gz`;
      const finalTar = path.join(outputDir, tarName);
      execFileSync("tar", ["-czf", finalTar, "-C", macDir, "Paseo.app"], { stdio: "inherit" });
      const tarSha = createHash("sha256").update(readFileSync(finalTar)).digest("hex");
      const finalSha = `${finalTar}.sha256`;
      writeFileSync(finalSha, `${tarSha}  ${tarName}\n`);
      await writeArtifactManifest(
        outputDir,
        "macos-arm64-adhoc",
        { ...info, signature: "apple-adhoc" },
        [finalTar, finalSha],
        { codesignVerified: true },
      );
      console.log(`Built and natively codesigned macOS arm64 archive in ${outputDir}`);
    }
  } finally {
    rmSync(releaseDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exitCode = 1;
    process.on("exit", () => {
      process.exitCode = 1;
    });
  });
}
