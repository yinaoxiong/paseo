import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const WRAPPER = {
  key: "packages/app/node_modules/@shopify/react-native-skia",
  name: "@shopify/react-native-skia",
  version: "2.6.2",
  resolved: "https://registry.npmjs.org/@shopify/react-native-skia/-/react-native-skia-2.6.2.tgz",
  integrity:
    "sha512-NzZ3+MRedZAUhguWw9DTCpWFd09Bq+tdGWhimGfJLGckuyoWGyimTiNTmaO2DeeivHTnGdv+eXbw7j/AV3LkRQ==",
};
const ASSET = {
  key: "node_modules/react-native-skia-android",
  name: "react-native-skia-android",
  version: "147.1.0",
  resolved:
    "https://registry.npmjs.org/react-native-skia-android/-/react-native-skia-android-147.1.0.tgz",
  integrity:
    "sha512-pWA0M0G74AhjEop0HLCkjWJMup2HJxOmuUjfPt6kSDhYeWKVx8AEzWh0Fh19ah78zE/s4hD0Of0Tyem5shhiTg==",
};
const ABIS = ["arm64-v8a", "armeabi-v7a", "x86", "x86_64"];
const REQUIRED_ABIS = ABIS;
const LIBRARIES = [
  "libskia.a",
  "libsvg.a",
  "libskshaper.a",
  "libskparagraph.a",
  "libskunicode_core.a",
  "libskunicode_icu.a",
  "libskottie.a",
  "libsksg.a",
  "libjsonreader.a",
];
const json = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
function inside(root, target) {
  const relative = path.relative(root, target);
  assert(
    relative &&
      !relative.startsWith(".." + path.sep) &&
      relative !== ".." &&
      !path.isAbsolute(relative),
    "Path escaped its package root",
  );
  return relative;
}
function entry(root, target, kind) {
  const relative = inside(root, target);
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    assert(!stat.isSymbolicLink(), "Package symlink refused: " + current);
    if (current !== target || kind === "directory")
      assert(stat.isDirectory(), "Expected directory: " + current);
    else assert(stat.isFile() && stat.nlink === 1, "Expected single-link regular file: " + current);
  }
  assert.equal(fs.realpathSync(target), target, "Package path was redirected");
  return target;
}
function hashFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    assert(stat.isFile() && stat.nlink === 1);
    const hash = createHash("sha256"),
      buffer = Buffer.allocUnsafe(1024 * 1024);
    let size = 0,
      count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, count));
      size += count;
    }
    assert.equal(size, stat.size, "File size changed during hashing");
    return { bytes: size, sha256: hash.digest("hex") };
  } finally {
    fs.closeSync(fd);
  }
}
function inventory(root) {
  const files = [],
    directories = [];
  const walk = (dir) => {
    for (const item of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(dir, item.name),
        stat = fs.lstatSync(file);
      assert(!stat.isSymbolicLink(), "Asset symlink refused: " + file);
      const relative = path.relative(root, file).split(path.sep).join("/");
      if (stat.isDirectory()) {
        directories.push(relative);
        walk(file);
      } else {
        assert(stat.isFile() && stat.nlink === 1, "Nonregular asset refused");
        files.push({ path: relative, ...hashFile(file) });
      }
    }
  };
  walk(root);
  return { directories, files };
}
function copyExclusive(source, target) {
  const from = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  let to;
  try {
    assert(fs.fstatSync(from).isFile());
    to = fs.openSync(
      target,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o644,
    );
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let count;
    while ((count = fs.readSync(from, buffer, 0, buffer.length, null)) > 0) {
      let offset = 0;
      while (offset < count) offset += fs.writeSync(to, buffer, offset, count - offset);
    }
  } finally {
    if (to !== undefined) fs.closeSync(to);
    fs.closeSync(from);
  }
}

export function prepareAndroidSkiaAssets(root = process.cwd()) {
  assert.equal(process.platform, "linux", "Android asset preparation belongs to the Linux builder");
  assert(
    !["1", "true"].includes((process.env.SK_GRAPHITE ?? "").toLowerCase()),
    "This locked helper supports Ganesh only",
  );
  root = fs.realpathSync(root);
  const lockFile = entry(root, path.join(root, "package-lock.json"), "file"),
    lock = json(lockFile);
  const appFile = entry(root, path.join(root, "packages/app/package.json"), "file");
  assert.equal(json(appFile).dependencies[WRAPPER.name], WRAPPER.version);
  for (const pin of [WRAPPER, ASSET]) {
    const installed = lock.packages?.[pin.key];
    assert(installed, "Missing lock path " + pin.key);
    for (const key of ["version", "resolved", "integrity"])
      assert.equal(installed[key], pin[key], "Locked Skia " + key + " changed");
  }
  assert.equal(lock.packages[WRAPPER.key].hasInstallScript, true);
  assert.equal(lock.packages[WRAPPER.key].dependencies[ASSET.name], ASSET.version);
  // ensure-deps owns the outer node_modules links/mounts. Canonicalize those once;
  // inside each exact dependency root, package/content links and escapes are forbidden.
  const appModules = fs.realpathSync(path.join(root, "packages/app/node_modules"));
  const rootModules = fs.realpathSync(path.join(root, "node_modules"));
  const wrapper = entry(
    appModules,
    path.join(appModules, "@shopify/react-native-skia"),
    "directory",
  );
  const asset = entry(rootModules, path.join(rootModules, ASSET.name), "directory");
  const wrapperFile = entry(wrapper, path.join(wrapper, "package.json"), "file");
  const assetFile = entry(asset, path.join(asset, "package.json"), "file");
  assert.equal(
    fs.realpathSync(createRequire(wrapperFile).resolve(ASSET.name + "/package.json")),
    assetFile,
    "Wrapper resolved an unpinned asset package location",
  );
  const wrapperMeta = json(wrapperFile),
    assetMeta = json(assetFile);
  assert.equal(wrapperMeta.name, WRAPPER.name);
  assert.equal(wrapperMeta.version, WRAPPER.version);
  assert.equal(wrapperMeta.dependencies[ASSET.name], ASSET.version);
  assert.equal(wrapperMeta.scripts.postinstall, "node scripts/install-libs.js");
  assert.equal(assetMeta.name, ASSET.name);
  assert.equal(assetMeta.version, ASSET.version);
  assert.deepEqual(assetMeta.skia, {
    version: "m147a",
    platform: "android",
    graphite: false,
  });
  const installer = entry(wrapper, path.join(wrapper, "scripts/install-libs.js"), "file");
  const cmake = entry(wrapper, path.join(wrapper, "android/CMakeLists.txt"), "file");
  const source = entry(asset, path.join(asset, "libs"), "directory");
  const inputFiles = [lockFile, appFile, wrapperFile, assetFile, installer, cmake];
  const inputHashes = inputFiles.map((file) => Object.assign({ path: file }, hashFile(file)));
  const before = inventory(source);
  assert(before.files.length, "Android assets are empty");
  const presentAbis = fs.readdirSync(source).sort();
  assert(
    presentAbis.every((abi) => ABIS.includes(abi)),
    "Unexpected Android asset root entry",
  );
  for (const abi of REQUIRED_ABIS) assert(presentAbis.includes(abi), "Missing Android ABI: " + abi);
  for (const abi of presentAbis) {
    entry(source, path.join(source, abi), "directory");
    for (const library of LIBRARIES) {
      const file = entry(source, path.join(source, abi, library), "file");
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const header = Buffer.alloc(8);
        assert.equal(fs.readSync(fd, header, 0, 8, 0), 8);
        assert.equal(header.toString(), "!<arch>\n", "Invalid static archive " + file);
      } finally {
        fs.closeSync(fd);
      }
    }
  }
  const libs = path.join(wrapper, "libs");
  if (!fs.existsSync(libs)) fs.mkdirSync(libs);
  entry(wrapper, libs, "directory");
  const target = path.join(libs, "android");
  if (!fs.existsSync(target)) fs.mkdirSync(target);
  entry(wrapper, target, "directory");
  const previous = inventory(target),
    byPath = new Map(before.files.map((file) => [file.path, file]));
  for (const dir of previous.directories)
    assert(before.directories.includes(dir), "Unexpected existing Android directory");
  for (const file of previous.files)
    assert.deepEqual(
      file,
      byPath.get(file.path),
      "Existing asset differs; preserve it for review instead of overwriting",
    );
  for (const relative of before.directories) {
    const dir = path.join(target, relative);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir);
    entry(target, dir, "directory");
  }
  const existing = new Set(previous.files.map((file) => file.path));
  for (const file of before.files)
    if (!existing.has(file.path))
      copyExclusive(path.join(source, file.path), path.join(target, file.path));
  assert.deepEqual(inventory(source), before, "Source assets changed during preparation");
  const after = inventory(target);
  assert.deepEqual(after, before, "Android copy/hash proof failed");
  assert.deepEqual(
    inputFiles.map((file) => Object.assign({ path: file }, hashFile(file))),
    inputHashes,
    "Skia preparation inputs changed",
  );
  const proof = {
    schema: 1,
    kind: "locked-android-skia-assets",
    status: "copied-and-hash-verified",
    lockSha256: hashFile(lockFile).sha256,
    appPackageSha256: hashFile(appFile).sha256,
    helperSha256: hashFile(fileURLToPath(import.meta.url)).sha256,
    packages: [
      {
        ...WRAPPER,
        installedRoot: wrapper,
        packageJsonSha256: hashFile(wrapperFile).sha256,
      },
      {
        ...ASSET,
        installedRoot: asset,
        packageJsonSha256: hashFile(assetFile).sha256,
      },
    ],
    wrapperInstallerSha256: hashFile(installer).sha256,
    cmakeSha256: hashFile(cmake).sha256,
    inputFiles: inputHashes,
    requiredAbis: REQUIRED_ABIS,
    presentAbis,
    requiredLibraries: LIBRARIES,
    source,
    destination: target,
    sourceInventory: before,
    destinationInventory: after,
    copiedFiles: before.files.length - previous.files.length,
    reusedFiles: previous.files.length,
    integrityBoundary:
      "Lock versions/paths/resolved/SRI checked; npm ci must have verified those tarballs. Extracted files are independently hashed and copied byte-for-byte. Tarballs are not rehashed by this helper.",
    network: "none",
    lifecycleScriptsExecuted: false,
    appleAssetsTouched: false,
  };
  return proof;
}
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 2, "Use from the source root without extra arguments");
  console.log(JSON.stringify(prepareAndroidSkiaAssets()));
}
