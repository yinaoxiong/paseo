import type { Logger } from "pino";
import { stat } from "node:fs/promises";
import type { WorkspaceRegistry } from "../workspace-registry.js";
import { expandUserPath, isSameOrDescendantPath } from "../path-utils.js";

import {
  AgentRunCancellationError,
  type AgentManager,
  type AgentRunCancellationResult,
  type ManagedAgent,
} from "./agent-manager.js";
import type { StoredAgentRecord } from "./agent-storage.js";
import type { DaemonCaller } from "../authorization/index.js";

export type LifecycleAgentSnapshot = Pick<ManagedAgent, "id" | "cwd" | "lifecycle" | "internal">;

export interface LifecycleAgentManager {
  getAgent(agentId: string): LifecycleAgentSnapshot | null;
  hasInFlightRun(agentId: string): boolean;
  cancelAgentRun(agentId: string): Promise<AgentRunCancellationResult>;
  stopPendingResume(agentId: string): Promise<void>;
  archiveAgentForClient(
    agentId: string,
    options?: { actorAgentId?: string; caller?: DaemonCaller },
  ): Promise<{ archivedAt: string }>;
  closeAgent(agentId: string, options?: { caller?: DaemonCaller }): Promise<void>;
  setLabels(agentId: string, labels: Record<string, string>): Promise<void>;
  detachAgent(agentId: string): Promise<{
    record: StoredAgentRecord;
    live: boolean;
    previousParentAgentId: string | null;
  }>;
  notifyAgentState(agentId: string): void;
  updateAgentMetadata(
    agentId: string,
    updates: {
      title?: string;
      labels?: Record<string, string>;
    },
  ): Promise<void>;
}

export interface LifecycleAgentStorage {
  get(agentId: string): Promise<StoredAgentRecord | null>;
  upsert(record: StoredAgentRecord): Promise<void>;
}

export interface AgentLifecycleCommandDependencies {
  agentManager: LifecycleAgentManager;
  agentStorage: LifecycleAgentStorage;
  logger: Logger;
}

export async function cancelAgentRunCommand(
  dependencies: AgentLifecycleCommandDependencies,
  agentId: string,
): Promise<{ cancelled: boolean }> {
  const { agentManager, agentStorage, logger } = dependencies;
  await agentManager.stopPendingResume(agentId);
  const agent = agentManager.getAgent(agentId);
  if (!agent) {
    const record = await agentStorage.get(agentId);
    if (!record) {
      logger.trace({ agentId }, "cancelAgentRunCommand: agent not found");
      throw new Error(`Agent ${agentId} not found`);
    }
    return { cancelled: false };
  }

  const hasInFlightRun = agentManager.hasInFlightRun(agentId);
  if (!hasInFlightRun) {
    logger.trace(
      { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
      "cancelAgentRunCommand: skipping because agent is not running",
    );
    return { cancelled: false };
  }

  logger.debug(
    { agentId, lifecycle: agent.lifecycle, hasInFlightRun },
    "cancelAgentRunCommand: interrupting",
  );
  const startedAt = Date.now();
  const cancellation = await agentManager.cancelAgentRun(agentId);
  logger.debug(
    { agentId, cancellation: cancellation.status, durationMs: Date.now() - startedAt },
    "cancelAgentRunCommand: cancelAgentRun completed",
  );

  if (cancellation.status === "refused") {
    logger.warn(
      { agentId },
      "cancelAgentRunCommand: reported running but no active run was cancelled",
    );
    throw new AgentRunCancellationError(agentId, "stop");
  }

  return { cancelled: cancellation.status === "settled" };
}

export interface ArchiveAgentResult {
  agentId: string;
  archivedAt: string;
  /** Null for an internal agent, which is closed and leaves no record behind. */
  record: StoredAgentRecord | null;
}

export async function archiveAgentCommand(
  dependencies: AgentLifecycleCommandDependencies & { lockedCwd?: string },
  agentId: string,
  options?: { actorAgentId?: string; caller?: DaemonCaller },
): Promise<ArchiveAgentResult> {
  const liveAgent = dependencies.agentManager.getAgent(agentId);
  if (dependencies.lockedCwd) {
    const cwd = liveAgent?.cwd ?? (await dependencies.agentStorage.get(agentId))?.cwd;
    if (!cwd) throw new Error("Agent not found: " + agentId);
    validateLifecycleCwd(dependencies.lockedCwd, cwd);
  }
  const archiveOptions =
    options?.actorAgentId !== undefined || options?.caller !== undefined ? options : undefined;
  const { archivedAt } = archiveOptions
    ? await dependencies.agentManager.archiveAgentForClient(agentId, archiveOptions)
    : await dependencies.agentManager.archiveAgentForClient(agentId);
  const record = liveAgent?.internal ? null : await dependencies.agentStorage.get(agentId);
  return { agentId, archivedAt, record };
}

export class AgentWorkspaceRestoreRequiredError extends Error {
  readonly code = "workspace_restore_required";
  constructor(
    readonly agentId: string,
    readonly workspaceId: string | undefined,
  ) {
    const target = workspaceId ? `workspace ${workspaceId}` : "the working directory";
    super(
      `Restore ${target} separately before unarchiving agent ${agentId}. No workspace or worktree was restored.`,
    );
    this.name = "AgentWorkspaceRestoreRequiredError";
  }
}

interface UnarchiveAgentDependencies {
  agentManager: Pick<AgentManager, "unarchiveAgent">;
  agentStorage: Pick<LifecycleAgentStorage, "get">;
  workspaceRegistry: Pick<WorkspaceRegistry, "get"> | undefined;
  lockedCwd?: string;
}

export async function unarchiveAgentCommand(
  dependencies: UnarchiveAgentDependencies,
  agentId: string,
): Promise<{ agentId: string; archivedAt: string | null; changed: boolean }> {
  const record = await dependencies.agentStorage.get(agentId);
  if (!record || record.internal) throw new Error(`Agent not found: ${agentId}`);
  await validateUnarchivePrerequisites(dependencies, record);
  return dependencies.agentManager.unarchiveAgent(agentId, (current) =>
    validateUnarchivePrerequisites(dependencies, current),
  );
}

async function validateUnarchivePrerequisites(
  dependencies: UnarchiveAgentDependencies,
  record: StoredAgentRecord,
): Promise<void> {
  const agentId = record.id;
  validateLifecycleCwd(dependencies.lockedCwd, record.cwd);
  // A repeat, including a running agent, must not inspect or change its workspace.
  if (record.archivedAt) {
    if (record.workspaceId) {
      const workspace = await dependencies.workspaceRegistry?.get(record.workspaceId);
      if (!workspace || workspace.archivedAt) {
        throw new AgentWorkspaceRestoreRequiredError(agentId, record.workspaceId);
      }
    }
    const directory = await stat(record.cwd).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (!directory?.isDirectory()) {
      throw new AgentWorkspaceRestoreRequiredError(agentId, record.workspaceId);
    }
  }
}

export async function closeAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
  options?: { caller?: DaemonCaller },
): Promise<void> {
  await dependencies.agentManager.stopPendingResume(agentId);
  await dependencies.agentManager.closeAgent(
    agentId,
    options?.caller ? { caller: options.caller } : undefined,
  );
}

export interface UpdateAgentResult {
  accepted: boolean;
  error: string | null;
}

export async function updateAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  input: {
    agentId: string;
    name?: string;
    labels?: Record<string, string>;
  },
): Promise<UpdateAgentResult> {
  const title = input.name?.trim();
  const labels = input.labels && Object.keys(input.labels).length > 0 ? input.labels : undefined;

  if (!title && !labels) {
    return {
      accepted: false,
      error: "Nothing to update (provide name and/or labels)",
    };
  }

  await dependencies.agentManager.updateAgentMetadata(input.agentId, {
    ...(title ? { title } : {}),
    ...(labels ? { labels } : {}),
  });

  return {
    accepted: true,
    error: null,
  };
}

export interface DetachAgentResult {
  agentId: string;
  record: StoredAgentRecord;
  live: boolean;
  previousParentAgentId: string | null;
}

export async function detachAgentCommand(
  dependencies: Pick<AgentLifecycleCommandDependencies, "agentManager">,
  agentId: string,
): Promise<DetachAgentResult> {
  const result = await dependencies.agentManager.detachAgent(agentId);
  return {
    agentId,
    ...result,
  };
}

function validateLifecycleCwd(lockedCwd: string | undefined, agentCwd: string): void {
  const scope = lockedCwd?.trim();
  if (scope && !isSameOrDescendantPath(expandUserPath(scope), agentCwd)) {
    throw new Error("This caller is restricted to its local working directory");
  }
}
