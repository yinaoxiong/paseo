/* eslint-disable paseo/require-poll-timeout */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pino from "pino";
import { describe, expect, test, vi } from "vitest";

import { AgentManager } from "../agent-manager.js";
import { toAgentPayload } from "../agent-projections.js";
import { TestAgentStorage as AgentStorage } from "../../test-utils/agent-storage.js";
import { featuresFromControls } from "@getpaseo/protocol/option-controls";
import { convertLegacyOptions, applyProviderOptionsPatch } from "../option-controls.js";
import type {
  AgentClient,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent-sdk-types.js";
import { CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  waitForNextTimelineItem,
  type FakeCodexAppServer,
} from "./codex/test-utils/fake-app-server.js";
import { createTestLogger } from "../../../test-utils/test-logger.js";

const CODEX_PROVIDER = "codex";

interface CollaborationModeRecord {
  name: string;
  mode?: string | null;
  model?: string | null;
  reasoning_effort?: string | null;
  developer_instructions?: string | null;
}

const TEST_SPEED_MODELS = [
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
  "gpt-5.4",
].map((id) => ({
  id,
  isDefault: id === "gpt-5.4",
  defaultReasoningEffort: "medium",
  serviceTiers: [{ id: "priority", name: "Fast", description: "Faster processing" }],
}));

function speedControlWith(choices: { value: string; label: string }[]) {
  return {
    type: "select",
    key: "service_tier",
    label: "Speed",
    description: "Choose processing speed. Faster tiers increase usage.",
    tooltip: "Select speed",
    icon: "zap",
    desktopTrigger: "icon",
    defaultValue: "default",
    choices,
  };
}

/** The Speed control for a model that advertises Fast. */
function speedControl() {
  return speedControlWith([
    { value: "default", label: "Normal" },
    { value: "flex", label: "Flex" },
    { value: "priority", label: "Fast" },
  ]);
}

/**
 * Flex is a Codex tier rather than a catalog one, so a model that advertises no speed still
 * offers Normal and Flex.
 */
function flexSpeedControl() {
  return speedControlWith([
    { value: "default", label: "Normal" },
    { value: "flex", label: "Flex" },
  ]);
}

const PLAN_CONTROL = {
  type: "toggle",
  key: "plan_mode",
  label: "Plan",
  description: "Switch Codex into planning-only collaboration mode",
  tooltip: "Toggle plan mode",
  icon: "list-todo",
};

const TEST_COLLABORATION_MODES: CollaborationModeRecord[] = [
  {
    name: "Code",
    mode: "code",
    developer_instructions: "Built-in code mode",
  },
  {
    name: "Plan",
    mode: "plan",
    developer_instructions: "Built-in plan mode",
  },
];

type CodexFeaturesTestSession = AgentSession;

interface CapturedLogEntry {
  level?: number;
  msg?: string;
  [key: string]: unknown;
}

function createCapturedLogger(): { logger: pino.Logger; entries: CapturedLogEntry[] } {
  const entries: CapturedLogEntry[] = [];
  const logger = pino(
    { level: "debug" },
    {
      write(line: string) {
        entries.push(JSON.parse(line) as CapturedLogEntry);
      },
    },
  );
  return { logger, entries };
}

function createConfig(overrides: Partial<AgentSessionConfig> = {}): AgentSessionConfig {
  return {
    provider: CODEX_PROVIDER,
    cwd: "/tmp/codex-fast-mode-test",
    modeId: "auto",
    model: "gpt-5.4",
    ...overrides,
  };
}

function createSessionHarness(
  configOverrides: Partial<AgentSessionConfig> = {},
  options: { logger?: pino.Logger; models?: unknown[]; userAgent?: string } = {},
): {
  session: CodexFeaturesTestSession;
  appServer: FakeCodexAppServer;
} {
  const config = createConfig(configOverrides);
  const appServer = createFakeCodexAppServer({
    initialize: () => ({ userAgent: options.userAgent ?? "codex/0.156.0" }),
    "collaborationMode/list": () => ({ data: TEST_COLLABORATION_MODES }),
    "model/list": () => ({ data: options.models ?? TEST_SPEED_MODELS }),
  });
  const session = new CodexAppServerAgentSession(
    { ...config, provider: CODEX_PROVIDER },
    null,
    options.logger ?? createTestLogger(),
    async () => appServer.child,
  ) as CodexFeaturesTestSession;
  return { session, appServer };
}

async function createConnectedSession(
  configOverrides: Partial<AgentSessionConfig> = {},
  options: { logger?: pino.Logger; models?: unknown[]; userAgent?: string } = {},
): Promise<{
  session: CodexFeaturesTestSession;
  appServer: FakeCodexAppServer;
}> {
  const harness = createSessionHarness(configOverrides, options);
  await harness.session.connect();
  harness.appServer.assertNoErrors();
  return harness;
}

describe("Codex MCP startup logging", () => {
  test("warns on failed startup without logging credentials even at trace level", async () => {
    const capture = createCapturedLogger();
    capture.logger.level = "trace";
    const { session, appServer } = await createConnectedSession({}, { logger: capture.logger });
    try {
      const processed = waitForNextTimelineItem(session);
      const secret = "test-mcp-bearer-secret";
      const responseBody = `Authorization: Bearer ${secret}; private response body`;
      appServer.child.stdout.write(
        JSON.stringify({
          method: "mcpServer/startupStatus/updated",
          params: {
            threadId: "thread-1",
            name: "paseo",
            status: "failed",
            error: `MCP client for \`paseo\` failed to start: MCP startup failed: handshaking with MCP server failed: Send message error Transport [test] error: unexpected server response: HTTP 502: ${responseBody}`,
            failureReason: null,
          },
        }) + "\n",
      );
      appServer.warns({ threadId: "thread-1", message: "Notification queue drained" });
      await processed;

      expect(capture.entries.filter((entry) => (entry.level ?? 0) >= 40)).toEqual([
        expect.objectContaining({
          level: 40,
          msg: "Codex MCP server startup failed",
          serverName: "paseo",
          status: "failed",
          error: "HTTP 502",
          sessionId: "thread-1",
        }),
      ]);
      expect(JSON.stringify(capture.entries)).not.toContain(secret);
      expect(JSON.stringify(capture.entries)).not.toContain("private response body");
    } finally {
      await session.close();
    }
  });

  test("logs non-failure startup updates at debug level", async () => {
    const capture = createCapturedLogger();
    const { session, appServer } = await createConnectedSession({}, { logger: capture.logger });
    try {
      const processed = waitForNextTimelineItem(session);
      const statuses = ["starting", "ready", "cancelled"];
      for (const status of statuses) {
        appServer.child.stdout.write(
          JSON.stringify({
            method: "mcpServer/startupStatus/updated",
            params: {
              threadId: "thread-1",
              name: "paseo",
              status,
              error: null,
              failureReason: null,
            },
          }) + "\n",
        );
      }
      appServer.warns({ threadId: "thread-1", message: "Notification queue drained" });
      await processed;

      expect(capture.entries.filter((entry) => (entry.level ?? 0) >= 40)).toEqual([]);
      expect(capture.entries.filter((entry) => entry.serverName === "paseo")).toEqual(
        statuses.map((status) => expect.objectContaining({ level: 20, status })),
      );
    } finally {
      await session.close();
    }
  });
});

describe("Codex app-server provider controls", () => {
  test("GPT-6.1 Sol offers catalog speed tiers and sends Ultrafast", async () => {
    const { session, appServer } = await createConnectedSession(
      { model: "gpt-6.1-sol" },
      {
        models: [
          {
            id: "gpt-6.1-sol",
            serviceTiers: [
              { id: "priority", name: "Fast", description: "Faster processing" },
              { id: "ultrafast", name: "Ultrafast", description: "Lowest latency" },
            ],
          },
        ],
      },
    );
    try {
      expect(session.controls).toContainEqual(
        expect.objectContaining({
          key: "service_tier",
          type: "select",
          defaultValue: "default",
          choices: [
            { value: "default", label: "Normal" },
            { value: "flex", label: "Flex" },
            { value: "priority", label: "Fast" },
            { value: "ultrafast", label: "Ultrafast" },
          ],
        }),
      );
      await session.applyOptions?.({ service_tier: "ultrafast" });
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        serviceTier: "ultrafast",
      });
    } finally {
      await session.close();
    }
  });

  test("new models and service tiers work without a Paseo catalog update", async () => {
    const { session, appServer } = await createConnectedSession(
      { model: "future-codex-model" },
      {
        models: [
          {
            id: "future-codex-model",
            serviceTiers: [
              { id: "future-tier", name: "Future speed", description: "A newly advertised tier" },
            ],
          },
        ],
      },
    );
    try {
      expect(session.controls).toContainEqual(
        expect.objectContaining({
          key: "service_tier",
          choices: [
            { value: "default", label: "Normal" },
            { value: "flex", label: "Flex" },
            { value: "future-tier", label: "Future speed" },
          ],
        }),
      );
      await session.applyOptions?.({ service_tier: "future-tier" });
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        model: "future-codex-model",
        serviceTier: "future-tier",
      });
    } finally {
      await session.close();
    }
  });

  test.each(["priority", "ultrafast"])(
    "restores %s and Normal explicitly overrides an existing thread tier",
    async (tier) => {
      const { session, appServer } = await createConnectedSession(
        { model: "future-model", providerOptions: { service_tier: tier } },
        {
          models: [
            {
              id: "future-model",
              serviceTiers: [
                { id: "priority", name: "Fast", description: "Fast processing" },
                { id: "ultrafast", name: "Ultrafast", description: "Ultra processing" },
              ],
            },
          ],
        },
      );
      try {
        await session.getRuntimeInfo();
        await session.applyOptions?.({ service_tier: "default" });
        await session.startTurn("hello");
        await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
          serviceTier: "default",
        });
      } finally {
        await session.close();
      }
    },
  );

  test.each(["priority", "ultrafast"])("restores %s from providerOptions", async (tier) => {
    const { session, appServer } = await createConnectedSession(
      { model: "future-model", providerOptions: { service_tier: tier } },
      {
        models: [
          {
            id: "future-model",
            serviceTiers: [
              { id: "priority", name: "Fast", description: "Fast processing" },
              { id: "ultrafast", name: "Ultrafast", description: "Ultra processing" },
            ],
          },
        ],
      },
    );
    try {
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({ serviceTier: tier });
    } finally {
      await session.close();
    }
  });

  test("rejects unadvertised tiers and non-string values", async () => {
    const { session, appServer } = await createConnectedSession();
    try {
      for (const value of ["ultrafast", "bogus"]) {
        await expect(session.applyOptions?.({ service_tier: value })).rejects.toThrow(
          "is not available",
        );
      }
      await expect(session.applyOptions?.({ service_tier: true })).rejects.toThrow();
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({ serviceTier: "default" });
    } finally {
      await session.close();
    }
  });

  test("switching to a model without the selected tier resets speed", async () => {
    const { session, appServer } = await createConnectedSession(
      { model: "ultra-model", providerOptions: { service_tier: "ultrafast" } },
      {
        models: [
          {
            id: "ultra-model",
            serviceTiers: [{ id: "ultrafast", name: "Ultrafast", description: "Ultra processing" }],
          },
          ...TEST_SPEED_MODELS,
        ],
      },
    );
    try {
      await session.setModel("gpt-6.1-sol");
      expect(session.controls).toContainEqual(
        expect.objectContaining({
          key: "service_tier",
          choices: [
            { value: "default", label: "Normal" },
            { value: "flex", label: "Flex" },
            { value: "priority", label: "Fast" },
          ],
        }),
      );
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({ serviceTier: "default" });
    } finally {
      await session.close();
    }
  });

  test("a Fast chosen as `fast` is kept as the catalog's id, so a model with a different Fast id resets it", async () => {
    const { session, appServer } = await createConnectedSession(
      { model: "model-a" },
      {
        models: [
          {
            id: "model-a",
            isDefault: true,
            serviceTiers: [{ id: "priority", name: "Fast", description: "Faster" }],
          },
          {
            id: "model-b",
            serviceTiers: [{ id: "rapid", name: "Fast", description: "Faster" }],
          },
        ],
      },
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));
    try {
      await expect(session.applyOptions?.({ service_tier: "fast" })).resolves.toEqual({
        service_tier: "priority",
      });

      await session.setModel("model-b");

      // The option the session reports and the tier the turn runs are the same speed.
      expect(events.filter((event) => event.type === "options_changed")).toEqual([
        expect.objectContaining({ patch: { service_tier: "default" } }),
      ]);
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({ serviceTier: "default" });
    } finally {
      await session.close();
    }
  });

  test("`fast` maps to the catalog's request id", async () => {
    const { session, appServer } = await createConnectedSession();
    try {
      await session.applyOptions?.({ service_tier: "fast" });
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        serviceTier: "priority",
      });
    } finally {
      await session.close();
    }
  });

  test.each([
    "gpt-6-astra",
    "gpt-6.1-sol",
    "gpt-6-sol",
    "gpt-6-luna",
    "gpt-5.6",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    "gpt-5.5",
    "gpt-5.4",
  ])("exposes and sends Fast for %s", async (model) => {
    const { session, appServer } = await createConnectedSession({ model });
    try {
      expect(session.controls).toContainEqual(
        expect.objectContaining({
          key: "service_tier",
          defaultValue: "default",
        }),
      );
      await session.applyOptions?.({ service_tier: "priority" });
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        model,
        serviceTier: "priority",
      });
    } finally {
      await session.close();
    }
  });

  test.each([
    "gpt-5.3-codex-spark",
    "gpt-5.3-codex",
    "gpt-5.4-mini",
    "gpt-5.4-nano",
    "gpt-5.5-pro",
    "gpt-5",
    "gpt-4.1",
    "o3",
    "o4-mini",
    "gpt-6-unknown",
  ])("does not expose or restore Fast for %s", async (model) => {
    const { session, appServer } = await createConnectedSession({
      model,
      providerOptions: { service_tier: "fast" },
    });
    const fresh = await createConnectedSession({ model });
    try {
      // Flex is not a catalog tier, so it stays on offer; the Fast the record asked for does not.
      expect(session.controls).toEqual([flexSpeedControl(), PLAN_CONTROL]);
      await expect(fresh.session.applyOptions?.({ service_tier: "fast" })).rejects.toThrow(
        `Codex speed 'fast' is not available for model '${model}'`,
      );
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        serviceTier: "default",
      });
    } finally {
      await session.close();
      await fresh.session.close();
    }
  });

  test("restores Fast on Astra and preserves it when switching supported models", async () => {
    const { session, appServer } = await createConnectedSession({
      model: "gpt-6-astra",
      providerOptions: { service_tier: "fast" },
    });
    try {
      await session.setModel("gpt-5.6-sol");
      await session.setModel("gpt-6-astra");
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        model: "gpt-6-astra",
        serviceTier: "priority",
      });
    } finally {
      await session.close();
    }
  });

  test("controls return the speed selector and plan toggle when supported", async () => {
    const { session, appServer } = await createConnectedSession();

    expect(session.controls).toEqual([speedControl(), PLAN_CONTROL]);

    await session.applyOptions?.({ service_tier: "priority", plan_mode: true });
    await session.startTurn("hello");

    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
      serviceTier: "priority",
      collaborationMode: expect.objectContaining({ mode: "plan" }),
    });
  });

  test("controls offer Flex and the plan toggle when a model advertises no speed", async () => {
    const { session } = await createConnectedSession({ model: "gpt-3.5-turbo" });

    expect(session.controls).toEqual([flexSpeedControl(), PLAN_CONTROL]);
  });

  test("constructor ignores restored fast mode when model does not support it", async () => {
    const { session, appServer } = await createConnectedSession({
      model: "gpt-3.5-turbo",
      providerOptions: { service_tier: "fast" },
    });

    expect(session.controls).toEqual([flexSpeedControl(), PLAN_CONTROL]);

    await session.startTurn("hello");
    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
      serviceTier: "default",
    });
  });

  test("selecting Fast sends the catalog service tier", async () => {
    const { session, appServer } = await createConnectedSession();

    await session.applyOptions?.({ service_tier: "priority" });
    await session.startTurn("hello");

    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
      serviceTier: "priority",
    });
  });

  test.each([
    { name: "a model catalog", models: TEST_SPEED_MODELS },
    { name: "an empty model catalog", models: [] },
  ])("older Codex clears saved Flex with $name", async ({ models }) => {
    const { session, appServer } = await createConnectedSession(
      { thinkingOptionId: "medium", providerOptions: { service_tier: "flex" } },
      { models, userAgent: "codex/0.155.0" },
    );
    try {
      const speed = session.controls?.find((control) => control.key === "service_tier");
      expect(
        speed?.type === "select" && speed.choices.some((choice) => choice.value === "flex"),
      ).toBeFalsy();
      await expect(session.applyOptions?.({ service_tier: "flex" })).rejects.toThrow(
        "Codex speed 'flex' is not available",
      );
      expect(session.openOptionsPatch).toEqual({ service_tier: "default" });
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({ serviceTier: "default" });
    } finally {
      await session.close();
    }
  });

  test("Flex is offered on a model that advertises no speed and reaches the turn", async () => {
    const { session, appServer } = await createConnectedSession({ model: "gpt-3.5-turbo" });
    try {
      await session.applyOptions?.({ service_tier: "flex" });
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        serviceTier: "flex",
      });
    } finally {
      await session.close();
    }
  });

  test("a restored Flex runs on Flex instead of falling back to Normal", async () => {
    const { session, appServer } = await createConnectedSession({
      providerOptions: { service_tier: "flex" },
    });
    try {
      // Nothing to report: the session runs the speed it was given.
      expect(session.openOptionsPatch).toEqual({});
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        serviceTier: "flex",
      });
    } finally {
      await session.close();
    }
  });

  test("Flex survives a switch to a model that advertises no speed", async () => {
    const { session, appServer } = await createConnectedSession({
      providerOptions: { service_tier: "flex" },
    });
    try {
      await session.setModel("gpt-3.5-turbo");
      await session.startTurn("hello");
      await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
        serviceTier: "flex",
      });
    } finally {
      await session.close();
    }
  });

  test("a catalog that advertises Flex keeps its own name and is not listed twice", async () => {
    const { session } = await createConnectedSession(
      { model: "flex-model" },
      {
        models: [
          {
            id: "flex-model",
            serviceTiers: [{ id: "flex", name: "Slow lane", description: "Slower processing" }],
          },
        ],
      },
    );
    try {
      expect(session.controls).toContainEqual(
        expect.objectContaining({
          key: "service_tier",
          choices: [
            { value: "default", label: "Normal" },
            { value: "flex", label: "Slow lane" },
          ],
        }),
      );
    } finally {
      await session.close();
    }
  });

  test("selecting Normal after Fast explicitly selects Normal", async () => {
    const { session, appServer } = await createConnectedSession({
      providerOptions: { service_tier: "fast" },
    });

    await session.applyOptions?.({ service_tier: "default" });
    await session.startTurn("hello");

    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
      serviceTier: "default",
    });
  });

  test('applyOptions({ service_tier: "fast" }) rejects models that do not support fast mode', async () => {
    const { session } = await createConnectedSession({ model: "gpt-3.5-turbo" });

    await expect(session.applyOptions?.({ service_tier: "fast" })).rejects.toThrow(
      "Codex speed 'fast' is not available for model 'gpt-3.5-turbo'",
    );
  });

  test("applyOptions invalidates runtime info", async () => {
    const { session } = await createConnectedSession();

    await expect(session.getRuntimeInfo()).resolves.not.toMatchObject({
      extra: { collaborationMode: "Plan" },
    });

    await session.applyOptions?.({ plan_mode: true });

    await expect(session.getRuntimeInfo()).resolves.toMatchObject({
      extra: { collaborationMode: "Plan" },
    });
  });

  test("constructor restores composer options from config.providerOptions", async () => {
    const { session, appServer } = await createConnectedSession({
      providerOptions: { service_tier: "fast", plan_mode: true },
    });
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    expect(session.controls).toEqual([speedControl(), PLAN_CONTROL]);
    // A saved `fast` opens as the model's Fast tier, which the open patch says.
    expect(session.openOptionsPatch).toEqual({ service_tier: "priority" });
    expect(events.filter((event) => event.type === "options_changed")).toEqual([]);

    await session.startTurn("hello");
    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
      serviceTier: "priority",
      collaborationMode: expect.objectContaining({
        mode: "plan",
      }),
    });
  });

  test("a patch that sets another option keeps the running sandbox and an explicit speed", async () => {
    const { session, appServer } = await createConnectedSession({
      providerOptions: { sandbox_mode: "read-only", service_tier: "default" },
    });

    await session.applyOptions?.({ plan_mode: true });
    await session.startTurn("hello");

    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
      serviceTier: "default",
      sandboxPolicy: expect.objectContaining({ type: "readOnly" }),
    });
  });

  test("rejects a live change to the approval policy or sandbox, which the thread fixed when it started", async () => {
    const { session } = await createConnectedSession({
      providerOptions: { sandbox_mode: "workspace-write" },
    });

    await expect(session.applyOptions?.({ sandbox_mode: "read-only" })).rejects.toThrow(
      /sandbox_mode.*cannot change on a running session/,
    );
    // The same value is not a change.
    await expect(session.applyOptions?.({ sandbox_mode: "workspace-write" })).resolves.toEqual({});
  });

  test("startTurn includes serviceTier when fast mode is enabled", async () => {
    const { session, appServer } = await createConnectedSession();

    await session.applyOptions?.({ service_tier: "priority" });
    await session.startTurn("hello");

    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
      serviceTier: "priority",
    });
  });

  test("opening on a model without the saved tier runs Normal and the open patch says so", async () => {
    const models = [
      { id: "plain", isDefault: true, defaultReasoningEffort: "medium", serviceTiers: [] },
    ];
    const { session, appServer } = await createConnectedSession(
      { model: "plain", providerOptions: { service_tier: "priority" } },
      { models },
    );

    expect(session.openOptionsPatch).toEqual({ service_tier: "default" });

    await session.startTurn("hello");
    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({ serviceTier: "default" });
  });

  test("a saved service_tier: fast runs as the model's Fast tier and the open patch names that tier", async () => {
    const { session, appServer } = await createConnectedSession({
      providerOptions: { service_tier: "fast" },
    });

    expect(session.openOptionsPatch).toEqual({ service_tier: "priority" });

    await session.startTurn("hello");
    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({ serviceTier: "priority" });
  });

  test("a live service_tier: fast is returned as the model's Fast tier", async () => {
    const { session, appServer } = await createConnectedSession();

    await expect(session.applyOptions?.({ service_tier: "fast" })).resolves.toEqual({
      service_tier: "priority",
    });

    await session.startTurn("hello");
    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({ serviceTier: "priority" });
  });

  test("switching to a model without the speed tier says Normal and keeps it so on the way back", async () => {
    const models = [
      ...TEST_SPEED_MODELS,
      { id: "plain", isDefault: false, defaultReasoningEffort: "medium", serviceTiers: [] },
    ];
    const { session, appServer } = await createConnectedSession(
      { model: "gpt-5.4", providerOptions: { service_tier: "priority" } },
      { models },
    );
    const events: AgentStreamEvent[] = [];
    session.subscribe((event) => events.push(event));

    await session.setModel?.("plain");
    await session.setModel?.("gpt-5.4");

    expect(events.filter((event) => event.type === "options_changed")).toEqual([
      { type: "options_changed", provider: "codex", patch: { service_tier: "default" } },
    ]);
    await session.startTurn("hello");
    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({ serviceTier: "default" });
  });

  describe("legacy Fast (fast_mode) saved or requested before service_tier", () => {
    function createLegacyFastHarness(
      rawDefaults: Record<string, unknown> = {},
      providerId = CODEX_PROVIDER,
    ) {
      // The provider registry converts configured defaults before it merges them.
      const configDefaults = convertLegacyOptions({
        provider: CODEX_PROVIDER,
        options: rawDefaults,
      });
      const appServer = createFakeCodexAppServer({
        "collaborationMode/list": () => ({ data: TEST_COLLABORATION_MODES }),
        "model/list": () => ({ data: TEST_SPEED_MODELS }),
      });
      const logger = createTestLogger();
      const openSession = async (
        config: AgentSessionConfig,
        resumeSessionId: string | null,
      ): Promise<AgentSession> => {
        const session = new CodexAppServerAgentSession(
          // The provider registry hands sessions the `config.json` defaults merged into the agent's own options.
          {
            ...config,
            provider: CODEX_PROVIDER,
            providerOptions: { ...configDefaults, ...config.providerOptions },
          },
          resumeSessionId ? { sessionId: resumeSessionId } : null,
          logger,
          async () => appServer.child,
        );
        await session.connect();
        return session;
      };
      const client: AgentClient = {
        provider: providerId,
        capabilities: {
          supportsStreaming: true,
          supportsSessionPersistence: true,
          supportsDynamicModes: false,
          supportsMcpServers: false,
          supportsReasoningStream: false,
          supportsToolInvocations: false,
        },
        isAvailable: async () => true,
        fetchCatalog: async () => ({ models: [], modes: [] }),
        // Stands in for the `config.json` provider defaults the registry wrapper merges in.
        effectiveOptions: (own) => ({ ...configDefaults, ...own }),
        createSession: (config) => openSession(config, null),
        resumeSession: (handle, config) =>
          openSession(
            { ...config, provider: CODEX_PROVIDER } as AgentSessionConfig,
            handle.sessionId,
          ),
      };
      const workdir = mkdtempSync(join(tmpdir(), "codex-legacy-fast-"));
      const storage = new AgentStorage(join(workdir, "agents"), logger);
      const manager = new AgentManager({
        clients: { [providerId]: client },
        // A custom provider that extends Codex runs on the Codex adapter.
        providerDefinitions:
          providerId === CODEX_PROVIDER
            ? {}
            : { [providerId]: { enabled: true, derivedFromProviderId: CODEX_PROVIDER } },
        registry: storage,
        logger,
      });
      const turnStarts = () =>
        appServer
          .requests()
          .filter((message) => message.method === "turn/start")
          .map((message) => message.params);

      async function create(providerOptions?: Record<string, unknown>) {
        const agent = await manager.createAgent(
          {
            provider: providerId,
            cwd: workdir,
            model: "gpt-5.4",
            ...(providerOptions ? { providerOptions } : {}),
          },
          undefined,
          { workspaceId: undefined },
        );
        return agent.id;
      }
      async function resume(providerOptions: Record<string, unknown>) {
        const agent = await manager.resumeAgentFromPersistence({
          provider: providerId,
          sessionId: "thread-1",
          metadata: { cwd: workdir, model: "gpt-5.4", providerOptions },
        });
        return agent.id;
      }
      function shownSpeed(agentId: string) {
        const payload = toAgentPayload(manager.getAgent(agentId)!);
        const control = payload.controls?.find((candidate) => candidate.key === "service_tier");
        const choice =
          control?.type === "select"
            ? control.choices.find((candidate) => candidate.value === payload.options?.service_tier)
            : undefined;
        return {
          options: payload.options,
          own: manager.getAgent(agentId)?.config.providerOptions,
          // What a client reading `options` + `controls` selects, and what the legacy `features` show.
          selected:
            payload.options?.service_tier === undefined && control?.type === "select"
              ? control.defaultValue
              : choice?.value,
          feature: payload.features?.find((feature) => feature.id === "service_tier")?.value,
        };
      }
      async function runTurn(agentId: string, expectedTier: string) {
        const before = turnStarts().length;
        await manager.getAgent(agentId)!.session!.startTurn("hello");
        await vi.waitFor(() => expect(turnStarts()).toHaveLength(before + 1));
        const turn = turnStarts()[before]!;
        expect(turn).toMatchObject({ serviceTier: expectedTier });
        appServer.completeTurn({ threadId: String(turn.threadId) });
        await vi.waitFor(() => expect(manager.getAgent(agentId)?.lifecycle).toBe("idle"));
      }
      return { manager, create, resume, shownSpeed, runTurn };
    }

    const FAST = { selected: "priority", feature: "priority" };

    test("a saved fast_mode opens as the model's Fast tier and is stored as that tier", async () => {
      const { manager, create, shownSpeed, runTurn } = createLegacyFastHarness();
      const agentId = await create({ fast_mode: true });
      await manager.flush();

      expect(shownSpeed(agentId)).toMatchObject({
        options: { service_tier: "priority" },
        own: { service_tier: "priority" },
        ...FAST,
      });
      await runTurn(agentId, "priority");
    });

    test("is shown as Fast after a stored record is resumed", async () => {
      const { manager, resume, shownSpeed, runTurn } = createLegacyFastHarness();
      const agentId = await resume({ fast_mode: true });
      await manager.flush();

      expect(shownSpeed(agentId)).toMatchObject({ own: { service_tier: "priority" }, ...FAST });
      await runTurn(agentId, "priority");
    });

    test("from config.json defaults runs Fast and is shown as Fast", async () => {
      const { create, shownSpeed, runTurn } = createLegacyFastHarness({ fast_mode: true });
      const agentId = await create();

      expect(shownSpeed(agentId)).toMatchObject(FAST);
      await runTurn(agentId, "priority");
    });

    test("a saved fast_mode beats a configured service_tier default", async () => {
      const { manager, resume, shownSpeed, runTurn } = createLegacyFastHarness({
        service_tier: "default",
      });
      const agentId = await resume({ fast_mode: true });
      await manager.flush();

      expect(shownSpeed(agentId)).toMatchObject({ own: { service_tier: "priority" }, ...FAST });
      await runTurn(agentId, "priority");
    });

    test("a provider extending Codex opens a saved fast_mode as Fast", async () => {
      const { manager, resume, shownSpeed, runTurn } = createLegacyFastHarness({}, "my-codex");
      const agentId = await resume({ fast_mode: true });
      await manager.flush();

      expect(shownSpeed(agentId)).toMatchObject({ own: { service_tier: "priority" }, ...FAST });
      await runTurn(agentId, "priority");
    });

    test("a provider extending Codex creates with a requested fast_mode and applies a later one", async () => {
      const { manager, create, shownSpeed, runTurn } = createLegacyFastHarness({}, "my-codex");
      const agentId = await create({ fast_mode: false });
      expect(shownSpeed(agentId)).toMatchObject({ own: { service_tier: "default" } });

      await manager.applyAgentConfig(agentId, { options: { fast_mode: true } });

      expect(shownSpeed(agentId)).toMatchObject({ own: { service_tier: "priority" }, ...FAST });
      await runTurn(agentId, "priority");
    });

    test("an older client's fast_mode runs Fast at once, and a later service_tier replaces it", async () => {
      const { manager, create, shownSpeed, runTurn } = createLegacyFastHarness();
      const agentId = await create();
      expect(shownSpeed(agentId).selected).toBe("default");

      await manager.applyAgentConfig(agentId, { options: { fast_mode: true } });
      expect(shownSpeed(agentId)).toMatchObject({ own: { service_tier: "priority" }, ...FAST });
      await runTurn(agentId, "priority");

      await manager.applyAgentConfig(agentId, { options: { service_tier: "default" } });
      expect(shownSpeed(agentId)).toMatchObject({
        own: { service_tier: "default" },
        selected: "default",
        feature: "default",
      });
      await runTurn(agentId, "default");

      await manager.applyAgentConfig(agentId, { options: { service_tier: "priority" } });
      expect(shownSpeed(agentId)).toMatchObject({ selected: "priority" });
      await runTurn(agentId, "priority");
    });

    test("a request carrying both speed keys follows service_tier", async () => {
      const { manager, create, shownSpeed, runTurn } = createLegacyFastHarness();
      const agentId = await create({ service_tier: "priority" });

      await manager.applyAgentConfig(agentId, {
        options: { service_tier: "default", fast_mode: true },
      });

      expect(shownSpeed(agentId)).toMatchObject({ own: { service_tier: "default" } });
      await runTurn(agentId, "default");
    });

    test.each([
      [CODEX_PROVIDER, "a requested legacy fast_mode", {}, { fast_mode: true }],
      ["my-codex", "a requested legacy fast_mode", {}, { fast_mode: true }],
      [CODEX_PROVIDER, "a configured legacy fast_mode", { fast_mode: true }, undefined],
      [CODEX_PROVIDER, "a configured Fast alias", { service_tier: "fast" }, undefined],
    ])(
      "draft speed for %s with %s is the one the first turn runs with",
      async (providerId, _name, configured, requested) => {
        const drafting = createLegacyFastHarness(configured, providerId);

        const draft = await drafting.manager.listDraftControls({
          provider: providerId,
          cwd: tmpdir(),
          model: "gpt-5.4",
          ...(requested ? { providerOptions: requested } : {}),
        });
        const features = featuresFromControls({ controls: draft.controls, options: draft.options });

        expect(draft.options).toEqual({ service_tier: "priority" });
        expect(draft.controls).toContainEqual(expect.objectContaining({ key: "service_tier" }));
        expect(features).toContainEqual(
          expect.objectContaining({ id: "service_tier", value: "priority" }),
        );
        // A draft session ends with its app-server; creating runs on a fresh one.
        const creating = createLegacyFastHarness(configured, providerId);
        const agentId = await creating.create(requested);
        await creating.runTurn(agentId, "priority");
      },
    );

    test.each([
      ["a string", "false"],
      ["a number", 1],
    ])("a legacy fast_mode that is %s is rejected, not read as Fast", async (_name, value) => {
      const { manager, create } = createLegacyFastHarness();
      const agentId = await create({});

      await expect(
        manager.applyAgentConfig(agentId, { options: { fast_mode: value } }),
      ).rejects.toThrow(/fast_mode must be true, false or null/);
    });

    test("an older client turning fast_mode off selects Normal", async () => {
      const { manager, create, shownSpeed, runTurn } = createLegacyFastHarness();
      const agentId = await create({ service_tier: "priority" });

      await manager.applyAgentConfig(agentId, { options: { fast_mode: false } });

      expect(shownSpeed(agentId)).toMatchObject({ own: { service_tier: "default" } });
      await runTurn(agentId, "default");
    });

    test("removing the speed returns the agent to Normal", async () => {
      const { create, manager, shownSpeed } = createLegacyFastHarness();
      const agentId = await create({ service_tier: "priority" });
      expect(shownSpeed(agentId)).toMatchObject(FAST);

      await manager.applyAgentConfig(agentId, { options: { service_tier: null } });

      expect(shownSpeed(agentId)).toMatchObject({ own: undefined, selected: "default" });
    });
  });

  test("startTurn logs a sanitized turn/start summary for fast mode observability", async () => {
    const capture = createCapturedLogger();
    const prompt = "secret prompt text should not be logged";
    const { session } = await createConnectedSession(
      { providerOptions: { service_tier: "fast" } },
      { logger: capture.logger },
    );

    await session.startTurn(prompt);

    const entry = capture.entries.find(
      (candidate) => candidate.msg === "Starting Codex app-server turn",
    );
    expect(entry).toMatchObject({
      level: 30,
      msg: "Starting Codex app-server turn",
      model: "gpt-5.4",
      modeId: "auto",
      serviceTier: "priority",
      cwd: "/tmp/codex-fast-mode-test",
    });
    expect(JSON.stringify(entry)).not.toContain(prompt);
  });

  test("setModel clears fast mode when switching to an unsupported model", async () => {
    const { session, appServer } = await createConnectedSession();

    await session.applyOptions?.({ service_tier: "priority" });
    await session.setModel("gpt-3.5-turbo");

    expect(session.controls).toEqual([flexSpeedControl(), PLAN_CONTROL]);
    await session.startTurn("hello");

    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
      serviceTier: "default",
    });
  });

  test("startTurn switches collaboration mode when plan mode is enabled", async () => {
    const { session, appServer } = await createConnectedSession();

    await session.applyOptions?.({ plan_mode: true });
    await session.startTurn("hello");

    await expect(appServer.waitForTurnStart()).resolves.toMatchObject({
      collaborationMode: expect.objectContaining({
        mode: "plan",
      }),
    });
  });
});

const CONTEXT_MODELS = [
  {
    slug: "gpt-5.4",
    context_window: 500000,
    max_context_window: 872000,
    effective_context_window_percent: 95,
  },
];

function contextHarness(
  value = "default",
  options: {
    failResume?: boolean;
    failCompact?: boolean;
    terminals?: () => unknown;
    max?: number;
    goal?: { status: string };
  } = {},
) {
  const servers = Array.from({ length: 5 }, (_, index) =>
    createFakeCodexAppServer({
      "thread/resume": () =>
        index === 1 && options.failResume
          ? { __jsonRpcError: { code: -32000, message: "resume refused" } }
          : {},
      "thread/goal/get": () => ({ goal: options.goal ?? null }),
      "thread/backgroundTerminals/list": () =>
        options.terminals?.() ?? { data: [], nextCursor: null },
      "thread/compact/start": () =>
        options.failCompact ? { __jsonRpcError: { code: -32000, message: "compact refused" } } : {},
      "collaborationMode/list": () => ({ data: TEST_COLLABORATION_MODES }),
      "model/list": () => ({ data: TEST_SPEED_MODELS }),
    }),
  );
  let spawns = 0;
  const session = new CodexAppServerAgentSession(
    createConfig({ providerOptions: { context_window: value } }),
    null,
    createTestLogger(),
    async () => servers[spawns++]!.child,
    {
      loadContextModels: async () =>
        options.max ? [{ ...CONTEXT_MODELS[0]!, max_context_window: options.max }] : CONTEXT_MODELS,
    },
    false,
    Boolean(options.goal),
  );
  observeContextOptions(session, { context_window: value });
  return { session, servers, spawns: () => spawns };
}

// AgentSession now separates controls from accepted values. This test consumer follows
// the public applyOptions contract, then uses the official legacy projection unchanged.
// Native requests/status checks below independently verify what the provider actually ran.
const contextOptions = new WeakMap<AgentSession, Record<string, unknown>>();
function observeContextOptions(
  session: CodexAppServerAgentSession,
  initial: Record<string, unknown>,
) {
  contextOptions.set(session, initial);
  const apply = session.applyOptions.bind(session);
  session.applyOptions = async (patch) => {
    const ended = await apply(patch);
    contextOptions.set(
      session,
      applyProviderOptionsPatch({
        options: contextOptions.get(session),
        patch: { ...patch, ...ended },
      }),
    );
    return ended;
  };
}
function contextFeature(session: AgentSession) {
  const options = contextOptions.get(session);
  if (!options) throw new Error("Missing context test consumer");
  return featuresFromControls({ controls: session.controls, options }).find(
    (f) => f.id === "context_window",
  );
}

function countRequests(server: FakeCodexAppServer, method: string): number {
  return server.requests().filter((request) => request.method === method).length;
}

function hasRequest(server: FakeCodexAppServer, method: string): boolean {
  return server.requests().some((request) => request.method === method);
}

function requestConfig(server: FakeCodexAppServer, method: string) {
  const request = server.requests().find((r) => r.method === method);
  return (request?.params as Record<string, unknown> | undefined)?.config;
}

describe("Codex context window", () => {
  test("an unsupported saved preference falls back before writing a new thread", async () => {
    const { session, servers } = contextHarness("872000", { max: 500000 });
    try {
      await session.connect();
      expect(session.openOptionsPatch).toMatchObject({ context_window: "default" });
      await session.startTurn("hello");
      expect(hasRequest(servers[0]!, "thread/start")).toBe(true);
      expect(requestConfig(servers[0]!, "thread/start") ?? {}).not.toHaveProperty(
        "model_context_window",
      );
    } finally {
      await session.close();
    }
  });

  test("switching an idle agent to an uncatalogued smaller model uses Default", async () => {
    const { session, servers } = contextHarness("872000");
    try {
      await session.connect();
      await session.setModel("gpt-6-astra");
      expect(session.openOptionsPatch).toMatchObject({ context_window: "default" });
      expect(session.controls.some((control) => control.key === "context_window")).toBe(false);
      await session.startTurn("hello");
      expect(hasRequest(servers[0]!, "thread/start")).toBe(true);
      expect(requestConfig(servers[0]!, "thread/start") ?? {}).not.toHaveProperty(
        "model_context_window",
      );
    } finally {
      await session.close();
    }
  });

  test("a resumed nondefault window survives a transient catalog error and retries on selection", async () => {
    const server = createFakeCodexAppServer({
      "model/list": () => ({ data: TEST_SPEED_MODELS }),
    });
    const loadContextModels = vi
      .fn(async () => CONTEXT_MODELS)
      .mockRejectedValueOnce(new Error("catalog temporarily unavailable"));
    const session = new CodexAppServerAgentSession(
      createConfig({ providerOptions: { context_window: "500000" } }),
      {
        provider: "codex",
        sessionId: "thread-1",
        metadata: { contextWindow: { appliedValue: "500000" } },
      },
      createTestLogger(),
      async () => server.child,
      { loadContextModels },
    );
    try {
      await session.connect();
      expect(session.describePersistence()?.metadata?.contextWindow).toMatchObject({
        appliedValue: "500000",
      });
      expect(loadContextModels).toHaveBeenCalledTimes(1);
      await session.applyOptions({ context_window: "500000" });
      expect(loadContextModels).toHaveBeenCalledTimes(2);
      expect(requestConfig(server, "thread/resume")).toMatchObject({
        model_context_window: 500000,
      });
    } finally {
      await session.close();
    }
  });

  test("offers validated presets and injects window plus 90% threshold only into this thread", async () => {
    const { session, servers } = contextHarness("300000");
    try {
      await session.connect();
      expect(contextFeature(session)).toMatchObject({
        value: "300000",
        options: [{ id: "default" }, { id: "300000" }, { id: "500000" }, { id: "872000" }],
      });
      await session.startTurn("hello");
      expect(requestConfig(servers[0]!, "thread/start")).toMatchObject({
        model_context_window: 300000,
        model_auto_compact_token_limit: 270000,
      });
    } finally {
      await session.close();
    }
  });

  test("rejects unknown windows instead of accepting a silent native clamp", async () => {
    const { session } = contextHarness();
    try {
      await session.connect();
      await expect(session.applyOptions({ context_window: "999999" })).rejects.toThrow(/context/i);
      expect(contextFeature(session)).toMatchObject({ value: "default" });
    } finally {
      await session.close();
    }
  });

  test("defers until turn completion and resumes the same thread without another finish", async () => {
    const { session, servers, spawns } = contextHarness("300000");
    const events: string[] = [];
    const stop = session.subscribe((e) => events.push(e.type));
    try {
      await session.connect();
      await session.startTurn("hello");
      await session.applyOptions({ context_window: "500000" });
      expect(spawns()).toBe(1);
      expect(contextFeature(session)).toMatchObject({
        value: "500000",
        status: { phase: "pending", appliedValue: "300000" },
      });
      servers[0]!.completeTurn();
      await expect.poll(spawns).toBe(2);
      await expect
        .poll(() => requestConfig(servers[1]!, "thread/resume"))
        .toMatchObject({ model_context_window: 500000, model_auto_compact_token_limit: 450000 });
      expect(session.id).toBe("thread-1");
      expect(events.filter((e) => e === "turn_completed")).toHaveLength(1);
      expect(events).not.toContain("turn_failed");
    } finally {
      stop();
      await session.close();
    }
  });

  test("last choice wins and selecting applied cancels a pending switch", async () => {
    const { session, servers, spawns } = contextHarness("300000");
    try {
      await session.connect();
      await session.startTurn("hello");
      await session.applyOptions({ context_window: "872000" });
      await session.applyOptions({ context_window: "300000" });
      expect(contextFeature(session)).toMatchObject({
        value: "300000",
        status: { phase: "applied" },
      });
      servers[0]!.completeTurn();
      await new Promise((resolve) => setImmediate(resolve));
      expect(spawns()).toBe(1);
    } finally {
      await session.close();
    }
  });
});

function reportContextUsage(server: FakeCodexAppServer, used: number, window = 828400) {
  server.child.stdout.write(
    JSON.stringify({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        turnId: "native-turn",
        tokenUsage: {
          total: {
            totalTokens: used,
            inputTokens: used,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          last: {
            totalTokens: used,
            inputTokens: used,
            cachedInputTokens: 0,
            outputTokens: 0,
            reasoningOutputTokens: 0,
          },
          modelContextWindow: window,
        },
      },
    }) + "\n",
  );
}

describe("Codex context switching boundaries", () => {
  test("waits for a native background child after the foreground turn ends", async () => {
    const { session, servers, spawns } = contextHarness("300000");
    try {
      await session.connect();
      await session.startTurn("hello");
      servers[0]!.startsSubAgent({
        callId: "child-call",
        threadId: "child-thread",
        agentPath: "root/child",
      });
      await session.applyOptions({ context_window: "500000" });
      servers[0]!.completeTurn();
      await new Promise((resolve) => setImmediate(resolve));
      expect(spawns()).toBe(1);
      expect(contextFeature(session)).toMatchObject({ status: { phase: "pending" } });
      servers[0]!.completeTurn({ threadId: "child-thread" });
      await expect.poll(spawns).toBe(2);
    } finally {
      await session.close();
    }
  });

  test("serializes the next prompt behind a switch", async () => {
    const { session, servers } = contextHarness("300000");
    try {
      await session.connect();
      await session.startTurn("first");
      await session.applyOptions({ context_window: "500000" });
      const completed = new Promise<void>((resolve) => {
        const stop = session.subscribe((event) => {
          if (event.type === "turn_completed") {
            stop();
            resolve();
          }
        });
      });
      servers[0]!.completeTurn();
      await completed;
      await session.startTurn("second");
      expect(servers[0]!.requests().filter((r) => r.method === "turn/start")).toHaveLength(1);
      expect(servers[1]!.requests().filter((r) => r.method === "turn/start")).toHaveLength(1);
    } finally {
      await session.close();
    }
  });

  test("compacts under the old budget before shrinking and does not fabricate completion", async () => {
    const { session, servers, spawns } = contextHarness("872000");
    const events: string[] = [];
    const stop = session.subscribe((e) => events.push(e.type));
    try {
      await session.connect();
      await session.startTurn("hello");
      reportContextUsage(servers[0]!, 400000);
      servers[0]!.completeTurn();
      await session.applyOptions({ context_window: "300000" });
      await servers[0]!.waitForRequest("thread/compact/start");
      expect(spawns()).toBe(1);
      servers[0]!.startsTurn({ threadId: "thread-1", turnId: "compact-turn" });
      servers[0]!.startsCompaction({ threadId: "thread-1", itemId: "compact-item" });
      reportContextUsage(servers[0]!, 20000);
      servers[0]!.completesCompaction({ threadId: "thread-1", itemId: "compact-item" });
      servers[0]!.completeTurn();
      await expect.poll(spawns).toBe(2);
      expect(events.filter((e) => e === "turn_completed")).toHaveLength(1);
      expect(requestConfig(servers[1]!, "thread/resume")).toMatchObject({
        model_context_window: 300000,
      });
    } finally {
      stop();
      await session.close();
    }
  });

  test("a rejected context compaction allows the original budget to continue", async () => {
    const { session, servers, spawns } = contextHarness("872000", { failCompact: true });
    const events: string[] = [];
    const stop = session.subscribe((e) => events.push(e.type));
    try {
      await session.startTurn("hello");
      reportContextUsage(servers[0]!, 400000);
      servers[0]!.completeTurn();
      await session.applyOptions({ context_window: "300000" });
      await expect
        .poll(() => contextFeature(session))
        .toMatchObject({ status: { phase: "error", appliedValue: "872000" } });
      await session.applyOptions({ context_window: "872000" });
      const next = session.startTurn("continue after refused compaction");
      // Observe a failing test's eventual cleanup rejection too.
      void next.catch(() => {});
      await expect
        .poll(() => countRequests(servers[0]!, "turn/start"), {
          timeout: 1000,
        })
        .toBe(2);
      await next;
      expect(spawns()).toBe(1);
      expect(events.filter((e) => e === "turn_completed")).toHaveLength(1);
    } finally {
      stop();
      await session.close();
    }
  });

  test("a timed out accepted compaction replaces the old writer before continuing", async () => {
    const { session, servers, spawns } = contextHarness("872000");
    const events: string[] = [];
    const stop = session.subscribe((e) => events.push(e.type));
    try {
      await session.startTurn("hello");
      reportContextUsage(servers[0]!, 400000);
      servers[0]!.completeTurn();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      await session.applyOptions({ context_window: "300000" });
      await vi.advanceTimersByTimeAsync(120000);
      vi.useRealTimers();
      await expect
        .poll(() => contextFeature(session))
        .toMatchObject({ status: { phase: "error", appliedValue: "872000" } });
      expect(hasRequest(servers[0]!, "thread/compact/start")).toBe(true);
      await session.applyOptions({ context_window: "872000" });
      await session.startTurn("continue on the recovered thread");
      expect(countRequests(servers[0]!, "turn/start")).toBe(1);
      expect(countRequests(servers[1]!, "turn/start")).toBe(1);
      expect(requestConfig(servers[1]!, "thread/resume")).toMatchObject({
        model_context_window: 872000,
      });
      expect(spawns()).toBe(2);
      expect(events.filter((e) => e === "turn_completed")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      stop();
      await session.close();
    }
  });

  test("a compaction stream failure cannot reopen the thread while its writer still lives", async () => {
    const { session, servers, spawns } = contextHarness("872000");
    const first = servers[0]!;
    const kill = vi.fn(() => true);
    first.child.kill = kill;
    try {
      await session.startTurn("hello");
      reportContextUsage(first, 400000);
      first.completeTurn();
      await session.applyOptions({ context_window: "300000" });
      await first.waitForRequest("thread/compact/start");
      first.child.emit("error", new Error("stream failed before process exit"));
      const reconnect = session.connect();
      void reconnect.catch(() => {});
      await expect.poll(() => kill.mock.calls.length).toBeGreaterThan(0);
      expect(spawns()).toBe(1);
      first.child.emit("exit", null, "SIGTERM");
      await reconnect;
      expect(spawns()).toBe(2);
    } finally {
      first.child.emit("exit", null, "SIGTERM");
      await session.close();
    }
  });

  test("retains the old window when compaction remains too large", async () => {
    const { session, servers, spawns } = contextHarness("872000");
    try {
      await session.connect();
      await session.startTurn("hello");
      reportContextUsage(servers[0]!, 400000);
      servers[0]!.completeTurn();
      await session.applyOptions({ context_window: "300000" });
      await servers[0]!.waitForRequest("thread/compact/start");
      servers[0]!.startsTurn({ threadId: "thread-1", turnId: "compact-turn" });
      reportContextUsage(servers[0]!, 350000);
      servers[0]!.completeTurn();
      await expect
        .poll(() => contextFeature(session))
        .toMatchObject({ status: { phase: "error", appliedValue: "872000" } });
      expect(spawns()).toBe(1);
      await session.applyOptions({ context_window: "872000" });
      await session.startTurn("continue with original budget");
    } finally {
      await session.close();
    }
  });

  test("removes explicit overrides when returning to Default", async () => {
    const { session, servers } = contextHarness("300000");
    try {
      await session.connect();
      await session.startTurn("hello");
      servers[0]!.completeTurn();
      await session.applyOptions({ context_window: "default" });
      await expect.poll(() => hasRequest(servers[1]!, "thread/resume")).toBe(true);
      expect(requestConfig(servers[1]!, "thread/resume") ?? {}).not.toHaveProperty(
        "model_context_window",
      );
      expect(requestConfig(servers[1]!, "thread/resume") ?? {}).not.toHaveProperty(
        "model_auto_compact_token_limit",
      );
    } finally {
      await session.close();
    }
  });

  test("recovers a persisted pending change without applying it before old-budget resume", async () => {
    const first = contextHarness("300000");
    await first.session.connect();
    await first.session.startTurn("hello");
    first.servers[0]!.startsTurn({ threadId: "thread-1", turnId: "native-turn" });
    await expect.poll(() => first.session.describePersistence()?.sessionId).toBe("thread-1");
    await first.session.applyOptions({ context_window: "500000" });
    const persistence = first.session.describePersistence()!;
    expect(persistence).toMatchObject({
      sessionId: "thread-1",
      metadata: { contextWindow: { appliedValue: "300000" } },
    });
    await first.session.close();
    const servers = [createFakeCodexAppServer(), createFakeCodexAppServer()];
    let spawns = 0;
    const session = new CodexAppServerAgentSession(
      createConfig({ providerOptions: { context_window: "500000" } }),
      persistence,
      createTestLogger(),
      async () => servers[spawns++]!.child,
      { loadContextModels: async () => CONTEXT_MODELS },
    );
    observeContextOptions(session, { context_window: "500000" });
    try {
      await session.connect();
      try {
        await expect.poll(() => spawns).toBe(2);
      } catch (error) {
        throw new Error(
          JSON.stringify({
            context: contextFeature(session),
            persistence,
            requests: servers.map((server) => server.requests()),
          }),
          { cause: error },
        );
      }
      expect(requestConfig(servers[0]!, "thread/resume")).toMatchObject({
        model_context_window: 300000,
      });
      await expect
        .poll(() => requestConfig(servers[1]!, "thread/resume"))
        .toMatchObject({ model_context_window: 500000 });
      expect(
        servers
          .flatMap((server) => server.requests())
          .filter((r) => r.method === "thread/goal/set"),
      ).toHaveLength(0);
    } finally {
      await session.close();
    }
  });
});

test("canceling a prompt queued behind a context switch never dispatches it later", async () => {
  let terminalActive = true;
  const { session, servers, spawns } = contextHarness("300000", {
    terminals: () => ({
      data: terminalActive ? [{ processId: "owned-shell" }] : [],
      nextCursor: null,
    }),
  });
  try {
    await session.connect();
    await session.startTurn("first");
    servers[0]!.completeTurn();
    await session.applyOptions({ context_window: "500000" });
    const next = session.startTurn("must not run");
    const rejected = expect(next).rejects.toThrow("Turn was canceled before starting");
    await session.interrupt();
    await rejected;
    terminalActive = false;
    await expect.poll(spawns, { timeout: 7000 }).toBe(2);
    expect(servers[1]!.requests().filter((r) => r.method === "turn/start")).toHaveLength(0);
  } finally {
    await session.close();
  }
}, 12_000);

test("failed context resume restores the same thread with its previous configuration", async () => {
  const { session, servers, spawns } = contextHarness("300000", { failResume: true });
  try {
    await session.connect();
    await session.startTurn("hello");
    servers[0]!.completeTurn();
    await session.applyOptions({ context_window: "500000" });
    await expect
      .poll(() => contextFeature(session))
      .toMatchObject({ value: "500000", status: { phase: "error", appliedValue: "300000" } });
    expect(spawns()).toBe(3);
    expect(requestConfig(servers[2]!, "thread/resume")).toMatchObject({
      model_context_window: 300000,
    });
    expect(session.id).toBe("thread-1");
    await session.applyOptions({ context_window: "300000" });
    await session.startTurn("continue");
  } finally {
    await session.close();
  }
});

test("a raised catalog maximum preserves a previously stored concrete window", async () => {
  const { session } = contextHarness("872000", { max: 1000000 });
  try {
    await session.connect();
    expect(contextFeature(session)).toMatchObject({
      value: "872000",
      options: [
        { id: "default" },
        { id: "300000" },
        { id: "500000" },
        { id: "872000" },
        { id: "1000000" },
      ],
    });
  } finally {
    await session.close();
  }
});

test("a reported native clamp becomes visible instead of claiming the preset succeeded", async () => {
  const { session, servers } = contextHarness("500000");
  try {
    await session.connect();
    await session.startTurn("hello");
    servers[0]!.startsTurn({ threadId: "thread-1", turnId: "native-turn" });
    reportContextUsage(servers[0]!, 1000, 258400);
    await expect
      .poll(() => contextFeature(session))
      .toMatchObject({
        value: "500000",
        status: { phase: "error", observedWindow: 258400 },
      });
    servers[0]!.completeTurn();
  } finally {
    await session.close();
  }
});

test("an active native goal defers the switch until a pause notification", async () => {
  const goal = { status: "active" };
  const { session, servers, spawns } = contextHarness("300000", { goal });
  try {
    await session.connect();
    await session.startTurn("goal work");
    await session.applyOptions({ context_window: "500000" });
    servers[0]!.completeTurn();
    await expect
      .poll(() => contextFeature(session))
      .toMatchObject({
        status: {
          phase: "pending",
          message: "Waiting for an active Codex goal to pause or finish",
        },
      });
    expect(spawns()).toBe(1);
    expect(hasRequest(servers[0]!, "thread/goal/set")).toBe(false);
    goal.status = "paused";
    servers[0]!.child.stdout.write(
      JSON.stringify({ method: "thread/goal/updated", params: { threadId: "thread-1", goal } }) +
        "\n",
    );
    await expect.poll(spawns).toBe(2);
    expect(hasRequest(servers[1]!, "thread/goal/set")).toBe(false);
  } finally {
    await session.close();
  }
});

test("context switch retains native background terminals until their own completion", async () => {
  let live = true;
  const { session, servers, spawns } = contextHarness("300000", {
    terminals: () => ({
      data: live ? [{ processId: "owned-shell", command: "fixture background work" }] : [],
      nextCursor: null,
    }),
  });
  try {
    await session.startTurn("start background work");
    servers[0]!.completeTurn();
    await session.applyOptions({ context_window: "500000" });
    await expect
      .poll(() => contextFeature(session))
      .toMatchObject({
        status: {
          phase: "pending",
          message: "Waiting for Codex background terminals to finish",
          appliedValue: "300000",
        },
      });
    expect(spawns()).toBe(1);
    expect(hasRequest(servers[0]!, "thread/backgroundTerminals/terminate")).toBe(false);
    live = false;
    await expect.poll(spawns, { timeout: 7000 }).toBe(2);
    expect(requestConfig(servers[1]!, "thread/resume")).toMatchObject({
      model_context_window: 500000,
    });
  } finally {
    await session.close();
  }
});

test("a queued prompt waits for a background terminal and starts on the new context", async () => {
  let live = true;
  const { session, servers, spawns } = contextHarness("300000", {
    terminals: () => ({
      data: live ? [{ processId: "owned-shell", command: "background fixture" }] : [],
      nextCursor: null,
    }),
  });
  try {
    await session.startTurn("start a terminal");
    servers[0]!.completeTurn();
    await session.applyOptions({ context_window: "500000" });
    await expect
      .poll(() => contextFeature(session))
      .toMatchObject({
        status: { message: "Waiting for Codex background terminals to finish" },
      });
    const prompt = session.startTurn("second prompt");
    void prompt.catch(() => undefined);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(spawns()).toBe(1);
    live = false;
    await prompt;
    servers[1]!.completeTurn();
    expect(spawns()).toBe(2);
  } finally {
    await session.close();
  }
}, 12_000);

test("context switch retains the process when the native terminal probe is unsupported", async () => {
  const { session, servers, spawns } = contextHarness("300000", {
    terminals: () => ({ __jsonRpcError: { code: -32601, message: "unsupported terminal query" } }),
  });
  try {
    await session.startTurn("keep this runtime");
    servers[0]!.completeTurn();
    await session.applyOptions({ context_window: "500000" });
    await expect
      .poll(() => contextFeature(session))
      .toMatchObject({ status: { phase: "error", appliedValue: "300000" } });
    expect(spawns()).toBe(1);
    await session.applyOptions({ context_window: "300000" });
    await session.startTurn("continue at the old window");
    expect(countRequests(servers[0]!, "turn/start")).toBe(2);
  } finally {
    await session.close();
  }
});
