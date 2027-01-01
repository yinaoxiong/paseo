import pino from "pino";
import { expect, test } from "vitest";
import type { AgentManager } from "./agent/agent-manager.js";
import type { ProviderSnapshotManager } from "./agent/provider-snapshot-manager.js";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { WorkspaceAutoName } from "./workspace-auto-name.js";
import { createPersistedWorkspaceRecord, type WorkspaceRegistry } from "./workspace-registry.js";
import type { WorkspaceGitService } from "./workspace-git-service.js";

function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

test("auto-name preserves workspace archival that lands during its metadata write", async () => {
  let workspace = createPersistedWorkspaceRecord({
    workspaceId: "workspace-auto-name",
    projectId: "project-auto-name",
    cwd: "/workspace",
    kind: "directory",
    displayName: "workspace",
    createdAt: "2026-08-08T00:00:00.000Z",
    updatedAt: "2026-08-08T00:00:00.000Z",
  });
  const mutationStarted = deferred();
  const allowMutation = deferred();
  const updateEmitted = deferred();
  const workspaceRegistry = {
    update: async (_workspaceId, updater) => {
      mutationStarted.resolve();
      await allowMutation.promise;
      workspace = updater(workspace);
      return workspace;
    },
  } satisfies Pick<WorkspaceRegistry, "update">;
  const autoName = new WorkspaceAutoName({
    agentManager: {} as AgentManager,
    workspaceRegistry,
    workspaceGitService: {} as WorkspaceGitService,
    projectConfigStore: createTestProjectConfigStore(),
    providerSnapshotManager: {} as ProviderSnapshotManager,
    readDaemonConfig: () => ({}),
    gitMutation: { notifyGitMutation: async () => {} },
    emitWorkspaceUpdateForCwd: async () => {},
    emitWorkspaceUpdateForWorkspaceId: async () => updateEmitted.resolve(),
    logger: pino({ level: "silent" }),
    generateWorkspaceName: async () => ({ title: "generated", branch: null }),
  });

  autoName.scheduleForDirectory({
    workspaceId: workspace.workspaceId,
    cwd: workspace.cwd,
    firstAgentContext: { prompt: "Name this workspace" },
  });
  await mutationStarted.promise;
  const archivedAt = "2026-08-08T00:01:00.000Z";
  workspace = { ...workspace, updatedAt: archivedAt, archivedAt };
  allowMutation.resolve();
  await updateEmitted.promise;

  expect(workspace).toMatchObject({
    title: "generated",
    archivedAt,
  });
});

import { describe, vi } from "vitest";
import * as worktrees from "./paseo-worktree-service.js";
import type { StoredAgentRecord } from "./agent/agent-storage.js";
import { asAgentManager } from "./test-utils/session-stubs.js";

describe("first active agent receives only the matching workspace generation", () => {
  test.each(["directory", "worktree"] as const)(
    "%s consumes a late result once, preserves an explicit workspace title and sorts ties",
    async (kind) => {
      const now = "2026-01-01T00:00:00.000Z";
      let workspace = createPersistedWorkspaceRecord({
        workspaceId: "w",
        projectId: "p",
        cwd: "/project",
        kind,
        displayName: "project",
        title: "seed",
        createdAt: now,
        updatedAt: now,
      });
      const record: StoredAgentRecord = {
        id: "a",
        workspaceId: "w",
        cwd: "/project",
        createdAt: now,
        updatedAt: now,
        provider: "codex",
        lastStatus: "closed",
        title: "seed",
        labels: {},
        metadata: {},
      };
      const listByWorkspaces = vi.fn(async () => [
        { ...record, id: "0", createdAt: "2027-01-01T00:00:00.000Z" },
        { ...record, id: "1", internal: true },
        { ...record, id: "2", background: true },
        { ...record, id: "3", archivedAt: now },
        { ...record, id: "b" },
        record,
      ]);
      const cas = vi.fn(async () => true);
      const emitted = deferred();
      const name = vi.fn(async () => ({ title: "字".repeat(80), branch: null }));
      const auto = new WorkspaceAutoName({
        agentManager: asAgentManager({ setTitleIfUnchanged: cas }),
        agentStorage: { listByWorkspaces },
        workspaceRegistry: { update: async (_id, update) => (workspace = update(workspace)) },
        workspaceGitService: {} as WorkspaceGitService,
        projectConfigStore: createTestProjectConfigStore(),
        providerSnapshotManager: {} as ProviderSnapshotManager,
        readDaemonConfig: () => ({}),
        gitMutation: { notifyGitMutation: async () => {} },
        emitWorkspaceUpdateForCwd: async () => emitted.resolve(),
        emitWorkspaceUpdateForWorkspaceId: async () => emitted.resolve(),
        logger: pino({ level: "silent" }),
        generateWorkspaceName: name,
      });
      const firstAgentContext = { prompt: "seed" };
      auto.registerFirstAgent("w", { id: "a", expectedTitle: "seed" });
      if (kind === "directory")
        auto.scheduleForDirectory({ ...workspace, firstAgentContext }, { preserveTitle: true });
      else auto.scheduleForWorktree({ workspace, firstAgentContext }, { preserveTitle: true });
      await emitted.promise;
      expect(name).toHaveBeenCalledOnce();
      expect(workspace.title).toBe("seed");
      expect(listByWorkspaces).toHaveBeenCalledWith(["w"]);
      expect(cas).toHaveBeenCalledExactlyOnceWith("a", "seed", "字".repeat(60));
    },
  );

  test.each([false, true])(
    "worktree callback runs once even when rename fails (%s)",
    async (failRename) => {
      const branch = vi
        .spyOn(worktrees, "attemptFirstAgentBranchAutoName")
        .mockImplementation(async (input) => {
          await input.generateBranchNameFromContext({
            cwd: input.cwd,
            firstAgentContext: input.firstAgentContext!,
          });
          if (failRename) throw new Error("rename failed");
          return { attempted: true, renamed: false, branchName: null };
        });
      const generate = vi.fn(async () =>
        failRename ? { title: "valid title", branch: "valid-branch" } : null,
      );
      const now = "2026-01-01T00:00:00.000Z";
      const workspace = createPersistedWorkspaceRecord({
        workspaceId: "w",
        projectId: "p",
        cwd: "/project",
        kind: "worktree",
        displayName: "project",
        createdAt: now,
        updatedAt: now,
      });
      const update = vi.fn(async () => workspace);
      const auto = new WorkspaceAutoName({
        agentManager: asAgentManager({}),
        workspaceRegistry: { update },
        workspaceGitService: {} as WorkspaceGitService,
        projectConfigStore: createTestProjectConfigStore(),
        providerSnapshotManager: {} as ProviderSnapshotManager,
        readDaemonConfig: () => ({}),
        gitMutation: { notifyGitMutation: async () => {} },
        emitWorkspaceUpdateForCwd: async () => {},
        emitWorkspaceUpdateForWorkspaceId: async () => {},
        logger: pino({ level: "silent" }),
        generateWorkspaceName: generate,
      });
      vi.useFakeTimers();
      try {
        auto.scheduleForWorktree({ workspace, firstAgentContext: { prompt: "seed" } });
        await vi.runAllTimersAsync();
        expect(branch).toHaveBeenCalledOnce();
        expect(generate).toHaveBeenCalledOnce();
        expect(update).toHaveBeenCalledTimes(failRename ? 1 : 0);
      } finally {
        branch.mockRestore();
        vi.useRealTimers();
      }
    },
  );
});
