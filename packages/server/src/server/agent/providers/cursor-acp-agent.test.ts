import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import { ACPAgentSession } from "./acp-agent.js";
import type { SpawnedACPProcess, SessionStateResponse } from "./acp-agent.js";
import type { AgentSessionConfig } from "../agent-sdk-types.js";
import {
  CURSOR_CONTEXT_FEATURE_OPTION,
  CURSOR_FAST_FEATURE_OPTION,
  CursorACPAgentClient,
} from "./cursor-acp-agent.js";
import { GenericACPAgentClient } from "./generic-acp-agent.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";

function captureWarnings(): {
  logger: ReturnType<typeof createTestLogger>;
  messages: () => string[];
} {
  const logged: string[] = [];
  const logger = createTestLogger();
  const child = {
    trace: vi.fn(),
    warn: (_context: unknown, message: string) => logged.push(message),
  };
  vi.spyOn(logger, "child").mockReturnValue(
    child as unknown as ReturnType<typeof createTestLogger>,
  );
  return { logger, messages: () => logged };
}

function fastConfigOption(currentValue: "false" | "true"): SessionConfigOption {
  return {
    id: "fast",
    name: "Fast",
    type: "select",
    currentValue,
    options: [
      { value: "false", name: "Off" },
      { value: "true", name: "Fast" },
    ],
  };
}

function contextConfigOption(currentValue: string, values = ["300k", "1m"]): SessionConfigOption {
  return {
    id: "context",
    name: "Context",
    category: "model_config",
    type: "select",
    currentValue,
    options: values.map((value) => ({ value, name: value.toUpperCase() })),
  };
}

describe("CursorACPAgentClient model discovery", () => {
  class TestCursorACPAgentClient extends CursorACPAgentClient {
    constructor(
      response: SessionStateResponse,
      catalogOptions: Record<string, SessionConfigOption[]> = {},
    ) {
      super({
        logger: createTestLogger(),
        command: ["cursor-agent", "acp"],
      });
      this.response = response;
      this.catalogOptions = catalogOptions;
    }

    private readonly response: SessionStateResponse;
    private readonly catalogOptions: Record<string, SessionConfigOption[]>;
    readonly spawns = vi.fn();
    readonly newSessions = vi.fn(async () => this.response);
    readonly configWrites = vi.fn();
    readonly catalogReads = vi.fn();

    protected override async spawnProcess(): Promise<SpawnedACPProcess> {
      this.spawns();
      return {
        child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
        connection: {
          newSession: this.newSessions,
          setSessionConfigOption: this.configWrites,
          extMethod: async () => {
            this.catalogReads();
            return {
              models: (this.response.models?.availableModels ?? []).map((model) => ({
                value: model.modelId,
                name: model.name,
                configOptions: this.catalogOptions[model.modelId] ?? [],
              })),
            };
          },
        },
        initialize: { agentCapabilities: {} },
      } as SpawnedACPProcess;
    }

    protected override async closeProbe(): Promise<void> {}
  }

  test("offers effort levels and routes both effort and saved toggle values to Cursor", async () => {
    await withFakeACPAgent(async (command, cwd) => {
      const client = new CursorACPAgentClient({
        logger: createTestLogger(),
        providerId: "cursor",
        command: [...command, "dual-select"],
      });
      const catalog = await client.fetchCatalog({ scope: "workspace", cwd, force: true });
      expect(catalog.models[0]).toMatchObject({
        thinkingOptions: [{ id: "low" }, { id: "high" }],
        defaultThinkingOptionId: "low",
      });
      const session = await client.createSession({
        provider: "acp",
        cwd,
        thinkingOptionId: "high",
      });
      try {
        expect((await session.getRuntimeInfo()).thinkingOptionId).toBe("high");
        await session.setThinkingOption!("false");
        expect((await session.getRuntimeInfo()).thinkingOptionId).toBe("false");
      } finally {
        await session.close();
      }
    });
  });

  test("returns only ACP model ids because Cursor CLI ids cannot select ACP models", async () => {
    const client = new TestCursorACPAgentClient({
      sessionId: "session-1",
      models: {
        currentModelId: "gpt-5.4[context=272k,reasoning=medium,fast=false]",
        availableModels: [
          {
            modelId: "gpt-5.4[context=272k,reasoning=medium,fast=false]",
            name: "gpt-5.4",
            description: null,
          },
        ],
      },
      configOptions: [],
    });

    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: "/tmp/cursor", force: false }),
    ).resolves.toEqual({
      models: [
        {
          provider: "acp",
          id: "gpt-5.4[context=272k,reasoning=medium,fast=false]",
          label: "gpt-5.4",
          description: undefined,
          isDefault: true,
          thinkingOptions: undefined,
          defaultThinkingOptionId: undefined,
        },
      ],
      modes: [],
    });
  });

  test("does not fall back to cursor-agent models when ACP reports zero models", async () => {
    const client = new TestCursorACPAgentClient({
      sessionId: "session-1",
      models: null,
      configOptions: [],
    });

    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: "/tmp/cursor", force: false }),
    ).resolves.toEqual({
      models: [],
      modes: [],
    });
  });

  test("keeps modern Cursor models as plain ACP ids", async () => {
    const client = new TestCursorACPAgentClient({
      sessionId: "session-1",
      models: {
        currentModelId: "composer-2.5",
        availableModels: [
          {
            modelId: "composer-2.5",
            name: "Composer 2.5",
            description: null,
          },
        ],
      },
      configOptions: [fastConfigOption("false")],
    });

    await expect(
      client.fetchCatalog({ scope: "workspace", cwd: "/tmp/cursor", force: false }),
    ).resolves.toEqual({
      models: [
        {
          provider: "acp",
          id: "composer-2.5",
          label: "Composer 2.5",
          description: undefined,
          isDefault: true,
          thinkingOptions: undefined,
          defaultThinkingOptionId: undefined,
        },
      ],
      modes: [],
    });
  });

  test("exposes Cursor fast mode through provider controls", async () => {
    const client = new TestCursorACPAgentClient({
      sessionId: "session-1",
      models: null,
      configOptions: [fastConfigOption("false")],
    });

    await expect(
      client.listControls({
        provider: "acp",
        cwd: "/tmp/cursor",
      }),
    ).resolves.toEqual({
      controls: [
        {
          type: "toggle",
          key: "auto_accept",
          label: "Auto Accept",
          description: "Automatically approves ACP permission prompts.",
          tooltip: "Auto accept permission prompts",
          icon: "shield-check",
        },
        {
          type: "select",
          key: CURSOR_FAST_FEATURE_OPTION.id,
          label: "Fast",
          description: "Cursor fast mode",
          tooltip: "Select Cursor fast mode",
          icon: "zap",
          choices: [
            { value: "false", label: "Off" },
            { value: "true", label: "Fast" },
          ],
        },
      ],
      options: { fast: "false" },
    });
  });

  test("exposes the Cursor context window through provider features", async () => {
    const client = new TestCursorACPAgentClient({
      sessionId: "session-1",
      models: null,
      configOptions: [fastConfigOption("false"), contextConfigOption("300k")],
    });

    const described = await client.listControls({ provider: "acp", cwd: "/tmp/cursor" });

    expect(
      described.controls.find((control) => control.key === CURSOR_CONTEXT_FEATURE_OPTION.id),
    ).toEqual({
      type: "select",
      key: "context",
      label: "Context",
      description: "Cursor context window",
      tooltip: "Select Cursor context window",
      choices: [
        { value: "300k", label: "300K" },
        { value: "1m", label: "1M" },
      ],
    });
  });

  const COMPOSER_SESSION: SessionStateResponse = {
    sessionId: "session-1",
    models: {
      currentModelId: "composer-2.5",
      availableModels: [
        { modelId: "composer-2.5", name: "Composer 2.5", description: null },
        { modelId: "claude-opus-5-5", name: "Claude Opus 5.5", description: null },
        { modelId: "grok-4.7", name: "Grok 4.7", description: null },
      ],
    },
    configOptions: [fastConfigOption("true")],
  };
  const CATALOG_OPTIONS = {
    "composer-2.5": [fastConfigOption("false")],
    "claude-opus-5-5": [contextConfigOption("300k"), fastConfigOption("false")],
    "grok-4.7": [contextConfigOption("256k", ["256k", "500k"]), fastConfigOption("true")],
  };

  test("lists a draft model's features from the Cursor catalog without a session or switch", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);

    const described = await client.listControls({
      provider: "acp",
      cwd: "/tmp/cursor",
      model: "claude-opus-5-5",
    });

    expect(
      described.controls.map((control) => [
        control.key,
        described.options[control.key] ??
          control.defaultValue ??
          (control.type === "toggle" ? false : null),
      ]),
    ).toEqual([
      ["auto_accept", false],
      ["fast", "false"],
      ["context", "300k"],
    ]);
    expect(client.newSessions).not.toHaveBeenCalled();
    expect(client.configWrites).not.toHaveBeenCalled();
  });

  test("shows catalog defaults for Cursor's current model like any other draft model", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);

    const described = await client.listControls({
      provider: "acp",
      cwd: "/tmp/cursor",
      model: "composer-2.5",
    });

    expect(
      described.controls.map((control) => [
        control.key,
        described.options[control.key] ??
          control.defaultValue ??
          (control.type === "toggle" ? false : null),
      ]),
    ).toEqual([
      ["auto_accept", false],
      ["fast", "false"],
    ]);
  });

  test("answers later draft models from the cached catalog without starting cursor-agent", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);
    const draft = { provider: "acp", cwd: "/tmp/cursor" } as const;

    await client.listControls({ ...draft, model: "claude-opus-5-5" });
    const described = await client.listControls({ ...draft, model: "grok-4.7" });

    expect(described.options.context).toBe("256k");
    expect(client.spawns).toHaveBeenCalledTimes(1);
    expect(client.catalogReads).toHaveBeenCalledTimes(1);
  });

  test("reuses the catalog read while listing models for draft features", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);

    await client.fetchCatalog({ scope: "workspace", cwd: "/tmp/cursor", force: false });
    await client.listControls({ provider: "acp", cwd: "/tmp/cursor", model: "grok-4.7" });

    expect(client.spawns).toHaveBeenCalledTimes(1);
    expect(client.catalogReads).toHaveBeenCalledTimes(1);
  });

  test("lists no Cursor features for a draft model the catalog does not know", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);

    const described = await client.listControls({
      provider: "acp",
      cwd: "/tmp/cursor",
      model: "retired-model",
    });

    expect(described.controls.map((control) => control.key)).toEqual(["auto_accept"]);
    await client.listControls({ provider: "acp", cwd: "/tmp/cursor", model: "retired-model" });
    expect(client.catalogReads).toHaveBeenCalledTimes(1);
  });

  test("retries a transient catalog failure and expires a negative catalog result", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);
    const config = { provider: "acp", cwd: "/tmp/cursor", model: "retired-model" };
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000);
    client.catalogReads.mockImplementationOnce(() => {
      throw new Error("temporary failure");
    });

    try {
      await expect(client.listControls(config)).rejects.toThrow("temporary failure");
      await client.listControls(config);
      await client.listControls(config);
      expect(client.catalogReads).toHaveBeenCalledTimes(2);
      clock.mockReturnValue(301_001);
      await client.listControls(config);
      expect(client.catalogReads).toHaveBeenCalledTimes(3);
    } finally {
      clock.mockRestore();
    }
  });

  test("starts new agents with the catalog defaults the creation form showed", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);

    await expect(
      client.resolveCreateProviderOptions({
        provider: "acp",
        cwd: "/tmp/cursor",
        model: "claude-opus-5-5",
        providerOptions: { auto_accept: true },
      }),
    ).resolves.toEqual({ auto_accept: true, fast: "false", context: "300k" });
  });

  test("keeps offered choices and replaces ones the new agent's model does not offer", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);

    await expect(
      client.resolveCreateProviderOptions({
        provider: "acp",
        cwd: "/tmp/cursor",
        model: "grok-4.7",
        providerOptions: { context: "1m", fast: false, auto_accept: true },
      }),
    ).resolves.toEqual({ context: "256k", fast: false, auto_accept: true });
  });

  test("omits only retired Cursor controls for a model with no offered features", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);
    await expect(
      client.resolveCreateProviderOptions({
        provider: "acp",
        cwd: "/tmp/cursor",
        model: "retired-model",
        providerOptions: { fast: true, context: "1m", auto_accept: true, custom: "keep" },
      }),
    ).resolves.toEqual({ auto_accept: true, custom: "keep" });
  });

  test("leaves feature values alone when a new agent has no model to describe", async () => {
    const client = new TestCursorACPAgentClient(COMPOSER_SESSION, CATALOG_OPTIONS);

    await expect(
      client.resolveCreateProviderOptions({
        provider: "acp",
        cwd: "/tmp/cursor",
        providerOptions: { context: "1m" },
      }),
    ).resolves.toEqual({ context: "1m" });
    expect(client.spawns).not.toHaveBeenCalled();
  });
});

describe("CursorACPAgentClient session start", () => {
  // Kimi K3 exposes reasoning but no fast option.
  const KIMI_K3_CONFIG_OPTIONS: SessionConfigOption[] = [
    {
      id: "reasoning",
      name: "Reasoning",
      category: "thought_level",
      type: "select",
      currentValue: "max",
      options: [
        { value: "low", name: "Low" },
        { value: "high", name: "High" },
        { value: "max", name: "Max" },
      ],
    },
  ];

  function createCursorSession(
    config: Partial<AgentSessionConfig>,
    session: {
      currentModelId: string;
      configOptions: SessionConfigOption[];
      setSessionConfigOption?: (params: {
        configId: string;
        value: string;
      }) => Promise<{ configOptions: SessionConfigOption[] }>;
      setSessionModel?: () => Promise<undefined>;
    } = { currentModelId: "kimi-k3", configOptions: KIMI_K3_CONFIG_OPTIONS },
    logger = createTestLogger(),
  ): ACPAgentSession {
    class StubbedCursorSession extends ACPAgentSession {
      protected override async spawnProcess(): Promise<SpawnedACPProcess> {
        return {
          child: { kill: vi.fn(), exitCode: 0, signalCode: null, once: vi.fn() },
          connection: {
            newSession: vi.fn().mockResolvedValue({
              sessionId: "session-1",
              models: {
                currentModelId: session.currentModelId,
                availableModels: [
                  { modelId: "composer-2.5", name: "Composer 2.5", description: null },
                  { modelId: "kimi-k3", name: "Kimi K3", description: null },
                  { modelId: "claude-opus-5-5", name: "Claude Opus 5.5", description: null },
                  { modelId: "claude-opus-4-8", name: "Claude Opus 4.8", description: null },
                ],
              },
              configOptions: session.configOptions,
            }),
            // cursor-agent switches the model without returning refreshed config options.
            unstable_setSessionModel:
              session.setSessionModel ?? vi.fn().mockResolvedValue(undefined),
            setSessionConfigOption:
              session.setSessionConfigOption ??
              vi.fn().mockResolvedValue({ configOptions: session.configOptions }),
          },
          initialize: { agentCapabilities: {} },
        } as SpawnedACPProcess;
      }
    }

    return new StubbedCursorSession(
      { provider: "acp", cwd: "/tmp/cursor", ...config },
      {
        provider: "acp",
        logger,
        defaultCommand: ["cursor-agent", "acp"],
        defaultModes: [],
        capabilities: { supportsStreaming: true, supportsSessionPersistence: true },
        configFeatureOptions: [CURSOR_FAST_FEATURE_OPTION, CURSOR_CONTEXT_FEATURE_OPTION],
      },
    );
  }

  function modelConfigOption(currentValue: string): SessionConfigOption {
    return {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: [
        { value: "composer-2.5", name: "Composer 2.5" },
        { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
        { value: "claude-opus-4-8", name: "Claude Opus 4.8" },
      ],
    };
  }

  function effortConfigOption(currentValue: string): SessionConfigOption {
    return {
      id: "effort",
      name: "Effort",
      category: "thought_level",
      type: "select",
      currentValue,
      options: ["low", "medium", "high", "xhigh"].map((value) => ({ value, name: value })),
    };
  }

  test("starts on a model without a fast variant while Fast is still stored", async () => {
    // The composer stored Fast while a fast-capable model was selected, and it is
    // still stored after the draft moved to a model that has no fast variant.
    const warn = captureWarnings();
    const session = createCursorSession(
      { model: "kimi-k3", providerOptions: { [CURSOR_FAST_FEATURE_OPTION.id]: "true" } },
      { currentModelId: "kimi-k3", configOptions: KIMI_K3_CONFIG_OPTIONS },
      warn.logger,
    );

    await session.initializeNewSession();

    expect(session.id).toBe("session-1");
    expect(warn.messages()).toContain(
      "acp cannot apply ACP feature 'fast' to the current model; using the provider default",
    );
  });

  test("starts when the CLI rejects a stored feature the switched-to model dropped", async () => {
    // The CLI keeps the pre-switch config options for the session, so Fast is
    // still listed after the model moves to one that has no fast variant.
    const warn = captureWarnings();
    const session = createCursorSession(
      { model: "kimi-k3", providerOptions: { [CURSOR_FAST_FEATURE_OPTION.id]: "true" } },
      {
        currentModelId: "composer-2.5",
        configOptions: [fastConfigOption("false"), ...KIMI_K3_CONFIG_OPTIONS],
        setSessionConfigOption: vi.fn().mockRejectedValue(
          Object.assign(new Error("Invalid params"), {
            code: -32602,
            data: { message: "Unknown model config option: fast" },
          }),
        ),
      },
      warn.logger,
    );

    await session.initializeNewSession();

    expect(session.id).toBe("session-1");
    expect(warn.messages()).toContain(
      "acp cannot apply ACP feature 'fast' to the current model; using the provider default",
    );
  });

  test("still fails session start when a stored feature write fails for another reason", async () => {
    const session = createCursorSession(
      { model: "kimi-k3", providerOptions: { [CURSOR_FAST_FEATURE_OPTION.id]: "true" } },
      {
        currentModelId: "composer-2.5",
        configOptions: [fastConfigOption("false"), ...KIMI_K3_CONFIG_OPTIONS],
        setSessionConfigOption: vi.fn().mockRejectedValue(new Error("write EPIPE")),
      },
    );

    await expect(session.initializeNewSession()).rejects.toThrow("write EPIPE");
  });

  test("drops the previous thinking level when the selected model has no thought control", async () => {
    const session = createCursorSession(
      {},
      {
        currentModelId: "claude-opus-5-5",
        configOptions: [modelConfigOption("claude-opus-5-5"), effortConfigOption("high")],
        setSessionConfigOption: async ({ value }) => ({
          configOptions: [modelConfigOption(value)],
        }),
      },
    );
    try {
      await session.initializeNewSession();
      expect(await session.getRuntimeInfo()).toMatchObject({ thinkingOptionId: "high" });
      await session.setModel("composer-2.5");
      expect(await session.getRuntimeInfo()).toMatchObject({
        model: "composer-2.5",
        thinkingOptionId: null,
      });
    } finally {
      await session.close();
    }
  });

  test("reports the failure when the user turns Fast on for a model without it", async () => {
    const session = createCursorSession({ model: "kimi-k3" });
    await session.initializeNewSession();

    await expect(session.applyOptions({ [CURSOR_FAST_FEATURE_OPTION.id]: "true" })).rejects.toThrow(
      "acp does not expose ACP feature 'fast'",
    );
  });

  test("removing auto_accept returns the session to asking for permission", async () => {
    const session = createCursorSession({ model: "composer-2.5" });
    await session.initializeNewSession();
    const request = {
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-1", title: "Run command", kind: "execute", status: "pending" },
      options: [{ optionId: "allow-always", name: "Always allow", kind: "allow_always" }],
    } as const;

    await session.applyOptions({ auto_accept: true });
    await expect(session.requestPermission({ ...request })).resolves.toEqual({
      outcome: { outcome: "selected", optionId: "allow-always" },
    });
    await expect(session.applyOptions({ auto_accept: null })).resolves.toEqual({});

    void session.requestPermission({ ...request });
    await vi.waitFor(() => expect(session.getPendingPermissions()).toHaveLength(1));
  });

  test("a rejected patch leaves auto_accept as it was", async () => {
    const session = createCursorSession({ model: "kimi-k3" });
    await session.initializeNewSession();

    await expect(
      session.applyOptions({ auto_accept: true, [CURSOR_FAST_FEATURE_OPTION.id]: "true" }),
    ).rejects.toThrow("acp does not expose ACP feature 'fast'");

    void session.requestPermission({
      sessionId: "session-1",
      toolCall: { toolCallId: "tool-1", title: "Run command", kind: "execute", status: "pending" },
      options: [{ optionId: "allow-always", name: "Always allow", kind: "allow_always" }],
    });
    await vi.waitFor(() => expect(session.getPendingPermissions()).toHaveLength(1));
  });

  test("applies only the selects the patch sets", async () => {
    const setSessionConfigOption = vi.fn(async (request: { value: string }) => ({
      configOptions: [fastConfigOption(request.value === "true" ? "true" : "false")],
    }));
    const session = createCursorSession(
      { model: "composer-2.5" },
      {
        currentModelId: "composer-2.5",
        configOptions: [fastConfigOption("false")],
        setSessionConfigOption,
      },
    );
    await session.initializeNewSession();

    await session.applyOptions({ [CURSOR_FAST_FEATURE_OPTION.id]: "true" });
    await session.applyOptions({});

    expect(setSessionConfigOption.mock.calls.map(([request]) => request.value)).toEqual(["true"]);
  });

  test("still fails session start when the provider rejects a write it should accept", async () => {
    // No model switch, so the session's options came straight from session/new and the
    // provider disagreeing about a feature it just advertised is a real failure.
    const session = createCursorSession(
      { model: "composer-2.5", providerOptions: { [CURSOR_FAST_FEATURE_OPTION.id]: "true" } },
      {
        currentModelId: "composer-2.5",
        configOptions: [fastConfigOption("false")],
        setSessionConfigOption: vi.fn().mockRejectedValue(
          Object.assign(new Error("Invalid params"), {
            code: -32602,
            data: { message: "sessionId is required" },
          }),
        ),
      },
    );

    await expect(session.initializeNewSession()).rejects.toThrow("Invalid params");
  });

  test("applies the stored context window when the session starts", async () => {
    const setSessionConfigOption = vi
      .fn()
      .mockResolvedValue({ configOptions: [contextConfigOption("1m")] });
    const session = createCursorSession(
      { model: "claude-opus-5-5", providerOptions: { [CURSOR_CONTEXT_FEATURE_OPTION.id]: "1m" } },
      {
        currentModelId: "claude-opus-5-5",
        configOptions: [contextConfigOption("300k")],
        setSessionConfigOption,
      },
    );

    await session.initializeNewSession();

    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "context",
      value: "1m",
    });
    await expect(session.applyOptions({ context: "1m" })).resolves.toEqual({});
    expect(setSessionConfigOption).toHaveBeenCalledTimes(1);
  });

  test("starts on a model whose context windows do not include the stored one", async () => {
    // Opus offers 300K while Sonnet 4.6 offers 200K, so a stored 300K has no match.
    const warn = captureWarnings();
    const session = createCursorSession(
      {
        model: "claude-sonnet-4-6",
        providerOptions: { [CURSOR_CONTEXT_FEATURE_OPTION.id]: "300k" },
      },
      {
        currentModelId: "claude-sonnet-4-6",
        configOptions: [contextConfigOption("200k", ["200k", "1m"])],
      },
      warn.logger,
    );

    await session.initializeNewSession();

    expect(session.id).toBe("session-1");
    expect(warn.messages()).toContain(
      "acp cannot apply ACP feature 'context' to the current model; using the provider default",
    );
  });

  test("reports the failure when the user picks a context window the model does not offer", async () => {
    const session = createCursorSession(
      { model: "claude-sonnet-4-6" },
      {
        currentModelId: "claude-sonnet-4-6",
        configOptions: [contextConfigOption("200k", ["200k", "1m"])],
      },
    );
    await session.initializeNewSession();

    await expect(
      session.applyOptions({ [CURSOR_CONTEXT_FEATURE_OPTION.id]: "300k" }),
    ).rejects.toThrow("acp feature 'context' does not include option '300k'");
  });

  test("switches models through the model config option so the new model's options apply", async () => {
    // Composer has Fast but no context window; Opus 5.5 has a context window.
    const setSessionModel = vi.fn().mockResolvedValue(undefined);
    const setSessionConfigOption = vi.fn().mockResolvedValue({
      configOptions: [modelConfigOption("claude-opus-5-5"), contextConfigOption("1m")],
    });
    const session = createCursorSession(
      { model: "claude-opus-5-5" },
      {
        currentModelId: "composer-2.5",
        configOptions: [modelConfigOption("composer-2.5"), fastConfigOption("true")],
        setSessionConfigOption,
        setSessionModel,
      },
    );

    await session.initializeNewSession();

    expect(setSessionModel).not.toHaveBeenCalled();
    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "model",
      value: "claude-opus-5-5",
    });
    expect(session.controls.map((control) => control.key)).toEqual(["auto_accept", "context"]);
  });

  test("writes the configured thinking level when the switched-to model reports another", async () => {
    // Opus 5.5 was last used at xhigh; Opus 4.8 comes back at high after the switch.
    const setSessionConfigOption = vi.fn(
      async ({ configId, value }: { configId: string; value: string }) => ({
        configOptions:
          configId === "model"
            ? [modelConfigOption(value), effortConfigOption("high")]
            : [modelConfigOption("claude-opus-4-8"), effortConfigOption(value)],
      }),
    );
    const session = createCursorSession(
      { model: "claude-opus-4-8", thinkingOptionId: "xhigh" },
      {
        currentModelId: "claude-opus-5-5",
        configOptions: [modelConfigOption("claude-opus-5-5"), effortConfigOption("xhigh")],
        setSessionConfigOption,
      },
    );

    await session.initializeNewSession();

    expect(setSessionConfigOption).toHaveBeenLastCalledWith({
      sessionId: "session-1",
      configId: "effort",
      value: "xhigh",
    });
  });

  test("switches with session/set_model when the session lists no model config option", async () => {
    const setSessionModel = vi.fn().mockResolvedValue(undefined);
    const session = createCursorSession(
      { model: "claude-opus-5-5" },
      {
        currentModelId: "composer-2.5",
        configOptions: [fastConfigOption("true")],
        setSessionModel,
      },
    );

    await session.initializeNewSession();

    expect(setSessionModel).toHaveBeenCalledWith({
      sessionId: "session-1",
      modelId: "claude-opus-5-5",
    });
  });
});

describe("CursorACPAgentClient usage session", () => {
  test("matches usage sources as cursor, with the agent's provider and launch env", async () => {
    await withFakeACPAgent(async (command, cwd) => {
      const client = new CursorACPAgentClient({
        logger: createTestLogger(),
        command,
        env: { XDG_CONFIG_HOME: "/profile/config" },
      });
      const session = await client.createSession(
        { provider: "acp", cwd },
        { agentId: "agent-1", env: { HOME: "/agent/home" } },
      );
      const usage = session.usageSession?.();
      expect(usage).toMatchObject({
        provider: "cursor",
        env: { XDG_CONFIG_HOME: "/profile/config", HOME: "/agent/home" },
      });
      expect(session.usageSession?.()?.sessionKey).toBe(usage?.sessionKey);
      await session.close();
      expect(session.usageSession?.()).toBeNull();
    });
  });

  test("leaves other ACP agents without a usage session", async () => {
    await withFakeACPAgent(async (command, cwd) => {
      const client = new GenericACPAgentClient({ logger: createTestLogger(), command });
      const session = await client.createSession({ provider: "acp", cwd });
      try {
        expect(session.usageSession?.()).toBeNull();
      } finally {
        await session.close();
      }
    });
  });
});

async function withFakeACPAgent(
  run: (command: [string, ...string[]], cwd: string) => Promise<void>,
): Promise<void> {
  const testDir = await mkdtemp(path.join(tmpdir(), "paseo-cursor-usage-"));
  try {
    const scriptPath = path.join(testDir, "fake-acp-agent.cjs");
    await writeFile(scriptPath, fakeACPAgentScript, "utf8");
    await run([process.execPath, scriptPath], testDir);
  } finally {
    await rm(testDir, { recursive: true, force: true });
  }
}

const fakeACPAgentScript = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const dualSelect = process.argv[2] === "dual-select";
const configOptions = [
  { id: "thinking", name: "Thinking", category: "thought_level", type: "select", currentValue: "true",
    options: [{value: "false", name: "Off"}, {value: "true", name: "On"}] },
  { id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: "low",
    options: [{value: "low", name: "Low"}, {value: "high", name: "High"}] },
];
function write(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === "initialize") {
    write({ id: message.id, result: { protocolVersion: message.params?.protocolVersion ?? 1, agentCapabilities: {} } });
  } else if (message.method === "session/new") {
    write({ id: message.id, result: { sessionId: "session-1", ...(dualSelect ? {
      models: { currentModelId: "test-model", availableModels: [{ modelId: "test-model", name: "Test model" }] },
      configOptions,
    } : {}) } });
  } else if (message.method === "cursor/list_available_models" && dualSelect) {
    write({ id: message.id, result: { models: [{ value: "test-model", name: "Test model", configOptions }] } });
  } else if (message.method === "session/set_config_option" && dualSelect) {
    const option = configOptions.find(option => option.id === message.params.configId);
    if (option?.options.some(choice => choice.value === message.params.value)) {
      option.currentValue = message.params.value;
      write({ id: message.id, result: {configOptions} });
    } else {
      write({ id: message.id, error: {code: -32602, message: "Invalid option value"} });
    }
  } else if (message.id !== undefined) {
    write({ id: message.id, result: {} });
  }
});
`;
