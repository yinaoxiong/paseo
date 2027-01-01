// Pure shared fixtures; this module registers no tests.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";
import { officialPersonalBase } from "../trusted-source.mjs";
import { CI_WORKFLOW_SOURCE_URL } from "./paths.mjs";

export function initPersonalSourceFixture(cwd, { branch = "personal/fixture", ancestor } = {}) {
  mkdirSync(cwd, { recursive: true });
  const git = (...args) =>
    execFileSync("git", args, { cwd, input: "", encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "--quiet", "--initial-branch=" + branch);
  git("config", "user.name", "Personal source fixture");
  git("config", "user.email", "fixture@example.test");
  git("config", "core.hooksPath", "/dev/null");
  git("config", "core.autocrlf", "false");
  git("remote", "add", "origin", "https://example.test/fixture.git");
  const alias = (sha, tree, parent, description) => {
    assert.match(sha, /^[a-f0-9]{40}$/);
    const commit = git("commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", description);
    git("update-ref", "refs/replace/" + sha, commit);
    return sha;
  };
  const official = alias(
    officialPersonalBase,
    git("mktree"),
    undefined,
    "synthetic official baseline",
  );
  git("update-ref", "HEAD", official);
  for (const file of [
    "packages/app/app.config.js",
    "packages/desktop/electron-builder.personal.cjs",
  ]) {
    const target = joinPath(cwd, file);
    const contents = readFileSync(new URL("../" + file, CI_WORKFLOW_SOURCE_URL), "utf8");
    mkdirSync(joinPath(target, ".."), { recursive: true });
    writeFileSync(target, contents.replaceAll("\r\n", "\n"));
  }
  git("add", "packages");
  git("commit", "--quiet", "-m", "synthetic personal identity");
  const personal = git("rev-parse", "HEAD");
  const base =
    ancestor && ![official, personal].includes(ancestor)
      ? alias(
          ancestor,
          git("rev-parse", "HEAD^{tree}"),
          personal,
          "synthetic previously verified source",
        )
      : (ancestor ?? personal);
  git("update-ref", "HEAD", base);
  git("read-tree", base);
  return { git, base, official, personal };
}
