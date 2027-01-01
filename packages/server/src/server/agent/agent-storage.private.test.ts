import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { agentStorageSchema, AgentStorage, type StoredAgentRecord } from "./agent-storage.js";
import type { ManagedAgent } from "./agent-manager.js";

describe("AgentStorage legacy JSON to SQLite cold-reopen compatibility", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  test("preserves imported, pendingNativeRestore, contextWindow and same-provider session truth across migration, update and cold reopen", async () => {
    const root = await createTempDir("paseo-agent-storage-private-", { cleanup: "manual" });
    cleanups.push(() => removeTempDir(root));
    const agentsDir = path.join(root, "agents");
    const dbPath = path.join(root, "daemon.sqlite");
    await fs.mkdir(agentsDir, { recursive: true });
    const logger = createTestLogger();

    const agentId = "11111111-1111-4111-8111-111111111111";
    const contextWindow = {
      appliedValue: "500000",
      observedWindow: 500_000,
      usedTokens: 12_345,
    };
    const legacyRecord: StoredAgentRecord = {
      id: agentId,
      provider: "codex",
      cwd: root,
      title: "Legacy Imported Codex",
      workspaceId: "wks_legacy",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:05:00.000Z",
      lastStatus: "idle",
      lastModeId: "auto",
      lastModel: "gpt-5.4",
      lastCapabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: false,
        supportsReasoningStream: true,
        supportsToolInvocations: true,
      },
      lastAvailableModes: [{ id: "auto", label: "Auto" }],
      lastCommands: [{ name: "status", description: "Show status", argumentHint: "" }],
      imported: true,
      pendingNativeRestore: true,
      persistence: {
        provider: "codex",
        sessionId: "thr-legacy-1",
        metadata: { contextWindow },
      },
      config: {
        provider: "codex",
        cwd: root,
        model: "gpt-5.4",
        providerOptions: { context_window: "500000" },
      },
    };
    await fs.writeFile(
      path.join(agentsDir, `${agentId}.json`),
      JSON.stringify(legacyRecord, null, 2),
      "utf8",
    );

    const openDb = (): DaemonDatabase => {
      const db = openDaemonDatabase({
        path: dbPath,
        modules: [agentStorageSchema],
        logger,
      });
      cleanups.push(() => db.close());
      return db;
    };

    // 1. Migrate legacy JSON -> SQLite
    const db1 = openDb();
    const storage1 = new AgentStorage(agentsDir, logger, { database: db1 });
    await storage1.initialize();
    const migrated = await storage1.get(agentId);
    expect(migrated).toMatchObject({
      id: agentId,
      imported: true,
      pendingNativeRestore: true,
      persistence: {
        provider: "codex",
        sessionId: "thr-legacy-1",
        metadata: { contextWindow },
      },
      lastCapabilities: legacyRecord.lastCapabilities,
      lastAvailableModes: legacyRecord.lastAvailableModes,
      lastCommands: legacyRecord.lastCommands,
    });

    // 2. Apply a snapshot update for the same provider omitting runtime capabilities/modes/commands
    //    so preserveSameProviderSessionTruth, imported, pendingNativeRestore and contextWindow are preserved.
    const liveAgent = {
      id: agentId,
      provider: "codex",
      cwd: root,
      workspaceId: "wks_legacy",
      lifecycle: "idle",
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
      updatedAt: new Date("2026-12-02T00:00:00.000Z"),
      currentModeId: "auto",
      availableModes: [],
      pendingPermissions: new Map(),
      persistence: {
        provider: "codex",
        sessionId: "thr-legacy-1",
        metadata: { contextWindow },
      },
      config: {
        provider: "codex",
        cwd: root,
        model: "gpt-5.4",
        providerOptions: { context_window: "500000" },
      },
      capabilities: undefined,
      availableCommands: undefined,
      runtimeInfo: { provider: "codex", sessionId: "thr-legacy-1", model: "gpt-5.4" },
      labels: {},
      attention: {
        requiresAttention: false,
        attentionReason: null,
        attentionTimestamp: null,
      },
    } as unknown as ManagedAgent;
    await storage1.applySnapshot(liveAgent);
    // Imported records must not be silently auto-titled via setTitleIfUnchanged.
    expect(
      await storage1.setTitleIfUnchanged(agentId, "Legacy Imported Codex", "Auto Overwrite"),
    ).toBeNull();
    await storage1.flush();
    db1.close();

    // 3. Cold reopen from SQLite only
    const db2 = openDb();
    const storage2 = new AgentStorage(agentsDir, logger, { database: db2 });
    await storage2.initialize();
    const reopened = await storage2.get(agentId);
    expect(reopened).toMatchObject({
      id: agentId,
      title: "Legacy Imported Codex",
      imported: true,
      pendingNativeRestore: true,
      persistence: {
        provider: "codex",
        sessionId: "thr-legacy-1",
        metadata: { contextWindow },
      },
      lastCapabilities: legacyRecord.lastCapabilities,
      lastAvailableModes: legacyRecord.lastAvailableModes,
      lastCommands: legacyRecord.lastCommands,
    });
  });
});
