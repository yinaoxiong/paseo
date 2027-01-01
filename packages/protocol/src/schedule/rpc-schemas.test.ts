import { describe, expect, it } from "vitest";
import { ScheduleCreateRequestSchema, ScheduleUpdateRequestSchema } from "./rpc-schemas.js";
import { normalizeScheduleTarget, normalizeScheduleUpdateConfig } from "./types.js";

describe("schedule RPC schemas", () => {
  it.each([null, {}, { fast: false, count: 0 }])(
    "preserves schedule provider options patch %j",
    (providerOptions) => {
      const request = {
        type: "schedule/update",
        requestId: "settings",
        scheduleId: "schedule",
        newAgentConfig: { providerOptions },
      };
      expect(ScheduleUpdateRequestSchema.parse(request)).toEqual(request);
    },
  );
  it.each([
    [{}, {}],
    [{ featureValues: { fast: false } }, { providerOptions: { fast: false } }],
    [{ featureValues: { fast: true }, providerOptions: null }, { providerOptions: null }],
    [{ featureValues: { fast: true }, providerOptions: {} }, { providerOptions: {} }],
    [
      { featureValues: { fast: true, count: 0 }, providerOptions: { fast: false } },
      { providerOptions: { fast: false, count: 0 } },
    ],
  ] as const)("normalizes schedule update settings %j", (settings, expected) => {
    const incoming = ScheduleUpdateRequestSchema.parse({
      type: "schedule/update",
      requestId: "r",
      scheduleId: "s",
      newAgentConfig: settings,
    });
    expect(normalizeScheduleUpdateConfig(incoming.newAgentConfig!)).toEqual(expected);
  });

  it("merges both create option maps with canonical keys winning", () => {
    const { target } = ScheduleCreateRequestSchema.parse({
      type: "schedule/create",
      requestId: "r",
      prompt: "review",
      cadence: { type: "every", everyMs: 60_000 },
      target: {
        type: "new-agent",
        config: {
          provider: "codex",
          cwd: "/tmp/project",
          featureValues: { budget: 0, fast: true },
          providerOptions: { fast: false },
        },
      },
    });
    if (target.type !== "new-agent") throw new Error("wrong target");
    expect(normalizeScheduleTarget(target)).toEqual({
      type: "new-agent",
      config: {
        provider: "codex",
        cwd: "/tmp/project",
        providerOptions: { fast: false, budget: 0 },
      },
    });
  });

  it("round-trips new-agent run options on create requests", () => {
    expect(
      ScheduleCreateRequestSchema.parse({
        type: "schedule/create",
        requestId: "request-1",
        prompt: "Run the task",
        cadence: { type: "every", everyMs: 60_000 },
        target: {
          type: "new-agent",
          config: {
            provider: "claude",
            cwd: "/tmp/project",
            thinkingOptionId: "think-hard",
            archiveOnFinish: false,
            isolation: "worktree",
          },
        },
      }),
    ).toEqual({
      type: "schedule/create",
      requestId: "request-1",
      prompt: "Run the task",
      cadence: { type: "every", everyMs: 60_000 },
      target: {
        type: "new-agent",
        config: {
          provider: "claude",
          cwd: "/tmp/project",
          thinkingOptionId: "think-hard",
          archiveOnFinish: false,
          isolation: "worktree",
        },
      },
    });
  });

  it("round-trips new-agent run options on update requests", () => {
    expect(
      ScheduleUpdateRequestSchema.parse({
        type: "schedule/update",
        requestId: "request-1",
        scheduleId: "schedule-1",
        newAgentConfig: {
          thinkingOptionId: "think-hard",
          archiveOnFinish: false,
          isolation: "worktree",
        },
      }),
    ).toEqual({
      type: "schedule/update",
      requestId: "request-1",
      scheduleId: "schedule-1",
      newAgentConfig: {
        thinkingOptionId: "think-hard",
        archiveOnFinish: false,
        isolation: "worktree",
      },
    });
  });
});
