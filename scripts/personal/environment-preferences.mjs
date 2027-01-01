import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { availableParallelism, homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const officialDownloads = Object.freeze({
  npmRegistry: "https://registry.npmjs.org/",
  pypiIndex: "https://pypi.org/simple/",
  debianMirror: "https://deb.debian.org/debian/",
  gradleDistributionBase: "https://services.gradle.org/distributions/",
});

export function anonymousDownloadUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(name + " must be an anonymous HTTPS URL");
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[\s"'\\]/.test(value)
  )
    throw new Error(name + " must be an anonymous HTTPS URL");
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url.href;
}

function query(command, args, environment) {
  const result = spawnSync(command, args, {
    cwd: environment.HOME || environment.USERPROFILE || homedir(),
    env: environment,
    encoding: "utf8",
    timeout: 15000,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (result.error?.code === "ENOENT") return "";
  if (result.error || result.status !== 0)
    throw new Error("Cannot read host download preferences with " + path.basename(command));
  return result.stdout.trim();
}

export function hostNpmRegistry(environment = process.env) {
  const cli =
    environment.npm_execpath ||
    path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js");
  return existsSync(cli)
    ? query(process.execPath, [cli, "config", "get", "registry", "--location=user"], environment)
    : query("npm", ["config", "get", "registry", "--location=user"], environment);
}

function selectDownload(environment, names, lookup, fallback, label) {
  for (const name of names) {
    // Empty values are unspecified; use official to disable this mirror explicitly.
    const value = environment[name];
    if (value === undefined || value === "") continue;
    return {
      value:
        value === "official" && name.startsWith("PASEO_")
          ? fallback
          : anonymousDownloadUrl(value, label),
      source: "environment:" + name,
    };
  }
  const selected = lookup();
  if (selected?.value !== undefined && selected.value !== "")
    return {
      value: selected.value === "official" ? fallback : anonymousDownloadUrl(selected.value, label),
      source: selected.source,
    };
  return { value: fallback, source: "default:official" };
}

function npmPreference(environment, lookup) {
  return selectDownload(
    environment,
    ["PASEO_NPM_REGISTRY", "npm_config_registry", "NPM_CONFIG_REGISTRY"],
    () => ({ value: lookup(environment), source: "user:npm-config" }),
    officialDownloads.npmRegistry,
    "npm registry",
  );
}

export function resolveNpmRegistry(environment = process.env, lookup = hostNpmRegistry) {
  return npmPreference(environment, lookup).value;
}

// This small shared policy is also consumed by the native Gradle init script and
// the Maven settings generator. Never infer a default from an arbitrary Maven
// mirror or execute user Gradle scripts to discover addresses.
export function hostBuildDownloads(environment = process.env) {
  const home =
    (process.platform === "win32" ? environment.USERPROFILE : environment.HOME) || homedir();
  const file =
    environment.BUILD_DOWNLOADS_CONFIG ||
    path.join(environment.XDG_CONFIG_HOME || path.join(home, ".config"), "build-downloads.json");
  let policy;
  try {
    policy = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" && !environment.BUILD_DOWNLOADS_CONFIG) return {};
    // Parser errors can quote configuration contents, including misplaced credentials.
    // eslint-disable-next-line preserve-caught-error -- Do not expose raw user configuration in diagnostics.
    throw new Error("Cannot read build-downloads.json; check its path and JSON syntax");
  }
  if (
    !policy ||
    Array.isArray(policy) ||
    policy.version !== 1 ||
    Object.keys(policy).some(
      (key) =>
        ![
          "version",
          "mavenRepository",
          "gradlePluginRepository",
          "gradleDistributionBase",
        ].includes(key),
    )
  )
    throw new Error("Unsupported build-downloads.json policy");
  if (!Object.hasOwn(policy, "gradlePluginRepository"))
    throw new Error("Missing required build-downloads.json gradlePluginRepository");
  for (const key of ["mavenRepository", "gradlePluginRepository", "gradleDistributionBase"]) {
    if (!Object.hasOwn(policy, key)) continue;
    if (typeof policy[key] !== "string" || !policy[key])
      throw new Error("Invalid build-downloads.json " + key);
    if (policy[key] !== "official") anonymousDownloadUrl(policy[key], key);
  }
  return policy;
}


export function resolvePreferences({
  environment = process.env,
  npmLookup = hostNpmRegistry,
  pythonLookup = () => "",
  downloadsLookup = hostBuildDownloads,
  processors = availableParallelism(),
} = {}) {
  const cpuCount = (value, name) => {
    if (
      !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) ||
      !Number.isFinite(Number(value)) ||
      Number(value) <= 0
    )
      throw new Error(name + " must be a positive CPU count");
    return value;
  };
  const buildCpus = cpuCount(
    environment.PASEO_BUILD_CPUS || String(Math.max(2, processors - 2)),
    "PASEO_BUILD_CPUS",
  );
  const policy = downloadsLookup(environment);
  const globalPreference = (key) => () => {
    return { value: policy[key], source: "user:build-downloads.json" };
  };
  const downloads = {
    npmRegistry: npmPreference(environment, npmLookup),
    mavenRepository: selectDownload(
      environment,
      ["PASEO_MAVEN_REPOSITORY"],
      globalPreference("mavenRepository"),
      "",
      "Maven repository",
    ),
    pypiIndex: selectDownload(
      environment,
      ["PASEO_PYPI_INDEX", "UV_DEFAULT_INDEX", "UV_INDEX_URL", "PIP_INDEX_URL"],
      () => ({ value: pythonLookup(environment), source: "user:uv-pip-config" }),
      officialDownloads.pypiIndex,
      "Python index",
    ),
    debianMirror: selectDownload(
      environment,
      ["PASEO_DEBIAN_MIRROR"],
      () => null,
      officialDownloads.debianMirror,
      "Debian mirror",
    ),
    gradleDistributionBase: selectDownload(
      environment,
      ["PASEO_GRADLE_DISTRIBUTION_BASE"],
      globalPreference("gradleDistributionBase"),
      officialDownloads.gradleDistributionBase,
      "Gradle distribution base",
    ),
  };
  // A plugin-specific user choice remains independent of the general Maven override.
  downloads.gradlePluginRepository = selectDownload(
    environment,
    ["PASEO_GRADLE_PLUGIN_REPOSITORY"],
    globalPreference("gradlePluginRepository"),
    "",
    "Gradle plugin repository",
  );
  const memory = (name, fallback = "") => {
    const value = environment[name] || fallback;
    if (value && !/^[1-9]\d{0,5}[mMgG]$/.test(value))
      throw new Error(name + " must be a positive m/g memory size");
    return value;
  };
  return {
    ...Object.fromEntries(Object.entries(downloads).map(([key, choice]) => [key, choice.value])),
    sources: Object.fromEntries(
      Object.entries(downloads).map(([key, choice]) => [key, choice.source]),
    ),
    buildCpus,
    buildMemory: memory("PASEO_BUILD_MEMORY"),
    buildMemorySwap: memory("PASEO_BUILD_MEMORY_SWAP"),
    signingCpus: cpuCount(environment.PASEO_SIGN_CPUS || "2", "PASEO_SIGN_CPUS"),
    signingMemory: memory("PASEO_SIGN_MEMORY", "3g"),
  };
}

export function preferenceEnvironment(preferences) {
  return {
    PASEO_NPM_REGISTRY: preferences.npmRegistry,
    PASEO_MAVEN_REPOSITORY: preferences.mavenRepository || "official",
    PASEO_GRADLE_PLUGIN_REPOSITORY: preferences.gradlePluginRepository || "official",
    PASEO_PYPI_INDEX: preferences.pypiIndex,
    UV_INDEX_URL: preferences.pypiIndex,
    PASEO_DEBIAN_MIRROR: preferences.debianMirror,
    PASEO_GRADLE_DISTRIBUTION_BASE: preferences.gradleDistributionBase,
    PASEO_BUILD_CPUS: preferences.buildCpus,
    PASEO_BUILD_MEMORY: preferences.buildMemory,
    PASEO_BUILD_MEMORY_SWAP: preferences.buildMemorySwap,
    PASEO_SIGN_CPUS: preferences.signingCpus,
    PASEO_SIGN_MEMORY: preferences.signingMemory,
  };
}

export function preferenceBuildArgs(preferences) {
  return Object.entries({
    PASEO_NPM_REGISTRY: preferences.npmRegistry,
    PASEO_DEBIAN_MIRROR: preferences.debianMirror,
    PASEO_GRADLE_DISTRIBUTION_BASE: preferences.gradleDistributionBase,
  }).flatMap(([name, value]) => ["--build-arg", name + "=" + value]);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] || "--json";
  if (!["--json", "--shell", "--npm"].includes(mode))
    throw new Error("Unknown preference output mode");
  if (mode === "--npm") console.log(resolveNpmRegistry());
  else {
    const preferences = resolvePreferences();
    console.error("Download preferences: " + JSON.stringify(preferences));
    if (mode === "--json") console.log(JSON.stringify(preferences));
    else
      for (const [name, value] of Object.entries(preferenceEnvironment(preferences)))
        console.log("export " + name + "='" + value.replaceAll("'", "'\"'\"'") + "'");
  }
}

export function containerResourceLimits(read = readFileSync) {
  const value = (name) => {
    try {
      return read("/sys/fs/cgroup/" + name, "utf8").trim();
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  const number = (text) =>
    text && text !== "max" && Number.isSafeInteger(Number(text)) ? Number(text) : null;
  const cpu = value("cpu.max")?.split(/\s+/);
  return {
    cpus:
      cpu && number(cpu[0]) !== null && Number(cpu[1]) > 0 ? Number(cpu[0]) / Number(cpu[1]) : null,
    memoryBytes: number(value("memory.max")),
    swapBytes: number(value("memory.swap.max")),
  };
}
