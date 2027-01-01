import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { zSessionConfigOption } from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import type { Logger } from "pino";
import { z } from "zod";

import type { AgentModelDefinition, AgentSessionConfig } from "../agent-sdk-types.js";
import {
  deriveSelectorOptions,
  type ACPCatalogModelResolverContext,
  type ACPConfigFeatureOption,
  type ACPModelConfigOptionsResolverContext,
} from "./acp-agent.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";

interface CursorACPAgentClientOptions {
  logger: Logger;
  command: [string, ...string[]];
  env?: Record<string, string>;
  providerId?: string;
  label?: string;
}

const CURSOR_INITIAL_COMMANDS_WAIT_TIMEOUT_MS = 10_000;
const CURSOR_CLIENT_CAPABILITY_META = {
  parameterizedModelPicker: true,
};

export const CURSOR_FAST_FEATURE_OPTION: ACPConfigFeatureOption = {
  id: "fast",
  configId: "fast",
  label: "Fast",
  description: "Cursor fast mode",
  tooltip: "Select Cursor fast mode",
  icon: "zap",
};

export const CURSOR_CONTEXT_FEATURE_OPTION: ACPConfigFeatureOption = {
  id: "context",
  configId: "context",
  label: "Context",
  description: "Cursor context window",
  tooltip: "Select Cursor context window",
};

const CursorModelCatalogSchema = z.object({
  models: z.array(
    z.object({
      value: z.string().min(1),
      name: z.string(),
      configOptions: z.array(zSessionConfigOption),
    }),
  ),
});

type CursorModelCatalog = z.infer<typeof CursorModelCatalogSchema>;

// Successful reads establish both offered controls and absent models for a bounded period.
const CURSOR_CATALOG_TTL_MS = 5 * 60_000;
interface CursorModelOptionsCache {
  options: Map<string, SessionConfigOption[]>;
  expiresAt: number;
}

function storeCursorCatalog(
  cache: CursorModelOptionsCache | undefined,
  catalog: CursorModelCatalog,
) {
  if (!cache) return;
  cache.options = new Map(catalog.models.map((model) => [model.value, model.configOptions]));
  cache.expiresAt = Date.now() + CURSOR_CATALOG_TTL_MS;
}

// Cursor model switches persist CLI preferences, even in a throwaway probe session.
// Its extension returns each model's parameter definitions without selecting it.
export async function resolveCursorCatalogModels(
  { connection, models, provider, runRequest }: ACPCatalogModelResolverContext,
  cache?: CursorModelOptionsCache,
): Promise<AgentModelDefinition[]> {
  const catalog = await runRequest(() => fetchCursorModelCatalog(connection));
  storeCursorCatalog(cache, catalog);
  const currentModelId = models.find((model) => model.isDefault)?.id;

  return catalog.models.map((model) => {
    const thinkingOptions = deriveSelectorOptions(model.configOptions, "thought_level");
    const defaultThinkingOptionId = thinkingOptions.find((option) => option.isDefault)?.id;
    return {
      provider,
      id: model.value,
      label: model.name,
      isDefault: model.value === currentModelId,
      thinkingOptions: thinkingOptions.length > 0 ? thinkingOptions : undefined,
      defaultThinkingOptionId,
    };
  });
}

export async function resolveCursorModelConfigOptions(
  { connect, modelId, runRequest }: ACPModelConfigOptionsResolverContext,
  cache?: CursorModelOptionsCache,
): Promise<SessionConfigOption[]> {
  if (cache && Date.now() < cache.expiresAt) return cache.options.get(modelId) ?? [];
  const connection = await connect();
  const catalog = await runRequest(() => fetchCursorModelCatalog(connection));
  storeCursorCatalog(cache, catalog);
  return catalog.models.find((model) => model.value === modelId)?.configOptions ?? [];
}

async function fetchCursorModelCatalog(
  connection: Pick<ACPCatalogModelResolverContext["connection"], "extMethod">,
): Promise<CursorModelCatalog> {
  try {
    const response = await connection.extMethod("cursor/list_available_models", {});
    return CursorModelCatalogSchema.parse(response);
  } catch (error) {
    const extensionUnavailable =
      typeof error === "object" && error !== null && "code" in error && error.code === -32601;
    if (extensionUnavailable) {
      throw new Error(
        "Update Cursor CLI: this version does not support cursor/list_available_models.",
        { cause: error },
      );
    }
    throw error;
  }
}

export class CursorACPAgentClient extends GenericACPAgentClient {
  constructor(options: CursorACPAgentClientOptions) {
    const modelOptions: CursorModelOptionsCache = { options: new Map(), expiresAt: 0 };
    super({
      logger: options.logger,
      command: options.command,
      env: options.env,
      providerId: options.providerId,
      label: options.label,
      usageProvider: "cursor",
      // cursor-agent publishes slash commands asynchronously via available_commands_update.
      waitForInitialCommands: true,
      initialCommandsWaitTimeoutMs: CURSOR_INITIAL_COMMANDS_WAIT_TIMEOUT_MS,
      clientCapabilityMeta: CURSOR_CLIENT_CAPABILITY_META,
      configFeatureOptions: [CURSOR_FAST_FEATURE_OPTION, CURSOR_CONTEXT_FEATURE_OPTION],
      catalogModelResolver: (context) => resolveCursorCatalogModels(context, modelOptions),
      modelConfigOptionsResolver: (context) =>
        resolveCursorModelConfigOptions(context, modelOptions),
    });
  }

  // A new agent starts with what its creation form showed. Unset choices, and ones the model
  // does not offer, take the model's catalog default rather than the CLI's remembered value.
  async resolveCreateProviderOptions(
    config: AgentSessionConfig,
  ): Promise<Record<string, unknown> | undefined> {
    if (!config.model) return config.providerOptions;
    const providerOptions = { ...config.providerOptions };
    const { controls } = await this.listControls(config);
    for (const feature of [CURSOR_FAST_FEATURE_OPTION, CURSOR_CONTEXT_FEATURE_OPTION]) {
      if (!controls.some((control) => control.key === feature.id))
        delete providerOptions[feature.id];
    }
    for (const control of controls) {
      if (control.type !== "select" || control.defaultValue == null) continue;
      const requested = providerOptions[control.key];
      if (!control.choices.some((choice) => choice.value === String(requested)))
        providerOptions[control.key] = control.defaultValue;
    }
    return providerOptions;
  }
}
