import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { personalApplicationInputPaths } from "./application-input-paths.mjs";

export const committedSha = /^[a-f0-9]{40}$/;
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, stdio: "pipe", maxBuffer: 64 * 1024 * 1024 });

export function assertLinearSourceRange(cwd, ancestor, descendant) {
  assert.match(ancestor, committedSha);
  assert.match(descendant, committedSha);
  git(cwd, "merge-base", "--is-ancestor", ancestor, descendant);
  assert.equal(
    git(cwd, "rev-list", "--merges", ancestor + ".." + descendant)
      .toString()
      .trim(),
    "",
    "Source ancestry contains a merge",
  );
}

export function sourceAncestor(cwd, ancestor, descendant) {
  assert.match(ancestor, committedSha);
  assert.match(descendant, committedSha);
  const result = spawnSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd });
  if (result.error) throw result.error;
  assert.ok(result.status === 0 || result.status === 1, "Cannot inspect source ancestry");
  return result.status === 0;
}

function trackedTree(cwd, sha) {
  assert.match(sha, committedSha);
  const raw = git(cwd, "ls-tree", "-rz", "--full-tree", sha);
  const text = raw.toString("utf8");
  assert.deepEqual(Buffer.from(text, "utf8"), raw, "Tree paths must be UTF-8");
  return new Map(
    text
      .split("\0")
      .filter(Boolean)
      .map((line) => {
        const row = /^([0-7]{6}) (blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(line);
        assert.ok(row, "Unexpected committed input tree entry");
        const [, mode, type, oid, name] = row;
        return [name, { mode, type, oid, name }];
      }),
  );
}

function matchesInput(name, input) {
  if (input.startsWith(":(glob)")) {
    const pattern = input.slice(":(glob)".length);
    return path.posix.matchesGlob(name, pattern);
  }
  assert.ok(!input.startsWith(":"), "Unknown input pathspec: " + input);
  return name === input || name.startsWith(input.replace(/\/$/, "") + "/");
}

// Resolve path components left to right, following a directory symlink before
// interpreting any later "..". The observer can bind every traversed link.
export function committedSymlinkResolver(entries, readLink) {
  const directories = new Set([""]);
  for (const name of entries.keys())
    for (let dir = path.posix.dirname(name); dir !== "." && !directories.has(dir); ) {
      directories.add(dir);
      dir = path.posix.dirname(dir);
    }

  return (name, observe = () => {}) => {
    const expanding = new Set();
    function expand(linkName, parent) {
      assert.ok(!expanding.has(linkName), "Committed input follows a symlink cycle: " + linkName);
      expanding.add(linkName);
      observe(linkName);
      const link = readLink(linkName);
      assert.ok(
        link && !link.includes("\0") && !link.includes("\\") && !path.posix.isAbsolute(link),
        "Unsafe input symlink: " + linkName,
      );
      let current = [...parent];
      for (const part of link.split("/")) {
        assert.ok(
          directories.has(current.join("/")),
          "Input symlink traverses a non-directory: " + linkName,
        );
        if (!part || part === ".") continue;
        if (part === "..") {
          assert.ok(current.length, "Input symlink escapes the checkout: " + linkName);
          current.pop();
          continue;
        }
        const next = [...current, part].join("/");
        const entry = entries.get(next);
        assert.ok(
          entry || directories.has(next),
          "Input symlink destination is untracked: " + linkName + " (" + next + ")",
        );
        if (entry?.mode === "120000") current = expand(next, current);
        else current.push(part);
      }
      expanding.delete(linkName);
      return current;
    }
    const target = expand(name, name.split("/").slice(0, -1)).join("/");
    assert.ok(target, "Input symlink cannot target the checkout root: " + name);
    return target;
  };
}

// Use committed modes and blob IDs, never the publisher's working-tree files.
// A symlink adds its tracked destination (and that destination's own links).
export function committedInputDigest(cwd, sha, inputPaths) {
  const tree = trackedTree(cwd, sha);
  const included = new Map();
  const visiting = new Set();
  const evaluated = new Set();
  const remember = ({ name, mode, oid }) => included.set(name, [name, mode, oid]);
  const resolve = committedSymlinkResolver(tree, (name) => {
    const raw = git(cwd, "cat-file", "blob", tree.get(name).oid);
    const link = raw.toString("utf8");
    assert.deepEqual(Buffer.from(link), raw, "Input symlink destination must be UTF-8");
    return link;
  });
  const add = (entry) => {
    assert.ok(!visiting.has(entry.name), "Committed input follows a symlink cycle: " + entry.name);
    if (evaluated.has(entry.name)) return;
    assert.ok(
      entry.type === "blob" && ["100644", "100755", "120000"].includes(entry.mode),
      "Unsupported committed input: " + entry.name,
    );
    visiting.add(entry.name);
    if (entry.mode === "120000") {
      const target = resolve(entry.name, (name) => remember(tree.get(name)));
      if (tree.has(target)) add(tree.get(target));
      else for (const item of tree.values()) if (item.name.startsWith(target + "/")) add(item);
    }
    remember(entry);
    visiting.delete(entry.name);
    evaluated.add(entry.name);
  };
  for (const entry of tree.values())
    if (
      typeof inputPaths === "function"
        ? inputPaths(entry.name)
        : inputPaths.some((input) => matchesInput(entry.name, input))
    )
      add(entry);
  const input = [...included.keys()].sort().map((name) => included.get(name));
  return createHash("sha256")
    .update(JSON.stringify(["paseo-committed-inputs-v1", input]))
    .digest("hex");
}

export function applicationTreeDigest(cwd, sha) {
  return committedInputDigest(cwd, sha, personalApplicationInputPaths);
}

export function committedFileSha256(cwd, sha, file) {
  assert.match(sha, committedSha);
  return createHash("sha256")
    .update(git(cwd, "show", sha + ":" + file))
    .digest("hex");
}
