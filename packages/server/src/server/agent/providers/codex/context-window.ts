import { z } from "zod";
import type { AgentOptionSelectControl } from "../../agent-sdk-types.js";
const ModelSchema = z.object({
  slug: z.string(),
  context_window: z.number().int().positive().nullish(),
  max_context_window: z.number().int().positive().nullish(),
  effective_context_window_percent: z.number().int().min(1).max(100).optional(),
});
export type CodexContextModel = z.infer<typeof ModelSchema>;
export function parseCodexContextModels(value: unknown): CodexContextModel[] {
  return z.object({ models: z.array(ModelSchema) }).parse(value).models;
}

const CONTEXT_CATALOG_TTL_MS = 60_000;
const MAX_CONTEXT_CATALOG_ENTRIES = 16;

export class CodexContextCatalogCache {
  private readonly entries = new Map<
    string,
    {
      pending: Promise<CodexContextModel[]>;
      expiresAt: number;
    }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  read(identity: string, load: () => Promise<CodexContextModel[]>): Promise<CodexContextModel[]> {
    const cached = this.entries.get(identity);
    if (cached && this.now() < cached.expiresAt) return cached.pending;

    const pending = Promise.resolve()
      .then(load)
      .catch((error: unknown) => {
        if (this.entries.get(identity)?.pending === pending) this.entries.delete(identity);
        throw error;
      });
    this.entries.delete(identity);
    this.entries.set(identity, { pending, expiresAt: this.now() + CONTEXT_CATALOG_TTL_MS });
    if (this.entries.size > MAX_CONTEXT_CATALOG_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return pending;
  }
}

export function formatContextWindowTokens(tokens: number): string {
  return tokens >= 1_000_000 ? `${tokens / 1_000_000}M` : `${tokens / 1000}K`;
}

export function contextWindowOptions(model: CodexContextModel | undefined, stored: string[] = []) {
  // A default window alone does not establish support for configurable windows.
  const max = model?.max_context_window;
  return [
    { id: "default", label: "Default", isDefault: true },
    ...(max
      ? [
          ...new Set([
            300000,
            500000,
            max,
            ...stored.filter((value) => /^[1-9]\d*$/.test(value)).map(Number),
          ]),
        ]
          .filter(
            (n) =>
              n <= max && (n !== max || n !== model?.context_window || stored.includes(String(n))),
          )
          .sort((a, b) => a - b)
          .map((n) => ({
            id: String(n),
            label: `${formatContextWindowTokens(n)}${n === max ? " (maximum)" : ""}`,
          }))
      : []),
  ];
}

export function validateContextWindow(
  value: unknown,
  model: CodexContextModel | undefined,
  stored: string[] = [],
): string {
  if (
    typeof value !== "string" ||
    !contextWindowOptions(model, stored).some((option) => option.id === value)
  ) {
    throw new Error(
      `Codex context window '${String(value)}' is unavailable for this model. Refresh its catalog or select Default.`,
    );
  }
  return value;
}

export function contextWindowConfig(value: string): Record<string, unknown> {
  if (value === "default") return {};
  const window = Number(value);
  return {
    model_context_window: window,
    model_auto_compact_token_limit: Math.floor(window * 0.9),
    // The preset controls total active context, not only the body after a prefix.
    model_auto_compact_token_limit_scope: "total",
  };
}

export type ContextWindowStatus = NonNullable<AgentOptionSelectControl["status"]>;
export interface PersistedContextWindow {
  appliedValue: string;
  observedWindow?: number;
  usedTokens?: number;
}
export function readPersistedContextWindow(value: unknown): PersistedContextWindow | undefined {
  const parsed = z
    .object({
      appliedValue: z.string().regex(/^(default|[1-9]\d*)$/),
      observedWindow: z.number().positive().optional(),
      usedTokens: z.number().nonnegative().optional(),
    })
    .safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
