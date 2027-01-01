import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join as joinPath } from "node:path";
import test from "node:test";
import { auditPrivateHistory, inventoryIds } from "./history-audit.mjs";

test("inventory IDs come from single-word capability headings only", () => {
  const ids = inventoryIds(
    "### 已有非 merge 提交映射\n### alpha\n### beta-two\n### v0.13 托管入口退役\n#### gamma\n",
  );
  assert.deepEqual([...ids], ["alpha", "beta-two"]);
});

test("history audit follows Git trailer parsing, capability IDs, merges and Cursor co-authors", () => {
  const root = mkdtempSync(joinPath(os.tmpdir(), "paseo-history-audit-"));
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: "pipe" }).trim();
  const commit = (message) => {
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "--quiet", "-b", "personal/topic");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    writeFileSync(joinPath(root, "app.txt"), "upstream\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "upstream");
    const base = git("rev-parse", "HEAD");
    const ids = new Set(["alpha", "beta"]);
    commit("feat: valid\n\nPrivate-Feature: alpha\nPrivate-Feature: beta\nSource-Commit: 1234567");
    assert.deepEqual(auditPrivateHistory(root, { base, ids }).problems, []);

    const detached = commit("feat: detached\n\nPrivate-Feature: alpha\n\nSource-Commit: 1234567");
    const joined = commit("feat: joined\n\nPrivate-Feature: alpha, beta");
    const unknown = commit("feat: unknown\n\nPrivate-Feature: gamma");
    const coauthored = commit(
      "feat: coauthored\n\nPrivate-Feature: alpha\nCo-authored-by: Cursor <cursoragent@cursor.com>",
    );
    git("switch", "--quiet", "-c", "side", base);
    commit("feat: side\n\nPrivate-Feature: alpha");
    git("switch", "--quiet", "personal/topic");
    git("merge", "--quiet", "--no-ff", "-m", "merge side\n\nPrivate-Feature: alpha", "side");
    const merge = git("rev-parse", "HEAD");

    const result = auditPrivateHistory(root, { base, ids });
    assert.equal(result.commits, 6);
    assert.deepEqual(
      result.problems.map(({ sha, problem }) => [sha, problem]),
      [
        [merge, "merge commit"],
        [detached, "no Private-Feature trailer"],
        [joined, "invalid Private-Feature value: alpha, beta"],
        [unknown, "unknown capability: gamma"],
        [coauthored, "Cursor co-author trailer"],
      ],
    );
    assert.throws(() => auditPrivateHistory(root, { base: "0".repeat(40), ids }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// C4E1-L2-BASE-001: a prefix must not silently audit against an old private baseline.
test("history audit refuses a missing or floating base before reading Git", () => {
  for (const base of [undefined, null, "main", "0".repeat(39)]) {
    assert.throws(
      () => auditPrivateHistory("/not-a-repository", { base }),
      /Explicit exact official base SHA/,
    );
  }
});
