import assert from "node:assert/strict";
import { once } from "node:events";
import {
  atomicJson,
  processIdentity,
  processDisposition,
  portAvailable,
} from "./verification-resources.mjs";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, writeFile, rm, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { finished } from "node:stream/promises";
import { localCliScratch } from "./cli-platform.mjs";
import { smokeCli } from "./smoke-cli.mjs";

export async function startRegistry(directory, scratch, diagnosticsDirectory) {
  const readyFile = path.join(scratch, "ready.json");
  const log = createWriteStream(path.join(diagnosticsDirectory ?? scratch, "fixture.log"), {
    flags: "wx",
  });
  const child = spawn(
    process.execPath,
    [
      fileURLToPath(new URL("./verification-child.mjs", import.meta.url)),
      fileURLToPath(new URL("./fixture-registry.mjs", import.meta.url)),
      directory,
      readyFile,
    ],
    {
      env: { ...process.env, PASEO_VERIFICATION_START_HANDSHAKE: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  let spawnError, identity, port;
  const closed = once(child, "close");
  child.once("error", (error) => {
    spawnError = error;
  });
  log.on("error", (error) => {
    spawnError = error;
  });
  try {
    await once(child, "spawn");
    if (["linux", "win32"].includes(process.platform)) {
      identity = processIdentity(child.pid);
      assert.ok(identity, "Cannot establish fixture registry birth");
      atomicJson(path.join(diagnosticsDirectory ?? scratch, "registry-owner.json"), {
        identity,
        scratch,
      });
    }
    child.stdin.on("error", (error) => {
      spawnError = error;
    });
    child.stdin.end("PASEO_VERIFICATION_START\n");
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) child.kill();
    await closed.catch(() => {});
    log.end();
    await finished(log);
    throw error;
  }
  return {
    async ready(signal) {
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        signal?.throwIfAborted();
        if (spawnError) throw spawnError;
        if (child.exitCode !== null) throw new Error("Fixture registry exited before ready");
        try {
          const state = JSON.parse(await readFile(readyFile, "utf8"));
          port = Number(new URL(state.registry).port);
          if (identity)
            atomicJson(path.join(diagnosticsDirectory ?? scratch, "registry-owner.json"), {
              identity,
              port,
              scratch,
            });
          return state;
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error("Fixture registry did not become ready");
    },
    async close() {
      let forced = false;
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        const exited = new Promise((resolve) => child.once("close", resolve));
        child.kill("SIGTERM");
        const timer = setTimeout(() => {
          forced = true;
          child.kill("SIGKILL");
        }, 15000);
        await exited;
        clearTimeout(timer);
      }
      if (identity && !["gone", "replaced", "prior-boot"].includes(processDisposition(identity)))
        forced = true;
      if (port && !(await portAvailable(port))) forced = true;
      log.end();
      await finished(log);
      if (diagnosticsDirectory) {
        await writeFile(
          path.join(diagnosticsDirectory, "registry-cleanup.json"),
          JSON.stringify(
            {
              schemaVersion: 1,
              kind: "fixture-registry-cleanup",
              status: forced ? "failed" : "passed",
              closed: child.exitCode !== null || child.signalCode !== null || !child.pid,
              pid: child.pid ?? null,
              identity: identity ?? null,
              port: port ?? null,
              scratch,
            },
            null,
            2,
          ) + "\n",
          { flag: "wx" },
        );
        await rm(scratch, { recursive: true, force: true });
      }
      return !forced;
    },
  };
}

export async function validateNpm(
  directoryArg,
  reportArg,
  { signal, diagnosticsDirectory, cacheDirectory, cacheSeeded = false } = {},
) {
  if (!directoryArg || !reportArg)
    throw new Error("Usage: validate-npm <candidate-directory> <report-file>");
  const directory = path.resolve(directoryArg),
    reportFile = path.resolve(reportArg);
  const info = JSON.parse(await readFile(path.join(directory, "manifest-npm.json"), "utf8"));
  const expectedHash = process.env.PASEO_NPM_CANDIDATE_MANIFEST_SHA256;
  if (expectedHash) {
    const actual = createHash("sha256")
      .update(await readFile(path.join(directory, "manifest-npm.json")))
      .digest("hex");
    if (
      actual !== expectedHash ||
      String(info.githubRunId) !== process.env.PASEO_NPM_CANDIDATE_RUN_ID
    )
      throw new Error("Candidate manifest/Run identity mismatch");
  }
  const scratch = await mkdtemp(path.join(await localCliScratch(os.tmpdir()), "paseo-registry-"));
  const fixture = await startRegistry(directory, scratch, diagnosticsDirectory);
  let report, failure;
  try {
    const state = await fixture.ready(signal);
    if (state.sourceSha !== info.sourceSha) throw new Error("Fixture source mismatch");
    const cli = info.packages.find((p) => p.key === "cli");
    const validation = await smokeCli(path.join(directory, cli.file), info, state.registry, {
      signal,
      cacheDirectory,
      cacheSeeded,
      cleanupFile: diagnosticsDirectory
        ? path.join(diagnosticsDirectory, "cli-cleanup.json")
        : undefined,
    });
    report = {
      schemaVersion: 1,
      sourceSha: info.sourceSha,
      version: info.version,
      lockSha256: info.lockSha256,
      githubRunId: info.githubRunId ?? null,
      marker: info.marker ?? null,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      candidateAssets: info.assets,
      validation,
    };
  } catch (error) {
    failure = error;
  } finally {
    if (!(await fixture.close())) failure ??= new Error("Registry cleanup timed out");
  }
  if (failure) {
    console.error(`Fixture diagnostics retained at ${diagnosticsDirectory ?? scratch}`);
    throw failure;
  }
  await mkdir(path.dirname(reportFile), { recursive: true });
  await writeFile(
    reportFile,
    JSON.stringify({ ...report, registryCleanup: "passed" }, null, 2) + "\n",
    { flag: "wx" },
  );
  await rm(scratch, { recursive: true, force: true });
  console.log(`Online npm validation passed: ${reportFile}`);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await validateNpm(...process.argv.slice(2));
