import { createHash } from "node:crypto";
import path from "node:path";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { personalRepository } from "./trusted-source.mjs";

export const npmPackages = ["protocol", "client", "plugin", "server", "cli"];
export const npmName = (key) => `@yinaoxiong/paseo-${key}`;
export const npmVersion = (base, revision) => `${base}-personal.${revision}`;

export function npmManifest(original, version, upstream) {
  const manifest = structuredClone(original);
  const key = manifest.name.replace("@getpaseo/", "");
  if (!npmPackages.includes(key)) throw new Error(`Unexpected private package ${key}`);
  manifest.name = npmName(key);
  manifest.version = version;
  // Published npm packages identify their actual source repository, even when it is private.
  manifest.repository = {
    type: "git",
    url: `git+https://github.com/${personalRepository}.git`,
    directory: `packages/${key}`,
  };
  for (const field of [
    "scripts",
    "devDependencies",
    "overrides",
    "workspaces",
    "os",
    "cpu",
    "libc",
    "private",
    "bundledDependencies",
    "bundleDependencies",
  ])
    delete manifest[field];
  manifest.dependencies ??= {};
  for (const section of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      const internal = name.replace("@getpaseo/", "");
      if (name.startsWith("@getpaseo/") && npmPackages.includes(internal)) {
        // Preserve canonical SDK imports. Alias is a dependency spec, not a peer range.
        manifest.dependencies[name] = `npm:${npmName(internal)}@${version}`;
        if (section === "peerDependencies") {
          delete manifest.peerDependencies[name];
          delete manifest.peerDependenciesMeta?.[name];
        } else if (section === "optionalDependencies")
          manifest.optionalDependencies[name] = manifest.dependencies[name];
      } else if (name === "@getpaseo/relay" || name === "@getpaseo/highlight")
        manifest[section][name] = upstream;
      else if (!spec) throw new Error(`Empty dependency ${name}`);
    }
  }
  manifest.engines = { ...manifest.engines, node: ">=24 <25" };
  manifest.publishConfig = {
    registry: "https://registry.npmjs.org/",
    access: "public",
    tag: "latest",
  };
  manifest.files = [...(manifest.files ?? []), "build-info.json"];
  if (key === "server") manifest.bundleDependencies = ["@opencode-ai/sdk"];
  return manifest;
}

export function pinDirectDependencies(manifest, key, sourceLock) {
  for (const section of ["dependencies", "optionalDependencies"]) {
    for (const [name, spec] of Object.entries(manifest[section] ?? {})) {
      if (name.startsWith("@getpaseo/") || spec.startsWith("npm:")) continue;
      const entry =
        sourceLock.packages[`packages/${key}/node_modules/${name}`] ??
        sourceLock.packages[`node_modules/${name}`];
      if (!entry?.version) throw new Error(`Missing source lock entry for ${key}/${name}`);
      manifest[section][name] = entry.version;
    }
  }
  return manifest;
}

// CLI is bundled by esbuild into hashed dist/chunks/*.js with minified identifiers,
// so CLI rules match across dist/**/*.js and fail closed if any required rule misses.
const rebrandRules = [
  {
    id: "cli:daemon-server-package",
    key: "cli",
    pathPattern: /^dist\/.*\.(?:js|mjs)$/,
    pattern: /(\.name\s*!==\s*)"@getpaseo\/server"/g,
    replace: '$1"@yinaoxiong/paseo-server"',
  },
  {
    id: "cli:plugin-scaffold-dep",
    key: "cli",
    pathPattern: /^dist\/.*\.(?:js|mjs)$/,
    pattern: /(devDependencies\s*:\s*\{\s*"@getpaseo\/plugin"\s*:\s*)([A-Za-z_$][\w$]*)(\s*,)/g,
    replace: '$1"npm:@yinaoxiong/paseo-plugin@" + $2$3',
  },
  {
    id: "server:daemon-version",
    key: "server",
    exactPath: "dist/server/server/daemon-version.js",
    needle: 'SERVER_PACKAGE_NAME = "@getpaseo/server"',
    replacement: 'SERVER_PACKAGE_NAME = "@yinaoxiong/paseo-server"',
  },
  {
    id: "server:terminal-cli-path",
    key: "server",
    exactPath: "dist/server/terminal/paseo-cli-path.js",
    needle: 'PASEO_CLI_BIN_ENTRY = "@getpaseo/cli/bin/paseo"',
    replacement: 'PASEO_CLI_BIN_ENTRY = "@yinaoxiong/paseo-cli/bin/paseo"',
  },
  {
    id: "server:scripts-terminal-cli-path",
    key: "server",
    exactPath: "dist/src/terminal/paseo-cli-path.js",
    needle: 'PASEO_CLI_BIN_ENTRY = "@getpaseo/cli/bin/paseo"',
    replacement: 'PASEO_CLI_BIN_ENTRY = "@yinaoxiong/paseo-cli/bin/paseo"',
  },
  {
    id: "server:terminal-worker-cli-path",
    key: "server",
    exactPath: "dist/server/terminal-worker/terminal-worker.mjs",
    needle: 'PASEO_CLI_BIN_ENTRY = "@getpaseo/cli/bin/paseo"',
    replacement: 'PASEO_CLI_BIN_ENTRY = "@yinaoxiong/paseo-cli/bin/paseo"',
  },
  {
    id: "server:npm-global-cli",
    key: "server",
    exactPath: "dist/server/server/session/daemon/npm-global-cli.js",
    needle: 'PASEO_CLI_PACKAGE = "@getpaseo/cli"',
    replacement: 'PASEO_CLI_PACKAGE = "@yinaoxiong/paseo-cli"',
  },
];

function applyRule(rule, content) {
  if (rule.pattern) {
    let matches = 0;
    const edited = content.replace(rule.pattern, (...args) => {
      matches++;
      const groups = args.slice(1, -2);
      return rule.replace.replace(/\$(\d+)/g, (_, index) => groups[Number(index) - 1] ?? "");
    });
    return { edited, matches };
  }
  const parts = content.split(rule.needle);
  return { edited: parts.join(rule.replacement), matches: parts.length - 1 };
}

function applyRebrandRules(key, relative, content, counts = null) {
  const normalized = relative.split(path.sep).join("/");
  let edited = content;
  for (const rule of rebrandRules) {
    if (rule.key !== key) continue;
    const exactMatch = rule.exactPath === normalized;
    const patternMatch = rule.pathPattern ? rule.pathPattern.test(normalized) : false;
    if (!exactMatch && !patternMatch) continue;
    const result = applyRule(rule, edited);
    if (exactMatch && counts === null && result.matches === 0)
      throw new Error(`Missing expected executable identity ${rule.id} in ${key}/${normalized}`);
    if (counts && result.matches > 0)
      counts.set(rule.id, (counts.get(rule.id) ?? 0) + result.matches);
    edited = result.edited;
  }
  return edited;
}

export function rebrandExecutable(key, relative, content) {
  return applyRebrandRules(key, relative, content);
}

// Agent instructions and caches are source metadata, never npm runtime payload.
// Exclude them while copying into the producer-owned stage; runtime symlinks
// still reach the executable scanner and are rejected before packing.
export function includeNpmStagingPath(file) {
  return !["node_modules", ".turbo", ".cache", "coverage", "AGENTS.md", "CLAUDE.md"].includes(
    path.basename(file),
  );
}

// Only a producer's owned staging tree is passed here, never the source checkout.
export async function rebrandPackageExecutables(key, root) {
  const required = rebrandRules.filter((rule) => rule.key === key);
  const counts = new Map(required.map((rule) => [rule.id, 0]));
  const changes = new Map();
  async function walk(relative) {
    for (const entry of await readdir(path.join(root, relative), {
      withFileTypes: true,
    })) {
      const next = path.join(relative, entry.name);
      if (entry.isSymbolicLink()) throw new Error("Linked staged executable input: " + next);
      if (entry.isDirectory()) await walk(next);
      else if (/\.(?:js|mjs)$/.test(entry.name)) {
        const file = path.join(root, next),
          original = await readFile(file, "utf8");
        const edited = applyRebrandRules(key, next, original, counts);
        if (edited !== original) changes.set(file, edited);
      }
    }
  }
  await walk("");
  for (const rule of required) {
    const matched = counts.get(rule.id) ?? 0;
    if (matched === 0) throw new Error(`Missing expected executable identity ${rule.id} in ${key}`);
    if (matched > 1)
      throw new Error(
        `Duplicate executable identity ${rule.id} in ${key} (matched ${matched}, expected 1)`,
      );
  }
  for (const [file, content] of changes) await writeFile(file, content);
}

export function hashBytes(bytes, algorithm = "sha256") {
  return createHash(algorithm).update(bytes).digest("hex");
}

export function assertPackageFiles(files) {
  for (const file of files) {
    if (
      file.path
        .split("/")
        .some((part) =>
          [
            ".git",
            ".planning",
            ".devcontainer",
            ".paseo",
            ".secrets",
            ".env",
            "id_rsa",
            "id_ed25519",
          ].includes(part),
        ) ||
      /\.(?:jks|keystore|p12|pfx)$/.test(file.path)
    )
      throw new Error(`Forbidden npm package file ${file.path}`);
    if (
      file.path.split("/").includes("node_modules") &&
      !file.path.includes("node_modules/@opencode-ai/sdk/")
    )
      throw new Error(`Unexpected bundled dependency ${file.path}`);
    if (/\.(?:node|dll|exe|dylib|so)$/.test(file.path))
      throw new Error(`Native binary in universal npm package ${file.path}`);
  }
}
