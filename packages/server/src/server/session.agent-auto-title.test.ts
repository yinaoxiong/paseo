import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { createTestLogger } from "../test-utils/test-logger.js";
import { createTestEnsureAgentInitialized } from "./agent/test-utils/agent-loading.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { AgentProviderSwitchRequestSchema } from "@getpaseo/protocol/messages";
import * as titles from "./agent-title-generator.js";
import { AgentAutoName } from "./agent-auto-name.js";
import { AgentManager, type ManagedAgent } from "./agent/agent-manager.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import { TestAgentStorage as AgentStorage } from "./test-utils/agent-storage.js";
import * as create from "./agent/create-agent/create.js";
import { importProviderSession } from "./agent/import-sessions.js";
import type { WorkspaceNamingContext } from "./agent/prompt-attachments.js";
import * as branch from "./paseo-worktree-service.js";
import { Session } from "./session.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import {
  asSessionInternals,
  createMessageReceiptsStub,
  createProviderSnapshotManagerStub,
} from "./test-utils/session-stubs.js";
import { createNoopWorkspaceGitService } from "./test-utils/workspace-git-service-stub.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createPersistedWorkspaceRecord } from "./workspace-registry.js";

const logger = createTestLogger();
const now = "2026-01-01T00:00:00.000Z";
const config = { cwd: "/project", provider: "codex" };
const image = { mimeType: "image/png", data: "aW1n" };
const attachment = { type: "text" as const, mimeType: "text/plain" as const, text: "trace.log" };
function tempHome() {
  const home = createTempDirSync("titles-");
  onTestFinished(() => removeTempDirSync(home));
  return home;
}
function workspaceRecord() {
  return createPersistedWorkspaceRecord({
    workspaceId: "w",
    projectId: "p",
    cwd: config.cwd,
    kind: "directory",
    displayName: "project",
    createdAt: now,
    updatedAt: now,
  });
}
function record(): StoredAgentRecord {
  return {
    id: "first",
    workspaceId: "w",
    ...config,
    labels: {},
    metadata: {},
    createdAt: now,
    updatedAt: now,
    lastStatus: "idle",
    title: null,
  };
}
interface Handlers {
  handleWorkspaceCreation(request: object): Promise<void>;
  createSessionAgent(request: object): Promise<unknown>;
  handleSendAgentMessageRequest(request: object): Promise<void>;
  handleAgentProviderSwitchRequest(request: object): Promise<void>;
  prepareFirstMessageTitle(
    id: string,
    request: object,
    dispatch: () => Promise<void>,
  ): Promise<void>;
}
function handlers(fields: object) {
  return asSessionInternals<Handlers>(Object.assign(Object.create(Session.prototype), fields));
}
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function namingFixture() {
  const workspace = workspaceRecord();
  const stored = record();
  const cas = vi.fn(async (_id: string, expected: string | null, title: string) => {
    if (stored.title !== expected) return false;
    stored.title = title;
    return true;
  });
  const live = asSessionInternals<ManagedAgent>({
    id: "first",
    config,
    workspaceId: "w",
    cwd: config.cwd,
  });
  const agentManager = asSessionInternals<AgentManager>({
    getAgent: () => live,
    setTitleIfUnchanged: cas,
    ensureAgentInitialized: createTestEnsureAgentInitialized(() => live),
  });
  const projectConfigStore = createTestProjectConfigStore();
  const workspaceGitService = createNoopWorkspaceGitService();
  const providerSnapshotManager = createProviderSnapshotManagerStub().manager;
  const common = {
    logger,
    agentManager,
    projectConfigStore,
    workspaceGitService,
    providerSnapshotManager,
    readDaemonConfig: () => ({}),
  };
  const agentAutoName = new AgentAutoName(common);
  const schedule = vi.spyOn(agentAutoName, "schedule").mockImplementation(() => {});
  const agentStorage = { get: async () => ({ ...stored }), listByWorkspaces: async () => [stored] };
  const workspaceRegistry = {
    get: async () => workspace,
    update: async (_id: string, update: (current: typeof workspace) => typeof workspace) =>
      Object.assign(workspace, update(workspace)),
  };
  const emitted = vi.fn();
  const queued = vi.fn(async () => ({
    status: "queued" as const,
    messageId: "m",
    dispatched: Promise.resolve(),
  }));
  const sendDirect = vi.fn(async () => ({ disposition: "steered", receipt: await queued() }));
  const deps = {
    clientCapabilities: new Set<string>(),
    sessionLogger: logger,
    paseoHome: tempHome(),
    agentStorage,
    agentManager,
    workspaceRegistry,
    agentAutoName,
    providerSnapshotManager,
    emit: emitted,
    emitForSource: emitted,
    delivery: { requestSignal: new AbortController().signal },
    agentMessages: {
      enqueue: queued,
      sendDirect,
      list: async () => ({ items: [] }),
      runInOrder: async (_id: string, fn: () => Promise<unknown>) => fn(),
    },
    agentQueue: { flush: async () => {} },
    messageReceipts: createMessageReceiptsStub(),
    getAgentPayloadById: async () => null,
    handleAgentRunError: (_id: string, error: unknown) => {
      throw error;
    },
  };
  return { common, workspace, stored, cas, live, schedule, deps, sendDirect, emitted };
}

function creationFixture(
  opts: { early?: boolean; result?: string | null; afterReady?: () => Promise<void> } = {},
) {
  const fixture = namingFixture();
  const { common, workspace, stored, live, deps } = fixture;
  const generated = vi.fn(async () =>
    opts.result === null ? null : { title: opts.result ?? "semantic", branch: null },
  );
  const finished = Promise.withResolvers<void>();
  const auto = new WorkspaceAutoName({
    ...common,
    agentStorage: deps.agentStorage,
    workspaceRegistry: deps.workspaceRegistry,
    gitMutation: { notifyGitMutation: async () => {} },
    generateWorkspaceName: generated,
    emitWorkspaceUpdateForCwd: async () => finished.resolve(),
    emitWorkspaceUpdateForWorkspaceId: async () => finished.resolve(),
  });
  vi.spyOn(branch, "attemptFirstAgentBranchAutoName").mockImplementation(async (input) => {
    await input.generateBranchNameFromContext({
      cwd: input.cwd,
      firstAgentContext: input.firstAgentContext!,
    });
    return { attempted: true, renamed: false, branchName: null };
  });
  vi.spyOn(create, "createAgentCommand").mockImplementation(async (_deps, input) => {
    if (input.kind !== "session") throw new Error("expected session");
    stored.title = input.provisionalTitle;
    await input.onAgentReady?.(live);
    await opts.afterReady?.();
    return {
      snapshot: live,
      liveSnapshot: live,
      initialPromptStarted: true,
      initialPromptError: null,
    };
  });
  const descriptor = { id: "w", workspaceDirectory: config.cwd };
  const provision = async (input: { title?: string }) => {
    workspace.title = input.title ?? null;
    return workspace;
  };
  const session = handlers({
    ...deps,
    workspaceAutoName: auto,
    authorization: { allowsPermission: () => true },
    creationService: {
      create: async (input: {
        provision: (id: string) => Promise<{ workspace: typeof descriptor }>;
        createAgent: (id: string, workspace: typeof descriptor) => Promise<unknown>;
      }) => {
        const result = await input.provision("w");
        if (opts.early) await finished.promise;
        await input.createAgent("first", result.workspace);
        return result;
      },
    },
    workspaceProvisioning: {
      createWorkspaceForManagedDirectory: provision,
      createWorkspaceForDirectory: (_cwd: string, title: string) => provision({ title }),
    },
    withCheckoutForDirectory: (_cwd: string, operation: () => Promise<unknown>) => operation(),
    filesystem: { isDirectory: async () => true },
    workspaceObservation: { touchWorkspace: vi.fn(), reconcileNow: async () => {} },
    describeWorkspaceRecord: async () => descriptor,
    workspaceUpdates: { emitCreated: async () => {} },
    workspaceGitService: { getSnapshot: async () => null },
    getFocusedOrFallbackAgentSelectionForCwd: () => config,
    describeCreatedWorktreeWorkspace: async () => descriptor,
    createPaseoWorktreeWorkflow: async (input: {
      title?: string;
      firstAgentContext: WorkspaceNamingContext;
    }) => {
      workspace.title = input.title ?? input.firstAgentContext.prompt ?? null;
      auto.scheduleForWorktree(
        { workspace, firstAgentContext: input.firstAgentContext },
        { preserveTitle: Boolean(input.title) },
      );
      return { workspace };
    },
    createAgentLifecycleDispatch: {
      createWorktreeForRequest: async () => null,
      registerAutoArchiveIfRequested: vi.fn(),
      cleanupCreatedWorktreeAfterFailedAgentCreate: async () => {},
    },
    resolveSessionCreateAgentIntent: async () => ({
      config,
      intent: { workspaceId: "w" },
      background: stored.background,
      createdDirectoryWorkspace: false,
    }),
    agentUpdates: { forwardLiveAgent: async () => {} },
    buildAgentPayload: async () => live,
  });
  return { ...fixture, session, generated };
}

for (const kind of ["directory", "managed_directory", "worktree"]) {
  test.each([
    "early",
    "late",
    "image",
    "explicit workspace",
    "explicit agent",
    "failed",
    "background",
  ])("%s generation for " + kind, async (scenario) => {
    const early = scenario === "early";
    const { workspace, stored, session, generated, cas, schedule, emitted } = creationFixture({
      early,
      result: scenario === "failed" ? null : "字".repeat(80),
    });
    workspace.background = scenario === "background";
    if (!early) vi.useFakeTimers({ toFake: ["setTimeout"] });
    await session.handleWorkspaceCreation({
      type: "workspace.create.request",
      requestId: "create",
      source: { kind, path: config.cwd, cwd: config.cwd },
      title: scenario === "explicit workspace" ? "seed" : undefined,
      agent: {
        config: { ...config, title: scenario === "explicit agent" ? "manual" : undefined },
        initialPrompt: scenario === "image" ? "" : "seed",
        images: scenario === "image" ? [image] : undefined,
      },
    });
    expect(emitted).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ workspace: expect.objectContaining({ id: "w" }) }),
      }),
      undefined,
    );
    if (!early) await vi.runOnlyPendingTimersAsync();
    expect(generated).toHaveBeenCalledOnce();
    expect(schedule).not.toHaveBeenCalled();
    if (scenario === "image")
      expect(generated).toHaveBeenCalledWith(
        expect.objectContaining({ firstAgentContext: expect.objectContaining({ imageCount: 1 }) }),
      );
    if (scenario === "explicit workspace") expect(workspace.title).toBe("seed");
    else if (scenario !== "failed") expect(workspace.title).toBe("字".repeat(80));
    if (["failed", "background", "explicit agent"].includes(scenario)) {
      expect(cas).not.toHaveBeenCalled();
      expect(stored.title).toBe(scenario === "explicit agent" ? "manual" : "seed");
    } else {
      expect(cas).toHaveBeenCalledExactlyOnceWith(
        "first",
        scenario === "image" ? null : "seed",
        "字".repeat(60),
      );
      expect(stored.title).toBe("字".repeat(60));
    }
    await session.createSessionAgent({ config, workspaceId: "w", initialPrompt: "second topic" });
    expect(schedule).toHaveBeenCalledTimes(scenario === "background" ? 0 : 1);
    expect(stored.title).toBe("second topic");
    expect(generated).toHaveBeenCalledOnce();
  });
}

test.each([{ initialPrompt: "a".repeat(80) }, { images: [image] }, { attachments: [attachment] }])(
  "existing workspace uses only the agent generator for %o",
  async (input) => {
    const { session, generated, schedule, stored, workspace } = creationFixture();
    workspace.title = "unrelated";
    await session.createSessionAgent({ config, workspaceId: "w", ...input });
    expect(generated).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledOnce();
    expect(stored.title).toBe("initialPrompt" in input ? "a".repeat(60) : null);
    expect(schedule).toHaveBeenCalledWith(expect.objectContaining({ expectedTitle: stored.title }));
  },
);

test.each(["internal", "background", "workspace", "explicit", "blank"])(
  "creation skips %s",
  async (reason) => {
    const { session, schedule, stored, workspace, live } = creationFixture();
    live.internal = reason === "internal";
    stored.background = reason === "background";
    workspace.background = reason === "workspace";
    await session.createSessionAgent({
      config: { ...config, title: reason === "explicit" ? "mine" : undefined },
      workspaceId: "w",
      initialPrompt: reason === "blank" ? "" : "prompt",
    });
    expect(schedule).not.toHaveBeenCalled();
  },
);

test.each(["send", "queue", "switch", "switch queue", "switch implicit queue"])(
  "first human message admitted through %s",
  async (route) => {
    const { deps, schedule, sendDirect, emitted, stored } = namingFixture();
    const session = handlers(deps);
    const queued = route === "switch implicit queue";
    const switching = route.startsWith("switch");
    const explicitQueue = route.endsWith("queue") && !queued;
    const text = explicitQueue ? "" : "initial";
    sendDirect.mockImplementation(async () => {
      expect(schedule).not.toHaveBeenCalled();
      stored.lastUserMessageAt = now;
      return {
        disposition: queued ? "queued" : "steered",
        receipt: { messageId: "m", dispatched: Promise.resolve() },
      };
    });
    const request = {
      requestId: "request",
      agentId: "first",
      messageId: "m",
      text,
      images: [image],
      attachments: [attachment],
      activeTurnBehavior: explicitQueue ? "queue" : undefined,
    };
    if (switching)
      await session.handleAgentProviderSwitchRequest(
        AgentProviderSwitchRequestSchema.parse({
          ...request,
          type: "agent.provider.switch.request",
          provider: "claude",
        }),
      );
    else
      await session.handleSendAgentMessageRequest({
        ...request,
        type: "send_agent_message_request",
      });
    expect(emitted.mock.calls[0]?.[0].payload).toMatchObject({
      accepted: true,
      ...(queued || explicitQueue ? { deliveryStatus: "queued" } : {}),
    });
    expect(sendDirect).toHaveBeenCalledTimes(explicitQueue ? 0 : 1);
    if (switching) expect(schedule.mock.calls[0]?.[0].currentSelection?.provider).toBe("claude");
    expect(schedule).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        agentId: "first",
        expectedTitle: text || null,
        firstAgentContext: { prompt: text, imageCount: 1, attachments: [attachment] },
      }),
    );
  },
);

test("agent-originated messages do not consume the first human turn", async () => {
  const { deps, schedule, cas, emitted } = namingFixture();
  await handlers(deps).handleSendAgentMessageRequest({
    type: "send_agent_message_request",
    agentId: "first",
    text: "inter-agent",
    messageId: "m",
    sourceAgentId: "other",
    sourceAgentServerId: "remote",
    activeTurnBehavior: "queue",
  });
  expect(emitted.mock.calls[0]?.[0].payload.accepted).toBe(true);
  expect(schedule).not.toHaveBeenCalled();
  expect(cas).not.toHaveBeenCalled();
});

test.each(["internal", "background", "workspace", "imported", "archived", "manual", "history"])(
  "first message skips %s",
  async (reason) => {
    const { stored, workspace, deps, schedule, cas } = namingFixture();
    if (reason === "workspace") workspace.background = true;
    else if (reason === "manual") stored.title = "manual";
    else if (reason === "history") stored.lastUserMessageAt = now;
    else if (reason === "archived") stored.archivedAt = now;
    else Object.assign(stored, { [reason]: true });
    await handlers(deps).prepareFirstMessageTitle("first", switchRequest("prompt"), async () => {});
    expect(schedule).not.toHaveBeenCalled();
    expect(cas).not.toHaveBeenCalled();
  },
);

test("concurrent sessions use one provisional write and schedule once", async () => {
  const { deps, schedule, stored } = namingFixture();
  stored.persistence = { provider: "codex", sessionId: "ordinary-handle" };
  await Promise.all(
    ["one", "two"].map((text) =>
      handlers(deps).prepareFirstMessageTitle("first", switchRequest(text), async () => {}),
    ),
  );
  expect(stored.title).toBe("one");
  expect(schedule).toHaveBeenCalledOnce();
});

function switchRequest(text: string) {
  return AgentProviderSwitchRequestSchema.parse({
    type: "agent.provider.switch.request",
    agentId: "first",
    requestId: "sw",
    messageId: "switch-msg",
    provider: "claude",
    model: "target",
    text,
    ...(text ? {} : { images: [image] }),
  });
}

test("a rejected switch does not consume the next admitted human message", async () => {
  const { deps, stored, cas, schedule, sendDirect, emitted } = namingFixture();
  schedule.mockRestore();
  const model = vi.spyOn(titles, "generateAgentTitle").mockResolvedValue("Accepted");
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  sendDirect.mockRejectedValueOnce(new Error("target unavailable"));
  await handlers(deps).handleAgentProviderSwitchRequest(switchRequest("rejected"));
  expect(emitted.mock.calls[0]?.[0].payload.accepted).toBe(false);
  await vi.runOnlyPendingTimersAsync();
  expect(cas).not.toHaveBeenCalled();
  expect(model).not.toHaveBeenCalled();
  expect(stored.title).toBeNull();
  expect(deps.agentAutoName.hasStarted("first")).toBe(false);
  await handlers(deps).handleSendAgentMessageRequest({
    type: "send_agent_message_request",
    agentId: "first",
    messageId: "second",
    text: "accepted",
    activeTurnBehavior: "queue",
  });
  await vi.runOnlyPendingTimersAsync();
  expect(model).toHaveBeenCalledOnce();
  expect(stored.title).toBe("Accepted");
});

test("an image switch cannot preempt the first text while its placeholder is being saved", async () => {
  const { deps, stored, cas, schedule, sendDirect } = namingFixture();
  schedule.mockRestore();
  const model = vi.spyOn(titles, "generateAgentTitle").mockResolvedValue("Semantic");
  const writing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const switching = Promise.withResolvers<void>();
  cas.mockImplementationOnce(async (_id, _expected, title) => {
    writing.resolve();
    await release.promise;
    stored.title = title;
    return true;
  });
  sendDirect.mockImplementationOnce(async () => {
    switching.resolve();
    return { disposition: "steered", receipt: { messageId: "s", dispatched: Promise.resolve() } };
  });
  vi.useFakeTimers({ toFake: ["setTimeout"] });
  const first = handlers(deps).handleSendAgentMessageRequest({
    type: "send_agent_message_request",
    agentId: "first",
    messageId: "one",
    text: "original",
    activeTurnBehavior: "queue",
  });
  await writing.promise;
  const second = handlers(deps).handleAgentProviderSwitchRequest(switchRequest(""));
  await switching.promise;
  await vi.runOnlyPendingTimersAsync();
  expect(model).not.toHaveBeenCalled();
  release.resolve();
  await Promise.all([first, second]);
  await vi.runOnlyPendingTimersAsync();
  expect(model).toHaveBeenCalledOnce();
  expect(model.mock.calls[0]![0].firstAgentContext.prompt).toBe("original");
  expect(stored.title).toBe("Semantic");
});

test.each([{ images: [image] }, { attachments: [attachment] }])(
  "workspace creation owns naming before the initial send %o",
  async (content) => {
    const ready = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const another = Promise.withResolvers<void>();
    const { deps, session, generated, stored, schedule } = creationFixture({
      afterReady: async () => {
        ready.resolve();
        await resume.promise;
      },
    });
    schedule.mockRestore();
    const model = vi.spyOn(titles, "generateAgentTitle").mockResolvedValue("Wrong");
    deps.agentMessages.enqueue.mockImplementationOnce(async () => {
      another.resolve();
      return { messageId: "other", dispatched: Promise.resolve() };
    });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const creation = session.handleWorkspaceCreation({
      type: "workspace.create.request",
      requestId: "create",
      source: { kind: "directory", path: config.cwd },
      agent: { config, initialPrompt: "", ...content },
    });
    await ready.promise;
    const other = handlers(deps).handleSendAgentMessageRequest({
      type: "send_agent_message_request",
      agentId: "first",
      messageId: "other",
      text: "second",
      activeTurnBehavior: "queue",
    });
    await another.promise;
    await vi.runOnlyPendingTimersAsync();
    expect(generated).toHaveBeenCalledOnce();
    expect(stored.title).toBeNull();
    resume.resolve();
    await Promise.all([creation, other]);
    await vi.runOnlyPendingTimersAsync();
    expect(model).not.toHaveBeenCalled();
    expect(stored.title).toBe("semantic");
  },
);

test("a concurrent ordinary restore cannot be mistaken for a successful re-import", async () => {
  const { storage, run, manager, cwd } = importsFixture();
  const original = {
    ...record(),
    id: "00000000-0000-4000-8000-000000000634",
    cwd,
    archivedAt: now,
    persistence: { provider: "codex", sessionId: "native" },
  };
  await storage.upsert(original);
  const waiting = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<boolean>();
  vi.spyOn(manager, "hasStoredHistory").mockImplementationOnce(() => {
    waiting.resolve();
    return resume.promise;
  });
  const importing = run();
  await waiting.promise;
  expect(await manager.unarchiveSnapshot(original.id)).toBe(true);
  resume.resolve(false);
  await expect(importing).rejects.toThrow("no longer archived");
  const active = await new AgentStorage(join(cwd, "agents"), logger).get(original.id);
  expect(active?.archivedAt).toBeNull();
  expect(active?.imported).toBeUndefined();
});

function importsFixture(imageOnly = false) {
  const cwd = tempHome();
  const clients = createTestAgentClients();
  const client = clients.codex!;
  client.importSession = async (input, context) => ({
    session: await client.createSession(context.config, context.launchContext),
    config: context.storedConfig,
    persistence: { provider: "codex", sessionId: input.providerHandleId },
    timeline: imageOnly
      ? [
          {
            item: {
              type: "user_message",
              text: "",
              uploadedImages: [
                {
                  id: "image",
                  path: "shot.png",
                  fileName: "shot.png",
                  size: 42,
                  mimeType: "image/png",
                },
              ],
            },
            timestamp: now,
          },
        ]
      : [],
  });
  const path = join(cwd, "agents");
  const storage = new AgentStorage(path, logger);
  const manager = new AgentManager({ clients, registry: storage, logger });
  const request = {
    provider: "codex",
    cwd,
    providerHandleId: "native",
    workspaceId: "w",
    requestId: "import",
  };
  const run = () =>
    importProviderSession({
      agentStorage: storage,
      agentManager: manager,
      logger,
      request,
      workspaceProvisioning: {
        runInImportWorkspace: async (_input, operation) => ({
          value: await operation(workspaceRecord(), async () => {}),
          createdWorkspace: null,
        }),
      },
    });
  const check = async (id: string) => {
    await manager.flush();
    const reloaded = new AgentStorage(path, logger);
    const saved = await reloaded.get(id);
    expect(saved?.imported).toBe(true);
    const { deps, schedule } = namingFixture();
    await handlers({
      ...deps,
      agentManager: manager,
      agentStorage: reloaded,
    }).prepareFirstMessageTitle(id, switchRequest("first prompt"), async () => {});
    expect(schedule).not.toHaveBeenCalled();
    expect((await reloaded.get(id))?.title).toBe(saved?.title);
  };
  return { run, check, manager, storage, cwd };
}

test.each([false, true])(
  "import persists provenance before publication, image-only history %s",
  async (imageOnly) => {
    const { run, manager, storage, check } = importsFixture(imageOnly);
    const writes: Array<boolean | undefined> = [];
    storage.onRecordChange(({ next }) => {
      if (next) writes.push(next.imported);
    });
    const { snapshot } = await run();
    expect(writes[0]).toBe(true);
    await check(snapshot.id);
    await manager.switchAgentProvider(snapshot.id, {
      toProvider: "claude",
      prompt: "switch",
      messageId: "switch",
    });
    await check(snapshot.id);
    await manager.closeAgent(snapshot.id);
  },
);

test.each(["success", "rollback absent", "rollback true"])(
  "archived re-import %s",
  async (scenario) => {
    const { storage, run, manager, cwd, check } = importsFixture();
    const original = {
      ...record(),
      id: "00000000-0000-4000-8000-000000000632",
      cwd,
      archivedAt: now,
      persistence: { provider: "codex", sessionId: "native" },
      ...(scenario === "rollback true" ? { imported: true } : {}),
    };
    await storage.upsert(original);
    const active: StoredAgentRecord[] = [];
    storage.onRecordChange(({ next }) => {
      if (next && !next.archivedAt) active.push(next);
    });
    if (scenario === "success") {
      const { snapshot } = await run();
      await check(snapshot.id);
      await manager.closeAgent(snapshot.id);
    } else {
      vi.spyOn(manager, "loadAgentFromRecord").mockRejectedValueOnce(new Error("cannot resume"));
      await expect(run()).rejects.toThrow("cannot resume");
      expect(await storage.get(original.id)).toEqual(original);
    }
    expect(active[0]?.imported).toBe(true);
  },
);

test("no-message provider switch (#15200) does not provisionally or automatically name an untitled agent", async () => {
  const { deps, schedule, cas, emitted, live, stored } = namingFixture();
  const switchAgentProvider = vi.fn(async () => ({ ...live, provider: "codex" }));
  Object.assign(deps.agentManager, { switchAgentProvider });
  const session = handlers({
    ...deps,
    resolveAgentIdentifier: async (id: string) => ({ ok: true, agentId: id }),
    currentCaller: () => undefined,
  });
  await session.handleAgentProviderSwitchRequest(
    AgentProviderSwitchRequestSchema.parse({
      type: "agent.provider.switch.request",
      requestId: "sw-nomsg",
      agentId: "first",
      provider: "codex",
      model: "gpt-5.4",
    }),
  );
  expect(emitted.mock.calls[0]?.[0].payload).toMatchObject({ accepted: true });
  expect(switchAgentProvider).toHaveBeenCalledOnce();
  expect(schedule).not.toHaveBeenCalled();
  expect(cas).not.toHaveBeenCalled();
  expect(stored.title).toBeNull();
});

test("createPaseoWorktreeWorkflow forwards preserveTitle for explicit worktree title matching promptTitle", async () => {
  const scheduleCalls: Array<{
    autoNameInput: unknown;
    options: { preserveTitle?: boolean; currentSelection?: unknown };
  }> = [];
  const workspace = {
    workspaceId: "wks-wt-preserve",
    title: "Fix login",
    cwd: "/tmp/wt-preserve",
    branchName: "paseo/wt-preserve",
    background: false,
    createdAt: now,
    updatedAt: now,
  };
  const runWorkflow = Session.prototype["createPaseoWorktreeWorkflow"] as (
    this: unknown,
    input: {
      repoRoot: string;
      title?: string;
      firstAgentContext?: WorkspaceNamingContext;
    },
  ) => Promise<unknown>;

  for (const [explicitTitle, expectedPreserve] of [
    ["Fix login", true],
    ["   ", false],
    [undefined, false],
  ] as const) {
    scheduleCalls.length = 0;
    const fakeSession = {
      commandLifecycle: null,
      paseoHome: "/tmp/paseo-home",
      worktreesRoot: "/tmp/worktrees",
      createPaseoWorktree: async () => ({
        workspace: { ...workspace, title: explicitTitle?.trim() || "Fix login" },
        worktree: {
          worktreePath: "/tmp/worktrees/wt-preserve",
          branchName: "paseo/wt-preserve",
          baseBranch: "main",
        },
      }),
      warmWorkspaceGitDataForWorkspace: async () => {},
      workspaceAutoName: {
        scheduleForWorktree: (
          autoNameInput: unknown,
          options: { preserveTitle?: boolean; currentSelection?: unknown },
        ) => {
          scheduleCalls.push({ autoNameInput, options });
        },
      },
      getFocusedOrFallbackAgentSelectionForCwd: () => ({ provider: "codex" }),
      workspaceSetupRuntime: { start: async () => {} },
      workspaceRegistry: { get: async () => workspace },
      emitWorkspaceUpdateForWorkspaceId: async () => {},
      workspaceSetupObservation: { cache: () => {} },
      emit: () => {},
      sessionLogger: createTestLogger(),
    };

    await runWorkflow.call(fakeSession, {
      repoRoot: "/tmp/repo",
      title: explicitTitle,
      firstAgentContext: { prompt: "Fix login" },
    });
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(scheduleCalls).toHaveLength(1);
    expect(scheduleCalls[0]?.options.preserveTitle).toBe(expectedPreserve);
  }
});
