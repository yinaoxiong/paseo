import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { AgentAutoName } from "./agent-auto-name.js";
import * as titles from "./agent-title-generator.js";
import { AgentManager } from "./agent/agent-manager.js";
import { TestAgentStorage as AgentStorage } from "./test-utils/agent-storage.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setup() {
  const cwd = createTempDirSync("name-");
  const logger = createTestLogger();
  const storage = new AgentStorage(join(cwd, "agents"), logger);
  const manager = new AgentManager({
    clients: createTestAgentClients(),
    registry: storage,
    logger,
  });
  const agent = await manager.createAgent({ provider: "codex", cwd }, undefined, {
    workspaceId: "workspace",
    initialTitle: "seed",
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    removeTempDirSync(cwd);
  });
  const auto = new AgentAutoName({
    agentStorage: storage,
    agentManager: manager,
    logger,
    projectConfigStore: createTestProjectConfigStore(),
    providerSnapshotManager: { listProviders: async () => [] },
    workspaceGitService: { resolveRepoRoot: async () => cwd },
    readDaemonConfig: () => ({}),
  });
  const states = vi.fn();
  manager.subscribe(
    (event) => {
      if (event.type === "agent_state") states(event.agent.id);
      else if (event.type === "stored_agent_updated") states(event.record.id);
    },
    { replayState: false },
  );
  return {
    cwd,
    id: agent.id,
    auto,
    manager,
    storage,
    states,
    request: {
      agentId: agent.id,
      cwd,
      expectedTitle: "seed",
      firstAgentContext: { prompt: "seed" },
    },
  };
}

test.each(["lifecycle", "storage"])(
  "manual rename pending in the %s queue wins without stale publication",
  async (lane) => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { manager, storage, id, states } = await setup();
    const internalStorage = storage as unknown as { load: () => Promise<unknown> };
    const originalLoad = internalStorage.load.bind(storage);
    let loadCalls = 0;
    vi.spyOn(internalStorage, "load").mockImplementation(async () => {
      loadCalls += 1;
      // Call 1 is the outer load() in applySnapshot/setTitle before queueing; call 2 runs inside the queued write.
      if (loadCalls === 2) {
        started.resolve();
        await release.promise;
      }
      return originalLoad();
    });
    const manual =
      lane === "lifecycle"
        ? manager.updateAgentMetadata(id, { title: "manual" })
        : storage.setTitle(id, "manual");
    await started.promise;
    const generated = manager.setTitleIfUnchanged(id, "seed", "generated");
    release.resolve();
    await manual;
    expect(await generated).toBe(false);
    expect((await storage.get(id))?.title).toBe("manual");
    expect(states).toHaveBeenCalledTimes(lane === "lifecycle" ? 1 : 0);
  },
);

test("publishes live and unloaded writes, rejecting competing workspace results", async () => {
  const { manager, storage, id, states } = await setup();
  expect(await manager.setTitleIfUnchanged(id, "seed", "live")).toBe(true);
  expect(states).toHaveBeenCalledWith(id);
  await manager.closeAgent(id);
  expect(manager.getAgent(id)).toBeFalsy();
  const future = Date.now() + 60000;
  await storage.upsert({ ...(await storage.get(id))!, updatedAt: new Date(future).toISOString() });
  states.mockClear();
  const attempts = await Promise.all(
    ["workspace", "late"].map((title) => manager.setTitleIfUnchanged(id, "live", title)),
  );
  expect(attempts).toEqual([true, false]);
  expect((await storage.get(id))?.title).toBe("workspace");
  expect(Date.parse((await storage.get(id))!.updatedAt)).toBeGreaterThan(future);
  expect(states).toHaveBeenCalledTimes(1);
});

test.each(["archived", "deleting", "deleted", "internal", "background", "imported"])(
  "skips %s records",
  async (kind) => {
    const { manager, storage, id, states } = await setup();
    await manager.closeAgent(id);
    const original = (await storage.get(id))!;
    if (kind === "deleted") await storage.remove(id);
    else if (kind === "deleting") storage.beginDelete(id);
    else if (kind === "archived")
      await storage.upsert({ ...original, archivedAt: original.createdAt });
    else await storage.upsert({ ...original, [kind]: true });
    states.mockClear();
    expect(await manager.setTitleIfUnchanged(id, "seed", "late")).toBe(false);
    expect((await storage.get(id))?.title).toBe(kind === "deleted" ? undefined : "seed");
    expect(states).not.toHaveBeenCalled();
  },
);

test("coalesces concurrent, in-flight and completed requests and cleans the model result", async () => {
  const { auto, request, storage, id } = await setup();
  const generated = Promise.withResolvers<string>();
  const call = vi.spyOn(titles, "generateAgentTitle").mockReturnValue(generated.promise);
  const saved = Promise.withResolvers<void>();
  storage.onRecordChange(({ next }) => {
    if (next?.title === "OAuth") saved.resolve();
  });
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  auto.schedule(request);
  auto.schedule(request);
  expect(call).not.toHaveBeenCalled();
  await vi.runOnlyPendingTimersAsync();
  auto.schedule(request);
  generated.resolve("Title: “OAuth!”");
  await saved.promise;
  auto.schedule(request);
  await vi.runOnlyPendingTimersAsync();
  expect(call).toHaveBeenCalledOnce();
  expect((await storage.get(id))?.title).toBe("OAuth");
});

test("permanent deletion releases the completed reservation", async () => {
  const { auto, id, manager, storage } = await setup();
  auto.markWorkspaceOwned(id);
  expect(auto.hasStarted(id)).toBe(true);
  await manager.closeAgent(id);
  expect(auto.hasStarted(id)).toBe(true);
  await storage.remove(id);
  expect(auto.hasStarted(id)).toBe(false);
});

test("control commands skip generation, attached commands and skills retain the placeholder on failure", async () => {
  const { auto, request, storage, id } = await setup();
  const call = vi.spyOn(titles, "generateAgentTitle").mockRejectedValue(new Error("offline"));
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  for (const prompt of ["/clear", "/help", " /compact "])
    auto.schedule({ ...request, firstAgentContext: { prompt } });
  await vi.runOnlyPendingTimersAsync();
  expect(call).not.toHaveBeenCalled();
  auto.schedule({
    ...request,
    firstAgentContext: { attachments: [{ type: "text", mimeType: "text/plain", text: "   " }] },
  });
  await vi.runOnlyPendingTimersAsync();
  expect(call).not.toHaveBeenCalled();
  auto.schedule({ ...request, firstAgentContext: { prompt: "/codex-desktop-bridge" } });
  auto.schedule({
    ...request,
    agentId: "image",
    firstAgentContext: { prompt: "/clear", imageCount: 1 },
  });
  await vi.runOnlyPendingTimersAsync();
  expect(call).toHaveBeenCalledTimes(2);
  expect((await storage.get(id))?.title).toBe("seed");
});
