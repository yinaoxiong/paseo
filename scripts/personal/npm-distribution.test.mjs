import {
  assertPackageFiles,
  npmManifest,
  npmPackages,
  pinDirectDependencies,
  rebrandExecutable,
  rebrandPackageExecutables,
  includeNpmStagingPath,
} from "./npm-distribution.mjs";
import { mirrorNpmMetadata, npmDownloadUrl, npmRegistry } from "./npm-registry.mjs";
import { repoRoot } from "./test-support/paths.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { cp, symlink, lstat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// S-CI-0028; original ci-workflow.test.mjs:1223; retain before T009 disposition.
test("npm mirror routing preserves integrity and unrelated archive locations", () => {
  const registry = npmRegistry("https://mirror.example.test/npm");
  const official = "https://registry.npmjs.org/@scope/pkg/-/pkg-1.0.0.tgz";
  const dist = {
    tarball: official,
    integrity: "sha512-original",
    shasum: "original",
  };
  const metadata = { versions: { "1.0.0": { dist: { ...dist } } } };
  mirrorNpmMetadata(metadata, registry);
  assert.deepEqual(metadata.versions["1.0.0"].dist, {
    ...dist,
    tarball: "https://mirror.example.test/npm/@scope/pkg/-/pkg-1.0.0.tgz",
  });
  assert.equal(
    npmDownloadUrl("https://example.com/archive.tgz", registry),
    "https://example.com/archive.tgz",
  );
  const authenticated = new URL("https://example.com/");
  authenticated.username = "fixture";
  authenticated.password = "fixture";
  assert.throws(() => npmRegistry(authenticated.href), /anonymous HTTPS/);
  assert.throws(() => npmRegistry("http://example.com/"), /anonymous HTTPS/);
});

// S-CI-0092; original ci-workflow.test.mjs:4177; retain before T009 disposition.
test("npm fork keeps canonical imports, moves internal peers to explicit aliases and reuses upstream leaves", () => {
  const result = npmManifest(
    {
      name: "@getpaseo/plugin",
      version: "0.11.0",
      files: ["dist"],
      scripts: { install: "bad" },
      peerDependencies: {
        "@getpaseo/client": "0.11.0",
        "@getpaseo/protocol": "0.11.0",
        react: "~19.1.0",
      },
      dependencies: { "@getpaseo/relay": "*", "@getpaseo/highlight": "*" },
    },
    "0.11.0-personal.1",
    "0.11.0",
  );
  assert.equal(result.name, "@yinaoxiong/paseo-plugin");
  for (const key of ["protocol", "client", "plugin", "server", "cli"]) {
    const staged = npmManifest(
      { name: `@getpaseo/${key}`, version: "0.11.0" },
      "0.11.0-personal.1",
      "0.11.0",
    );
    assert.deepEqual(staged.repository, {
      type: "git",
      url: "git+https://github.com/yinaoxiong/paseo.git",
      directory: `packages/${key}`,
    });
  }
  assert.equal(
    result.dependencies["@getpaseo/client"],
    "npm:@yinaoxiong/paseo-client@0.11.0-personal.1",
  );
  assert.equal(
    result.dependencies["@getpaseo/protocol"],
    "npm:@yinaoxiong/paseo-protocol@0.11.0-personal.1",
  );
  assert.deepEqual(result.peerDependencies, { react: "~19.1.0" });
  assert.equal(result.dependencies["@getpaseo/relay"], "0.11.0");
  assert.equal(result.dependencies["@getpaseo/highlight"], "0.11.0");
  assert.equal(result.scripts, undefined);
  assert.equal(result.os, undefined);
  assert.equal(result.cpu, undefined);
});

// S-CI-0093; original ci-workflow.test.mjs:4222; retain before T009 disposition.
test("npm executable identity changes do not rewrite canonical plugin imports", () => {
  const input =
    'import { start } from "@getpaseo/server/daemon-control"; if (packageJson.name !== "@getpaseo/server") return null;';
  const result = rebrandExecutable("cli", "dist/commands/daemon/local-daemon.js", input);
  assert.match(result, /from "@getpaseo\/server\/daemon-control"/);
  assert.match(result, /packageJson.name !== "@yinaoxiong\/paseo-server"/);
  assert.equal(
    rebrandExecutable(
      "server",
      "dist/server/server/plugins/plugin-sdk-specifiers.js",
      '"@getpaseo/plugin/server"',
    ),
    '"@getpaseo/plugin/server"',
  );
  assert.equal(
    rebrandExecutable("cli", "dist/commands/daemon/local-daemon.js", "unrelated legacy content"),
    "unrelated legacy content",
  );
  const manifest = {
    dependencies: {
      zod: "^4.0.0",
      "@getpaseo/client": "npm:@yinaoxiong/paseo-client@0.11.0-personal.1",
    },
  };
  const pluginManifest = JSON.parse(
    readFileSync(new URL("packages/plugin/package.json", repoRoot), "utf8"),
  );
  const { zod } = pluginManifest.peerDependencies;
  assert.match(zod, /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/);
  pinDirectDependencies(manifest, "cli", {
    packages: { "node_modules/zod": { version: zod } },
  });
  assert.equal(manifest.dependencies.zod, zod);
  assert.throws(
    () => assertPackageFiles([{ path: "node_modules/node-pty/build/pty.node" }]),
    /Unexpected bundled/,
  );
  assert.doesNotThrow(() =>
    assertPackageFiles([{ path: "node_modules/@opencode-ai/sdk/dist/index.js" }]),
  );
  assert.doesNotThrow(() =>
    assertPackageFiles([{ path: "dist/server/web-ui/assets/__node_modules/react/icon.png" }]),
  );
});

// S-CI-0163; original ci-workflow.test.mjs:6931; retain before T009 disposition.
test("personal staging preserves current exports and official-only package versions", () => {
  const root = JSON.parse(readFileSync(new URL("package.json", repoRoot)));
  const lock = JSON.parse(readFileSync(new URL("package-lock.json", repoRoot)));
  const upstream = JSON.parse(readFileSync(new URL("packages/relay/package.json", repoRoot)));
  assert.match(root.version, /^\d+\.\d+\.\d+-personal\.[1-9]\d{0,2}$/);
  assert.equal(root.version.split("-")[0], upstream.version);
  for (const key of npmPackages) {
    const source = JSON.parse(readFileSync(new URL(`packages/${key}/package.json`, repoRoot)));
    assert.equal(source.name, `@getpaseo/${key}`);
    assert.equal(source.version, root.version);
    const before = JSON.stringify(source);
    const staged = pinDirectDependencies(
      npmManifest(source, root.version, upstream.version),
      key,
      lock,
    );
    assert.equal(JSON.stringify(source), before);
    assert.deepEqual(staged.exports, source.exports);
    assert.equal(staged.name, `@yinaoxiong/paseo-${key}`);
    assert.equal(staged.version, root.version);
    for (const official of ["relay", "highlight"])
      if (source.dependencies?.[`@getpaseo/${official}`])
        assert.equal(staged.dependencies[`@getpaseo/${official}`], upstream.version);
  }
});

test("private npm staging rewrites all server executable identities and fails closed when any rule is missing", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "paseo-personal-worker-identities-"));
  const fixtures = [
    [
      "dist/server/server/daemon-version.js",
      'const SERVER_PACKAGE_NAME = "@getpaseo/server";',
      'const SERVER_PACKAGE_NAME = "@yinaoxiong/paseo-server";',
    ],
    [
      "dist/server/terminal/paseo-cli-path.js",
      'const PASEO_CLI_BIN_ENTRY = "@getpaseo/cli/bin/paseo";',
      'const PASEO_CLI_BIN_ENTRY = "@yinaoxiong/paseo-cli/bin/paseo";',
    ],
    [
      "dist/src/terminal/paseo-cli-path.js",
      'const PASEO_CLI_BIN_ENTRY = "@getpaseo/cli/bin/paseo";',
      'const PASEO_CLI_BIN_ENTRY = "@yinaoxiong/paseo-cli/bin/paseo";',
    ],
    [
      "dist/server/terminal-worker/terminal-worker.mjs",
      'const PASEO_CLI_BIN_ENTRY = "@getpaseo/cli/bin/paseo";',
      'const PASEO_CLI_BIN_ENTRY = "@yinaoxiong/paseo-cli/bin/paseo";',
    ],
    [
      "dist/server/server/session/daemon/npm-global-cli.js",
      'export const PASEO_CLI_PACKAGE = "@getpaseo/cli";',
      'export const PASEO_CLI_PACKAGE = "@yinaoxiong/paseo-cli";',
    ],
  ];
  try {
    for (const [file, input] of fixtures) {
      mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      writeFileSync(path.join(root, file), input);
    }
    const sdk = path.join(root, "dist/server/server/plugins/plugin-sdk-specifiers.js");
    mkdirSync(path.dirname(sdk), { recursive: true });
    writeFileSync(sdk, 'export const specifier = "@getpaseo/plugin/server";');
    await rebrandPackageExecutables("server", root);
    for (const [file, , expected] of fixtures)
      assert.equal(readFileSync(path.join(root, file), "utf8"), expected);
    assert.equal(readFileSync(sdk, "utf8"), 'export const specifier = "@getpaseo/plugin/server";');
    // A fresh producer stage with changed or missing compiled files still fails closed.
    const bad = path.join(root, "bad");
    mkdirSync(path.join(bad, "dist/server/terminal"), { recursive: true });
    writeFileSync(path.join(bad, fixtures[1][0]), "unexpected compiled input");
    await assert.rejects(
      rebrandPackageExecutables("server", bad),
      /Missing expected executable identity/,
    );
    const incomplete = path.join(root, "incomplete");
    for (const [file, input] of fixtures.slice(0, -1)) {
      mkdirSync(path.dirname(path.join(incomplete, file)), { recursive: true });
      writeFileSync(path.join(incomplete, file), input);
    }
    await assert.rejects(
      rebrandPackageExecutables("server", incomplete),
      /Missing expected executable identity server:npm-global-cli/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("private npm staging rewrites minified esbuild CLI chunks and fails closed on missed or duplicate matches", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "paseo-personal-cli-chunks-"));
  try {
    const chunks = path.join(root, "dist/chunks");
    mkdirSync(chunks, { recursive: true });
    const legacy = path.join(root, "dist/commands/daemon/local-daemon.js");
    mkdirSync(path.dirname(legacy), { recursive: true });
    writeFileSync(legacy, "export const legacyCommand = true;");
    const daemonChunk = path.join(chunks, "chunk-ZYJWZL5K.js");
    const pluginChunk = path.join(chunks, "plugin-3WOURRPY.js");
    writeFileSync(
      daemonChunk,
      'import{startDaemonInstance as l}from"@getpaseo/server/daemon-control";function f(e){if(JSON.parse(c(n,"utf-8")).name!=="@getpaseo/server")return null;return e}function g(){return p.resolve("@getpaseo/server")}',
    );
    writeFileSync(
      pluginChunk,
      'function mk(o){return{scripts:{typecheck:"tsc --noEmit"},devDependencies:{"@getpaseo/plugin":o,"@tanstack/react-query":"^5.90.11"}}}',
    );
    await rebrandPackageExecutables("cli", root);
    assert.equal(readFileSync(legacy, "utf8"), "export const legacyCommand = true;");
    const daemonAfter = readFileSync(daemonChunk, "utf8");
    assert.match(daemonAfter, /from"@getpaseo\/server\/daemon-control"/);
    assert.match(daemonAfter, /p\.resolve\("@getpaseo\/server"\)/);
    assert.match(daemonAfter, /\.name!=="@yinaoxiong\/paseo-server"/);
    const pluginAfter = readFileSync(pluginChunk, "utf8");
    assert.match(
      pluginAfter,
      /devDependencies:\{"@getpaseo\/plugin":"npm:@yinaoxiong\/paseo-plugin@" \+ o,"@tanstack\/react-query"/,
    );

    const missingPlugin = path.join(root, "missing-plugin");
    mkdirSync(path.join(missingPlugin, "dist/chunks"), { recursive: true });
    writeFileSync(
      path.join(missingPlugin, "dist/chunks/chunk-ABC.js"),
      'if(pkg.name!=="@getpaseo/server")return null;',
    );
    await assert.rejects(
      rebrandPackageExecutables("cli", missingPlugin),
      /Missing expected executable identity cli:plugin-scaffold-dep/,
    );
    const duplicate = path.join(root, "duplicate");
    mkdirSync(path.join(duplicate, "dist/chunks"), { recursive: true });
    const rule = 'if(pkg.name!=="@getpaseo/server")return null;';
    const first = path.join(duplicate, "dist/chunks/chunk-A.js");
    writeFileSync(first, rule);
    writeFileSync(path.join(duplicate, "dist/chunks/chunk-B.js"), rule);
    writeFileSync(
      path.join(duplicate, "dist/chunks/chunk-C.js"),
      'function f(v){return{devDependencies:{"@getpaseo/plugin":v,"dep":"1"}}}',
    );
    await assert.rejects(
      rebrandPackageExecutables("cli", duplicate),
      /Duplicate executable identity cli:daemon-server-package.*matched 2/,
    );
    assert.equal(readFileSync(first, "utf8"), rule);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "npm staging omits instruction symlinks but still rejects a linked runtime executable",
  { skip: process.platform === "win32" },
  async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "paseo-npm-instruction-stage-"));
    const source = path.join(root, "source"),
      staged = path.join(root, "staged");
    try {
      mkdirSync(path.join(source, "dist"), { recursive: true });
      const outside = path.join(root, "instructions.md");
      writeFileSync(outside, "producer source instructions");
      await symlink(outside, path.join(source, "AGENTS.md"));
      writeFileSync(path.join(source, "CLAUDE.md"), "source metadata");
      writeFileSync(path.join(source, "dist/index.js"), "export const value = 1;");
      await cp(source, staged, {
        recursive: true,
        filter: includeNpmStagingPath,
      });
      await assert.rejects(lstat(path.join(staged, "AGENTS.md")), {
        code: "ENOENT",
      });
      await assert.rejects(lstat(path.join(staged, "CLAUDE.md")), {
        code: "ENOENT",
      });
      await rebrandPackageExecutables("protocol", staged);
      assert.equal(
        readFileSync(path.join(staged, "dist/index.js"), "utf8"),
        "export const value = 1;",
      );
      assert.equal(readFileSync(outside, "utf8"), "producer source instructions");
      assert.equal((await lstat(path.join(source, "AGENTS.md"))).isSymbolicLink(), true);
      await symlink(path.join(staged, "dist/index.js"), path.join(staged, "dist/linked.js"));
      await assert.rejects(
        rebrandPackageExecutables("protocol", staged),
        /Linked staged executable input/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
