import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export function atomicJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
export function readJson(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}
export function powershellJson(script) {
  const prefix =
    "$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.UTF8Encoding]::new();";
  return JSON.parse(
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(prefix + script, "utf16le").toString("base64"),
      ],
      { encoding: "utf8", windowsHide: true, timeout: 20000, stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
}
let cachedBoot;
export function bootIdentity() {
  if (cachedBoot) return cachedBoot;
  if (process.platform === "linux")
    cachedBoot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  else if (process.platform === "win32")
    cachedBoot = powershellJson(
      "ConvertTo-Json -InputObject ((Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToUniversalTime().ToString('O')) -Compress",
    );
  else throw new Error("Boot identity requires an explicit platform adapter");
  return cachedBoot;
}

export function processNamespace() {
  return process.platform === "linux"
    ? readlinkSync("/proc/self/ns/pid")
    : `${process.platform}:${os.hostname()}`;
}
export function parseProcIdentity(pid, stat, bootId, namespace) {
  const fields = stat
    .slice(stat.lastIndexOf(")") + 2)
    .trim()
    .split(/\s+/);
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && fields.length >= 20);
  assert.match(fields[19], /^\d+$/);
  return {
    pid,
    started: fields[19],
    parent: Number(fields[1]),
    state: fields[0],
    bootId,
    namespace,
  };
}
export function processIdentity(
  pid,
  {
    bootId = bootIdentity(),
    read = readFileSync,
    platform = process.platform,
    windows = powershellJson,
  } = {},
) {
  assert.ok(Number.isSafeInteger(pid) && pid > 0);
  if (platform === "linux") {
    try {
      return parseProcIdentity(pid, read(`/proc/${pid}/stat`, "utf8"), bootId, processNamespace());
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ESRCH") return null;
      throw error;
    }
  }
  assert.equal(platform, "win32", "Process birth identity requires a platform adapter");
  const row = windows(
    `$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}'; if($p){ConvertTo-Json -Compress -InputObject @{pid=[int]$p.ProcessId;parent=[int]$p.ParentProcessId;started=$p.CreationDate.ToUniversalTime().ToString('O')}}else{'null'}`,
  );
  return row ? { ...row, bootId, namespace: processNamespace() } : null;
}
export function sameProcess(a, b) {
  return Boolean(
    a &&
    b &&
    a.pid === b.pid &&
    a.started === b.started &&
    a.bootId === b.bootId &&
    a.namespace === b.namespace,
  );
}
export function processDisposition(expected, read = processIdentity) {
  if (expected.bootId !== bootIdentity()) return "prior-boot";
  if (expected.namespace && expected.namespace !== processNamespace()) return "scope-mismatch";
  const live = read(expected.pid);
  if (!live) return "gone";
  if (live.bootId !== expected.bootId) return "prior-boot";
  if (!sameProcess(expected, live)) return "replaced";
  return live.state === "Z" ? "zombie" : "alive";
}
export function ownedFdLinks(
  expected,
  { identity = processIdentity, list = readdirSync, link = readlinkSync } = {},
) {
  const before = identity(expected.pid);
  if (!before || (sameProcess(expected, before) && before.state === "Z"))
    return { status: "exited", links: [] };
  assert.ok(sameProcess(expected, before), "Process identity changed before FD observation");
  try {
    const directory = `/proc/${expected.pid}/fd`;
    const links = [];
    for (const name of list(directory)) {
      try {
        links.push(link(path.join(directory, name)));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    const after = identity(expected.pid);
    assert.ok(
      !after || sameProcess(expected, after),
      "Process identity changed during FD observation",
    );
    return { status: !after || after.state === "Z" ? "exited" : "observed", links };
  } catch (error) {
    if (!["ENOENT", "ESRCH", "EACCES"].includes(error.code)) throw error;
    const after = identity(expected.pid);
    if (!after || (sameProcess(expected, after) && after.state === "Z"))
      return { status: "exited", links: [], race: error.code };
    // EACCES on a live process is an observer failure, never proof of exit.
    throw error;
  }
}
export function portAvailable(port, host = "127.0.0.1") {
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  const { promise, resolve, reject } = Promise.withResolvers();
  const server = net.createServer();
  server.once("error", (error) => {
    if (error.code === "EADDRINUSE") resolve(false);
    else reject(error);
  });
  server.listen({ host, port, exclusive: true }, () =>
    server.close((error) => {
      if (error) reject(error);
      else resolve(true);
    }),
  );
  return promise;
}

export function ensureOwnedDirectory(directory, owner) {
  assert.ok(owner.runId && owner.nonce && owner.sessionId && owner.bootId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (let cursor = path.resolve(directory); ; cursor = path.dirname(cursor)) {
    assert.ok(!lstatSync(cursor).isSymbolicLink(), "Owned directory has a symlink ancestor");
    if (path.dirname(cursor) === cursor) break;
  }
  const file = path.join(directory, "owner.json");
  try {
    const fd = openSync(file, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(owner) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    assert.deepEqual(readJson(file), owner, "Directory belongs to another run/session");
  }
}
export function registerResource(directory, owner, resource) {
  ensureOwnedDirectory(directory, owner);
  assert.ok(
    [
      "process",
      "port",
      "directory",
      "container",
      "volume",
      "adb",
      "avd",
      "sandbox",
      "lock",
    ].includes(resource.kind),
  );
  assert.equal(typeof resource.id, "string");
  assert.ok(resource.id.length > 0);
  if (resource.kind === "process")
    assert.ok(resource.identity?.pid && resource.identity.started && resource.identity.bootId);
  const file = path.join(directory, "resources.json");
  let records;
  try {
    records = readJson(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    records = [];
  }
  const existing = records.find((r) => r.kind === resource.kind && r.id === resource.id);
  if (existing) assert.deepEqual(existing, resource, "Resource identity cannot be rebound");
  else {
    records.push(resource);
    atomicJson(file, records);
  }
  return resource;
}

