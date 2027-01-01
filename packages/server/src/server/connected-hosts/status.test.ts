/* eslint-disable paseo/require-poll-timeout, paseo/no-raw-temp-fs */
import { afterEach, expect, test, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConnectedHosts } from "./index.js";
import type {
  ConnectionState,
  DaemonHelloRejection,
} from "@getpaseo/client/internal/daemon-client";

// Keep real persistence, but gate rename to deterministically interleave transport
// events with an atomic management write. The client adapter controls handshake
// delivery; direct and encrypted transports are covered by the integration suite.
interface ControlledClient {
  isConnected: boolean;
  helloRejection: DaemonHelloRejection | null;
  info: Record<string, unknown> | null;
  emit(state: ConnectionState): void;
  getLastServerInfoMessage(): Record<string, unknown> | null;
  close: ReturnType<typeof vi.fn>;
}
interface Control {
  clients: ControlledClient[];
  beforeRename: null | (() => Promise<void>);
}
const control = vi.hoisted<Control>(() => ({
  clients: [],
  beforeRename: null,
}));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return {
    ...fs,
    rename: async (...args: Parameters<typeof fs.rename>) => {
      await control.beforeRename?.();
      return fs.rename(...args);
    },
  };
});
vi.mock("@getpaseo/client/node", async (original) => {
  const actual = await original<typeof import("@getpaseo/client/node")>();
  return {
    ...actual,
    createHostClient: () => {
      let listener: (state: ConnectionState) => void = () => {};
      const client = {
        isConnected: false,
        helloRejection: null as DaemonHelloRejection | null,
        info: null as Record<string, unknown> | null,
        getLastServerInfoMessage() {
          return this.info;
        },
        subscribeConnectionStatus(next: typeof listener) {
          listener = next;
          listener({ status: "disconnected" });
          return () => {};
        },
        emit(state: ConnectionState) {
          this.isConnected = state.status === "connected";
          if (!this.isConnected) this.info = null;
          listener(state);
        },
        connect: vi.fn(async () => {}),
        close: vi.fn(async () => {
          client.emit({ status: "disposed" });
        }),
        setReconnectEnabled: vi.fn(),
      };
      control.clients.push(client);
      return client;
    },
  };
});
const actor = { sourceId: "owner", manageSources: true };
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  control.beforeRename = null;
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  control.clients.length = 0;
});
async function registry() {
  const home = await mkdtemp(join(tmpdir(), "paseo-host-status-"));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const hosts = new ConnectedHosts({ home, self: { serverId: "srv_self", label: "self" } });
  cleanups.push(() => hosts.close());
  await hosts.list();
  return { hosts, home };
}
interface HandshakeOptions {
  index?: number;
  capable?: boolean;
  serverId?: string;
}
function handshake({ index = 0, capable = true, serverId = "srv_remote" }: HandshakeOptions = {}) {
  const client = control.clients[index]!;
  client.info = {
    serverId,
    features: { connectedHosts: capable, hostMultiplexing: capable },
  };
  client.emit({ status: "connected" });
}
function gateWrite() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cleanups.push(async () => release.resolve());
  control.beforeRename = async () => {
    control.beforeRename = null;
    entered.resolve();
    await release.promise;
  };
  return { entered: entered.promise, release: () => release.resolve() };
}
async function row(hosts: ConnectedHosts) {
  return (await hosts.list()).hosts[0]!;
}

test("a label write cannot restore online after a disconnect", async () => {
  const { hosts } = await registry();
  const saved = await hosts.add({ connection: "127.0.0.1:1" }, actor);
  handshake();
  await expect.poll(async () => (await row(hosts)).status).toBe("online");
  const before = await row(hosts);
  const gate = gateWrite();
  const update = hosts.update(saved.registrationId, { label: "renamed" }, actor);
  await gate.entered;
  control.clients[0]!.emit({
    status: "disconnected",
    nextRetryAt: "2026-11-01T00:00:00.000Z",
  });
  gate.release();
  expect(await update).toMatchObject({
    label: "renamed",
    status: "offline",
    lastOnlineAt: before.lastOnlineAt,
    nextRetryAt: "2026-11-01T00:00:00.000Z",
    error: { code: "host_offline" },
  });
});

test("an obsolete handshake cannot reject a newer connection", async () => {
  const { hosts } = await registry();
  const saved = await hosts.add({ connection: "127.0.0.1:1" }, actor);
  const gate = gateWrite();
  const updating = hosts.update(saved.registrationId, { label: "renamed" }, actor);
  await gate.entered;
  handshake({ capable: false });
  control.clients[0]!.emit({ status: "disconnected" });
  handshake();
  gate.release();
  await updating;
  await expect.poll(async () => (await row(hosts)).status).toBe("online");
  expect(control.clients[0]!.close).not.toHaveBeenCalled();
});

test("startup discards persisted connection errors while retaining the historical timestamp", async () => {
  const { hosts, home } = await registry();
  const saved = await hosts.add({ connection: "127.0.0.1:1" }, actor);
  handshake();
  await expect.poll(async () => (await row(hosts)).status).toBe("online");
  const before = await row(hosts);
  control.clients[0]!.helloRejection = { reason: "incorrect_password", accepts: ["password"] };
  control.clients[0]!.emit({ status: "disconnected" });
  await hosts.update(saved.registrationId, { label: "persist error" }, actor);
  expect(JSON.parse(await readFile(join(home, "hosts.json"), "utf8"))[0].error.code).toBe(
    "authentication_failed",
  );
  await hosts.close();
  const restored = new ConnectedHosts({ home, self: { serverId: "srv_self", label: "self" } });
  cleanups.push(() => restored.close());
  expect(await row(restored)).toMatchObject({
    status: "offline",
    error: { code: "host_offline" },
    lastOnlineAt: before.lastOnlineAt,
  });
  handshake({ index: 1 });
  await expect.poll(async () => (await row(restored)).status).toBe("online");
});

test("a persisted identity from an interrupted handshake still rejects a different daemon", async () => {
  const { hosts, home } = await registry();
  await hosts.add({ connection: "127.0.0.1:1" }, actor);
  const observed: Array<Awaited<ReturnType<typeof row>>> = [];
  hosts.observe(() => {
    void row(hosts).then((state) => observed.push(state));
  });
  const gate = gateWrite();
  handshake();
  await gate.entered;
  control.clients[0]!.emit({ status: "disconnected" });
  handshake({ serverId: "srv_imposter" });
  gate.release();
  await expect.poll(async () => (await row(hosts)).error?.code).toBe("server_id_mismatch");
  expect(await row(hosts)).toMatchObject({
    serverId: "srv_remote",
    lastOnlineAt: null,
  });
  expect(JSON.parse(await readFile(join(home, "hosts.json"), "utf8"))[0].serverId).toBe(
    "srv_remote",
  );
  expect(observed).toContainEqual(
    expect.objectContaining({
      serverId: "srv_remote",
      status: "offline",
    }),
  );
});

test.each(["self_host", "duplicate_host", "unsupported_capability"] as const)(
  "rejected handshake %s leaves its registration unpinned on disk",
  async (code) => {
    const { hosts, home } = await registry();
    const first = await hosts.add({ connection: "127.0.0.1:1" }, actor);
    let index = 0;
    let selected = first.registrationId;
    if (code === "duplicate_host") {
      handshake();
      await expect.poll(async () => (await row(hosts)).status).toBe("online");
      selected = (await hosts.add({ connection: "127.0.0.1:2" }, actor)).registrationId;
      index = 1;
    }
    const snapshot = () => readFile(join(home, "hosts.json"), "utf8");
    const saved = await snapshot();
    handshake({
      index,
      capable: code !== "unsupported_capability",
      serverId: code === "self_host" ? "srv_self" : "srv_remote",
    });
    const rejected = async () =>
      (await hosts.list()).hosts.find((entry) => entry.registrationId === selected);
    await expect.poll(async () => (await rejected())?.error?.code).toBe(code);
    expect((await rejected())?.serverId).toBeNull();
    expect(await snapshot()).toBe(saved);
  },
);

test("the first of two persisted rows with the same identity cannot claim it", async () => {
  const { hosts, home } = await registry();
  const first = await hosts.add({ connection: "127.0.0.1:1" }, actor);
  await hosts.add({ connection: "127.0.0.1:2" }, actor);
  await hosts.close();
  const file = join(home, "hosts.json");
  const rows = JSON.parse(await readFile(file, "utf8")) as { serverId: string | null }[];
  for (const entry of rows) entry.serverId = "srv_remote";
  const stored = JSON.stringify(rows);
  await writeFile(file, stored);
  const restored = new ConnectedHosts({ home, self: { serverId: "srv_self", label: "self" } });
  cleanups.push(() => restored.close());
  await restored.list();
  handshake({ index: 2 });
  await expect
    .poll(
      async () =>
        (await restored.list()).hosts.find((entry) => entry.registrationId === first.registrationId)
          ?.error?.code,
    )
    .toBe("duplicate_host");
  expect(await readFile(file, "utf8")).toBe(stored);
});

test.each(["disable", "remove"] as const)(
  "queued admission cannot revive a host after %s",
  async (action) => {
    const { hosts } = await registry();
    const saved = await hosts.add({ connection: "127.0.0.1:1" }, actor);
    const gate = gateWrite();
    const management =
      action === "disable"
        ? hosts.update(saved.registrationId, { enabled: false }, actor)
        : hosts.remove(saved.registrationId, actor);
    await gate.entered;
    handshake();
    gate.release();
    await management;
    // Flush the serialized handshake that was queued behind management.
    await hosts.close();
    const rows = (await hosts.list()).hosts;
    expect(rows).toEqual(
      action === "disable"
        ? [
            expect.objectContaining({
              status: "disabled",
              serverId: null,
              lastOnlineAt: null,
            }),
          ]
        : [],
    );
  },
);

test("validated handshake history survives disconnect during persistence and identity replacement resets it", async () => {
  const { hosts, home } = await registry();
  const saved = await hosts.add({ connection: "127.0.0.1:1" }, actor);
  handshake();
  await expect.poll(async () => (await row(hosts)).status).toBe("online");
  control.clients[0]!.emit({ status: "disconnected" });
  const gate = gateWrite();
  handshake();
  await gate.entered;
  control.clients[0]!.emit({ status: "disconnected" });
  gate.release();
  // A queued no-op management write provides a completion barrier.
  await hosts.update(saved.registrationId, {}, actor);
  const state = await row(hosts);
  expect(state.status).toBe("offline");
  expect(state.lastOnlineAt).toEqual(expect.any(String));
  expect(JSON.parse(await readFile(join(home, "hosts.json"), "utf8"))[0].lastOnlineAt).toBe(
    state.lastOnlineAt,
  );
  await hosts.update(
    saved.registrationId,
    {
      connection: "127.0.0.1:2",
      replaceIdentity: true,
    },
    actor,
  );
  expect(await row(hosts)).toMatchObject({
    serverId: null,
    lastOnlineAt: null,
    status: "offline",
  });
  // A late callback from the replaced connector cannot mutate its successor.
  handshake();
  expect(await row(hosts)).toMatchObject({
    serverId: null,
    lastOnlineAt: null,
    status: "offline",
  });
  handshake({ index: 1, serverId: "srv_replacement" });
  await expect.poll(async () => (await row(hosts)).status).toBe("online");
  expect((await row(hosts)).serverId).toBe("srv_replacement");
});
