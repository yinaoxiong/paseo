import type { AgentStorage } from "./agent/agent-storage.js";
import type { StructuredGenerationDaemonConfig } from "./agent/structured-generation-providers.js";
import {
  generateAgentTitle,
  hasNamingContext,
  normalizeGeneratedAgentTitle,
} from "./agent-title-generator.js";

type TitleOptions = Parameters<typeof generateAgentTitle>[0];
interface AgentAutoNameOptions extends Pick<
  TitleOptions,
  | "agentManager"
  | "workspaceGitService"
  | "projectConfigStore"
  | "providerSnapshotManager"
  | "logger"
> {
  agentStorage?: Pick<AgentStorage, "onRecordChange">;
  readDaemonConfig: () => StructuredGenerationDaemonConfig;
}

interface NamingRequest extends Pick<
  TitleOptions,
  "cwd" | "currentSelection" | "firstAgentContext"
> {
  agentId: string;
  expectedTitle: string | null;
}

export class AgentAutoName {
  // Shared by every Session. Reserve synchronously, including image-only turns with no placeholder.
  private readonly started = new Set<string>();

  private readonly pending = new Map<string, Promise<void>>();

  constructor(private readonly options: AgentAutoNameOptions) {
    options.agentStorage?.onRecordChange(({ previous, next }) => {
      if (previous && !next) this.started.delete(previous.id);
    });
  }

  // Order title commits across Sessions without running message dispatch under a lock.
  // Reserve before publishing a new agent or reading its first-message eligibility.
  reserve(agentId: string) {
    const previous = this.pending.get(agentId);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pending.set(agentId, gate);
    return async (commit?: () => Promise<void>) => {
      try {
        if (previous) await previous;
        if (commit && !this.started.has(agentId)) await commit();
      } finally {
        if (this.pending.get(agentId) === gate) this.pending.delete(agentId);
        release();
      }
    };
  }

  markWorkspaceOwned(agentId: string): void {
    this.started.add(agentId);
  }

  hasStarted(agentId: string): boolean {
    return this.started.has(agentId);
  }

  schedule(input: NamingRequest): void {
    if (this.started.has(input.agentId) || !hasNamingContext(input.firstAgentContext)) return;
    this.started.add(input.agentId);
    setTimeout(() => {
      void this.generate(input).catch((err) => {
        this.options.logger.warn({ err, agentId: input.agentId }, "Agent title generation failed");
      });
    }, 0);
  }

  private async generate(input: NamingRequest): Promise<void> {
    const value = await generateAgentTitle({
      ...this.options,
      ...input,
      daemonConfig: this.options.readDaemonConfig(),
    });
    const title = normalizeGeneratedAgentTitle(value);
    if (title)
      await this.options.agentManager.setTitleIfUnchanged(
        input.agentId,
        input.expectedTitle,
        title,
      );
  }
}
