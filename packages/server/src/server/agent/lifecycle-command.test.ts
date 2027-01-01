/* eslint-disable paseo/no-raw-temp-fs */
import { describe, expect, test, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getParentAgentIdFromLabels, PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";

import { createTestLogger } from "../../test-utils/test-logger.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import {
  archiveAgentCommand,
  unarchiveAgentCommand,
  cancelAgentRunCommand,
  detachAgentCommand,
  updateAgentCommand,
  type LifecycleAgentSnapshot,
  type LifecycleAgentManager,
  type LifecycleAgentStorage,
} from "./lifecycle-command.js";

class FakeLifecycleAgentStorage implements LifecycleAgentStorage {
  readonly records = new Map<string, StoredAgentRecord>();
  readonly upserts: StoredAgentRecord[] = [];

  async get(agentId: string): Promise<StoredAgentRecord | null> {
    return this.records.get(agentId) ?? null;
  }

  async upsert(record: StoredAgentRecord): Promise<void> {
    this.upserts.push(record);
    this.records.set(record.id, record);
  }
}

class FakeLifecycleAgentManager implements LifecycleAgentManager {
  readonly liveAgents = new Map<string, LifecycleAgentSnapshot>();
  readonly cancelledAgentIds: string[] = [];
  readonly clearedAttentionAgentIds: string[] = [];
  readonly archivedAgentIds: string[] = [];
  readonly closedAgentIds: string[] = [];
  readonly metadataUpdates: Array<{
    agentId: string;
    updates: { title?: string; labels?: Record<string, string> };
  }> = [];
  readonly labelUpdates: Array<{ agentId: string; labels: Record<string, string> }> = [];
  readonly notifiedAgentIds: string[] = [];
  readonly detachedAgentIds: string[] = [];
  inFlightAgentIds = new Set<string>();
  readonly settledDuringCancellationAgentIds = new Set<string>();
  constructor(private readonly storage: FakeLifecycleAgentStorage) {}

  getAgent(agentId: string): LifecycleAgentSnapshot | null {
    return this.liveAgents.get(agentId) ?? null;
  }

  hasInFlightRun(agentId: string): boolean {
    return this.inFlightAgentIds.has(agentId);
  }

  async cancelAgentRun(agentId: string) {
    this.cancelledAgentIds.push(agentId);
    if (this.settledDuringCancellationAgentIds.delete(agentId)) {
      this.inFlightAgentIds.delete(agentId);
      return { status: "not_running" } as const;
    }
    return this.inFlightAgentIds.delete(agentId)
      ? ({ status: "settled" } as const)
      : ({ status: "not_running" } as const);
  }

  async stopPendingResume(): Promise<void> {}

  async archiveAgentForClient(agentId: string): Promise<{ archivedAt: string }> {
    if (this.liveAgents.has(agentId)) {
      if (this.inFlightAgentIds.has(agentId)) await this.cancelAgentRun(agentId);
      this.clearedAttentionAgentIds.push(agentId);
    }
    this.archivedAgentIds.push(agentId);
    const archivedAt = "2026-05-10T10:00:00.000Z";
    const existing = this.storage.records.get(agentId);
    if (existing) this.storage.records.set(agentId, { ...existing, archivedAt });
    return { archivedAt };
  }

  async closeAgent(agentId: string): Promise<void> {
    this.closedAgentIds.push(agentId);
    this.liveAgents.delete(agentId);
  }

  async setLabels(agentId: string, labels: Record<string, string>): Promise<void> {
    this.labelUpdates.push({ agentId, labels });
  }

  async detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }> {
    this.detachedAgentIds.push(agentId);
    const existing = this.storage.records.get(agentId);
    if (!existing) {
      throw new Error(`Agent not found: ${agentId}`);
    }
    const previousParentAgentId = getParentAgentIdFromLabels(existing.labels);
    if (!previousParentAgentId) {
      return {
        record: existing,
        live: this.liveAgents.has(agentId),
        previousParentAgentId: null,
      };
    }
    const labels = { ...existing.labels };
    delete labels[PARENT_AGENT_ID_LABEL];
    const record = {
      ...existing,
      labels,
      updatedAt: "2026-05-10T10:30:00.000Z",
    };
    this.storage.records.set(agentId, record);
    return {
      record,
      live: this.liveAgents.has(agentId),
      previousParentAgentId,
    };
  }

  notifyAgentState(agentId: string): void {
    this.notifiedAgentIds.push(agentId);
  }

  async updateAgentMetadata(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void> {
    this.metadataUpdates.push({ agentId, updates });
  }
}

const logger = createTestLogger();

describe("agent lifecycle commands", () => {
  test("cancels only when the agent has an in-flight run", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");

    const result = await cancelAgentRunCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "agent-1",
    );

    expect(result).toEqual({
      cancelled: true,
    });
    expect(manager.cancelledAgentIds).toEqual(["agent-1"]);
  });

  test("accepts a stop when the run settles during cancellation", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");
    manager.settledDuringCancellationAgentIds.add("agent-1");

    await expect(
      cancelAgentRunCommand({ agentManager: manager, agentStorage: storage, logger }, "agent-1"),
    ).resolves.toEqual({
      cancelled: false,
    });
  });

  test.each(["closed", "idle", "error", "running", "initializing"] as const)(
    "accepts Stop on a stored %s agent without modifying its record",
    async (lastStatus) => {
      const storage = new FakeLifecycleAgentStorage();
      const manager = new FakeLifecycleAgentManager(storage);
      const record = { ...storedAgent("agent-1"), lastStatus };
      storage.records.set("agent-1", record);
      const beforeStop = structuredClone(record);

      await expect(
        cancelAgentRunCommand({ agentManager: manager, agentStorage: storage, logger }, "agent-1"),
      ).resolves.toEqual({
        cancelled: false,
      });
      expect(manager.cancelledAgentIds).toEqual([]);
      expect(storage.upserts).toEqual([]);
      expect(storage.records.get("agent-1")).toEqual(beforeStop);
    },
  );

  test("still reports not found when no stored record exists", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(
      cancelAgentRunCommand(
        { agentManager: manager, agentStorage: storage, logger },
        "missing-agent",
      ),
    ).rejects.toThrow("Agent missing-agent not found");
    expect(storage.upserts).toEqual([]);
  });

  test("returns the stored record after archiving an agent", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    storage.records.set("agent-1", storedAgent("agent-1"));
    manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
    manager.inFlightAgentIds.add("agent-1");

    const result = await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "agent-1",
    );
    expect(result).toEqual({
      agentId: "agent-1",
      archivedAt: "2026-05-10T10:00:00.000Z",
      record: {
        ...storedAgent("agent-1"),
        archivedAt: "2026-05-10T10:00:00.000Z",
      },
    });
    expect(manager.cancelledAgentIds).toEqual(["agent-1"]);
    expect(manager.clearedAttentionAgentIds).toEqual(["agent-1"]);
    expect(manager.archivedAgentIds).toEqual(["agent-1"]);
  });

  test.each([true, false])(
    "rejects a directory-restricted archive before side effects (%s live)",
    async (live) => {
      const storage = new FakeLifecycleAgentStorage();
      const manager = new FakeLifecycleAgentManager(storage);
      const original = storedAgent("agent-1");
      storage.records.set("agent-1", original);
      if (live) {
        manager.liveAgents.set("agent-1", managedAgent("agent-1", "running"));
        manager.inFlightAgentIds.add("agent-1");
      }
      await expect(
        archiveAgentCommand(
          {
            agentManager: manager,
            agentStorage: storage,
            logger,
            lockedCwd: "/different-repo",
          },
          "agent-1",
        ),
      ).rejects.toThrow("restricted to its local working directory");

      expect(storage.records.get("agent-1")).toBe(original);
      expect(manager.cancelledAgentIds).toEqual([]);
      expect(manager.clearedAttentionAgentIds).toEqual([]);
      expect(manager.archivedAgentIds).toEqual([]);
    },
  );

  test("archives a live internal agent without touching storage", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const manager = new FakeLifecycleAgentManager(storage);
    manager.liveAgents.set("agent-1", { ...managedAgent("agent-1", "idle"), internal: true });

    const result = await archiveAgentCommand(
      { agentManager: manager, agentStorage: storage, logger },
      "agent-1",
    );

    expect(result).toEqual({
      agentId: "agent-1",
      archivedAt: "2026-05-10T10:00:00.000Z",
      record: null,
    });
    expect(manager.archivedAgentIds).toEqual(["agent-1"]);
  });

  test("normalizes metadata updates and rejects empty updates", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-1", storedAgent("agent-1"));
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(
      updateAgentCommand(
        { agentManager: manager },
        {
          agentId: "agent-1",
          name: "  Renamed agent  ",
          labels: { team: "infra" },
        },
      ),
    ).resolves.toEqual({ accepted: true, error: null });
    await expect(
      updateAgentCommand({ agentManager: manager }, { agentId: "agent-1", name: "   " }),
    ).resolves.toEqual({
      accepted: false,
      error: "Nothing to update (provide name and/or labels)",
    });

    expect(storage.upserts).toHaveLength(0);
    expect(manager.metadataUpdates).toEqual([
      {
        agentId: "agent-1",
        updates: {
          title: "Renamed agent",
          labels: { team: "infra" },
        },
      },
    ]);
  });

  test("detaches an agent by clearing only the parent relationship", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-1", {
      ...storedAgent("agent-1"),
      labels: {
        [PARENT_AGENT_ID_LABEL]: "parent-agent",
        team: "infra",
      },
    });
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(detachAgentCommand({ agentManager: manager }, "agent-1")).resolves.toEqual({
      agentId: "agent-1",
      live: false,
      previousParentAgentId: "parent-agent",
      record: {
        ...storedAgent("agent-1"),
        labels: { team: "infra" },
        updatedAt: "2026-05-10T10:30:00.000Z",
      },
    });

    expect(manager.detachedAgentIds).toEqual(["agent-1"]);
  });

  test("detach is accepted when the agent is already detached", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("agent-1", storedAgent("agent-1"));
    const manager = new FakeLifecycleAgentManager(storage);

    await expect(detachAgentCommand({ agentManager: manager }, "agent-1")).resolves.toEqual({
      agentId: "agent-1",
      live: false,
      previousParentAgentId: null,
      record: storedAgent("agent-1"),
    });
  });
});

function managedAgent(
  id: string,
  lifecycle: LifecycleAgentSnapshot["lifecycle"],
): LifecycleAgentSnapshot {
  return {
    id,
    cwd: "/workspace/project",
    lifecycle,
  };
}

function storedAgent(id: string): StoredAgentRecord {
  return {
    id,
    provider: "codex",
    cwd: "/workspace/project",
    createdAt: "2026-05-10T09:00:00.000Z",
    updatedAt: "2026-05-10T09:00:00.000Z",
    labels: {},
    lastStatus: "closed",
    config: null,
    persistence: null,
    archivedAt: null,
  };
}

describe("pure unarchive workspace and cwd prerequisites", () => {
  test("missing agent is rejected before mutation", async () => {
    const storage = new FakeLifecycleAgentStorage();
    const unarchiveAgent = vi.fn();
    await expect(
      unarchiveAgentCommand(
        { agentManager: { unarchiveAgent }, agentStorage: storage, workspaceRegistry: undefined },
        "missing",
      ),
    ).rejects.toThrow("Agent not found: missing");
    expect(unarchiveAgent).not.toHaveBeenCalled();
  });

  test("directory-restricted callers cannot unarchive outside their directory", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("target", {
      ...storedAgent("target"),
      archivedAt: "2026-05-10T10:00:00.000Z",
    });
    const unarchiveAgent = vi.fn();
    await expect(
      unarchiveAgentCommand(
        {
          agentManager: { unarchiveAgent },
          agentStorage: storage,
          workspaceRegistry: undefined,
          lockedCwd: "/different-workspace",
        },
        "target",
      ),
    ).rejects.toThrow("restricted to its local working directory");
    expect(unarchiveAgent).not.toHaveBeenCalled();
  });

  test("missing workspace is an explicit separate-restore requirement", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("target", {
      ...storedAgent("target"),
      workspaceId: "missing-workspace",
      archivedAt: "2026-05-10T10:00:00.000Z",
    });
    const unarchiveAgent = vi.fn();
    await expect(
      unarchiveAgentCommand(
        {
          agentManager: { unarchiveAgent },
          agentStorage: storage,
          workspaceRegistry: { get: async () => null },
        },
        "target",
      ),
    ).rejects.toMatchObject({
      code: "workspace_restore_required",
      workspaceId: "missing-workspace",
    });
    expect(unarchiveAgent).not.toHaveBeenCalled();
    expect(storage.upserts).toEqual([]);
  });

  test("missing working directory is not recreated", async () => {
    const root = await mkdtemp(join(tmpdir(), "unarchive-cwd-"));
    try {
      const storage = new FakeLifecycleAgentStorage();
      storage.records.set("target", {
        ...storedAgent("target"),
        cwd: join(root, "deleted-worktree"),
        archivedAt: "2026-05-10T10:00:00.000Z",
      });
      const unarchiveAgent = vi.fn();
      await expect(
        unarchiveAgentCommand(
          { agentManager: { unarchiveAgent }, agentStorage: storage, workspaceRegistry: undefined },
          "target",
        ),
      ).rejects.toMatchObject({ code: "workspace_restore_required" });
      expect(unarchiveAgent).not.toHaveBeenCalled();
      expect(storage.upserts).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an already active target does not require workspace restoration", async () => {
    const storage = new FakeLifecycleAgentStorage();
    storage.records.set("target", { ...storedAgent("target"), workspaceId: "absent-workspace" });
    const unarchiveAgent = vi.fn(async () => ({
      agentId: "target",
      archivedAt: null,
      changed: false,
    }));
    const get = vi.fn();
    expect(
      await unarchiveAgentCommand(
        { agentManager: { unarchiveAgent }, agentStorage: storage, workspaceRegistry: { get } },
        "target",
      ),
    ).toEqual({ agentId: "target", archivedAt: null, changed: false });
    expect(unarchiveAgent).toHaveBeenCalledExactlyOnceWith("target", expect.any(Function));
    expect(get).not.toHaveBeenCalled();
  });
});
