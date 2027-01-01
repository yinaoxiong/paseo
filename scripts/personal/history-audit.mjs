import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./repo-paths.mjs";

const featureId = /^[a-z0-9][a-z0-9-]*$/;
const cursorCoauthor = /^co-authored-by:\s*cursor\b|cursoragent@cursor\.com/im;

export function inventoryIds(markdown) {
  return new Set(
    [...markdown.matchAll(/^### (\S+)\s*$/gm)]
      .map((match) => match[1])
      .filter((id) => featureId.test(id)),
  );
}

// Git's trailer parser is the authority: a Private-Feature line separated from the final trailer
// block by a blank line, or several IDs joined in one value, never reaches provenance tooling.
export function auditPrivateHistory(cwd, { base, ids } = {}) {
  if (!/^[a-f0-9]{40}$/.test(base ?? ""))
    throw new Error("Explicit exact official base SHA is required");
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
  git("merge-base", "--is-ancestor", base, "HEAD");
  const known =
    ids ?? inventoryIds(readFileSync(path.join(cwd, ".planning/PRIVATE_FEATURES.md"), "utf8"));
  const problems = [];
  const report = (sha, problem) =>
    problems.push({ sha, subject: git("log", "-1", "--format=%s", sha), problem });
  for (const sha of git("rev-list", "--merges", base + "..HEAD")
    .split("\n")
    .filter(Boolean))
    report(sha, "merge commit");
  const commits = git("rev-list", "--reverse", "--topo-order", "--no-merges", base + "..HEAD")
    .split("\n")
    .filter(Boolean);
  for (const sha of commits) {
    const features = git("log", "-1", "--format=%(trailers:key=Private-Feature,valueonly)", sha)
      .split("\n")
      .map((value) => value.trim())
      .filter(Boolean);
    if (features.length === 0) report(sha, "no Private-Feature trailer");
    for (const value of features) {
      if (!featureId.test(value)) report(sha, `invalid Private-Feature value: ${value}`);
      else if (!known.has(value)) report(sha, `unknown capability: ${value}`);
    }
    if (cursorCoauthor.test(git("log", "-1", "--format=%B", sha)))
      report(sha, "Cursor co-author trailer");
  }
  return { base, commits: commits.length, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let base;
  if (args.length === 0) {
    const { officialPersonalBase } = await import("./trusted-source.mjs");
    base = officialPersonalBase;
  } else {
    if (args.length !== 2 || args[0] !== "--base")
      throw new Error("Usage: history-audit.mjs [--base <exact SHA>]");
    base = args[1];
  }
  const result = auditPrivateHistory(repoRoot, { base });
  for (const { sha, subject, problem } of result.problems)
    console.error(`${sha.slice(0, 12)} ${subject}: ${problem}`);
  console.log(
    `Audited ${result.commits} private commits after ${result.base.slice(0, 12)}; problems=${result.problems.length}.`,
  );
  if (result.problems.length) process.exitCode = 1;
}
