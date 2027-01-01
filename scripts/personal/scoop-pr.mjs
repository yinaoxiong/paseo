import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { personalRepository } from "./trusted-source.mjs";
import { windowsArtifactNames } from "./windows-artifacts.mjs";

export const scoopRepository = "yinaoxiong/scoop-bucket";
export const scoopManifestPath = "bucket/paseo.json";
const legacyPersonalRepository = "yinaoxiong/paseo-private";
const legacyPrivateReleaseNotePrefix = "Private release: use bin/Install-Paseo.ps1";

function versionParts(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)\+personal\.([1-9]\d{0,2})$/.exec(version);
  assert.ok(match, "Expected personal desktop version");
  return match.slice(1).map((part) => Number(part));
}

export function scoopManifestUpdate(current, release, asset) {
  assert.equal(asset.name, windowsArtifactNames(release.version).zip);
  assert.match(asset.sha256, /^[a-f0-9]{64}$/);
  assert.match(release.tag, /^personal\/v\d+\.\d+\.\d+-r[1-9]\d{0,2}$/);
  const old = versionParts(current.version);
  const next = versionParts(release.version);
  const diff = next.findIndex((part, index) => part !== old[index]);
  assert.ok(diff === -1 || next[diff] > old[diff], "Scoop downgrade refused");
  const expectedHomepage = `https://github.com/${personalRepository}`;
  const legacyHomepage = `https://github.com/${legacyPersonalRepository}`;
  assert.ok(
    current.homepage === expectedHomepage || current.homepage === legacyHomepage,
    `Unexpected Scoop homepage: ${current.homepage}`,
  );
  assert.deepEqual(Object.keys(current.architecture), ["64bit"]);
  const result = structuredClone(current);
  result.version = release.version;
  result.homepage = expectedHomepage;
  result.architecture["64bit"].url =
    `https://github.com/${personalRepository}/releases/download/${encodeURIComponent(release.tag)}/${asset.name}`;
  result.architecture["64bit"].hash = asset.sha256;
  if (Array.isArray(result.notes)) {
    result.notes = result.notes.filter(
      (note) => !(typeof note === "string" && note.startsWith(legacyPrivateReleaseNotePrefix)),
    );
  }
  if (diff === -1) assert.deepEqual(result, current, "Same-version Scoop payload or URL changed");
  return { changed: diff !== -1, manifest: result };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--dry-run") args.dryRun = true;
    else if (flag.startsWith("--")) args[flag.slice(2)] = argv[++i] ?? "";
    else throw new Error(`Unsupported argument: ${flag}`);
  }
  assert.ok(args.version && args.tag && args["zip-name"] && args["zip-sha256"]);
  return args;
}

function runCli() {
  const args = parseArgs(process.argv.slice(2));
  const scratch = mkdtempSync(path.join(os.tmpdir(), "paseo-scoop-pr-"));
  try {
    const repoDir = path.join(scratch, "scoop-bucket");
    execFileSync(
      "gh",
      ["repo", "clone", scoopRepository, repoDir, "--", "--depth=1", "--branch=main"],
      {
        stdio: "inherit",
      },
    );
    const manifestFile = path.join(repoDir, scoopManifestPath);
    const current = JSON.parse(readFileSync(manifestFile, "utf8"));
    const { changed, manifest } = scoopManifestUpdate(
      current,
      { version: args.version, tag: args.tag },
      { name: args["zip-name"], sha256: args["zip-sha256"] },
    );
    if (!changed) {
      console.log("Scoop manifest is already up to date.");
      return;
    }
    if (args.dryRun) {
      console.log(JSON.stringify(manifest, null, 4));
      return;
    }
    const branch = `automation/paseo-${args.version.replace("+", "-")}`;
    const git = (...gitArgs) =>
      execFileSync("git", ["-C", repoDir, ...gitArgs], { encoding: "utf8" }).trim();
    git("config", "user.name", "github-actions[bot]");
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
    git("checkout", "-b", branch);
    writeFileSync(manifestFile, JSON.stringify(manifest, null, 4) + "\n");
    const changedFiles = git("diff", "--name-only").split(/\r?\n/).filter(Boolean);
    assert.deepEqual(
      changedFiles,
      [scoopManifestPath],
      "Scoop PR may only modify bucket/paseo.json",
    );
    git("add", scoopManifestPath);
    git("commit", "-m", `chore(paseo): update to ${args.version}`);
    git("push", "origin", branch);
    const prUrl = execFileSync(
      "gh",
      [
        "pr",
        "create",
        "--repo",
        scoopRepository,
        "--base",
        "main",
        "--head",
        branch,
        "--title",
        `chore(paseo): update to ${args.version}`,
        "--body",
        `Update \`bucket/paseo.json\` to \`${args.version}\` (\`${args.tag}\`).\n\n- Windows x64 ZIP SHA-256: \`${args["zip-sha256"]}\`\n- Auto-merge is disabled; manual review and merge required.`,
      ],
      { cwd: repoDir, encoding: "utf8" },
    ).trim();
    console.log(`Created Scoop PR: ${prUrl}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
