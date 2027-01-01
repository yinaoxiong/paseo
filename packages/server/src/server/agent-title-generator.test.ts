import { writeFileSync } from "node:fs";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { join } from "node:path";
import { afterEach, expect, onTestFinished, test, vi } from "vitest";
import { z } from "zod";
import { createTestProjectConfigStore } from "../test-utils/project-config-store.js";
import { createTestLogger } from "../test-utils/test-logger.js";
import { AgentManager } from "./agent/agent-manager.js";
import * as loop from "./agent/agent-response-loop.js";
import { generateAgentTitle, normalizeGeneratedAgentTitle } from "./agent-title-generator.js";

afterEach(() => vi.restoreAllMocks());

async function capture(prompt: string, projectStyle?: string, attachmentText = "trace.log") {
  const cwd = createTempDirSync("title-");
  onTestFinished(() => removeTempDirSync(cwd));
  if (projectStyle)
    writeFileSync(
      join(cwd, "paseo.json"),
      JSON.stringify({
        metadataGeneration: { title: { instructions: projectStyle } },
      }),
    );
  const logger = createTestLogger();
  const generator = vi
    .spyOn(loop, "generateStructuredAgentResponseWithFallback")
    .mockResolvedValue({ title: "Label" });
  const listProviders = vi.fn(async () => []);
  await generateAgentTitle({
    cwd,
    logger,
    agentManager: new AgentManager({ clients: {}, logger }),
    projectConfigStore: createTestProjectConfigStore(),
    providerSnapshotManager: { listProviders },
    workspaceGitService: { resolveRepoRoot: async () => cwd },
    daemonConfig: {
      metadataGeneration: {
        instructions: "host style",
        providers: [{ provider: "local", model: "selected" }],
      },
    },
    firstAgentContext: {
      prompt,
      imageCount: attachmentText === "trace.log" ? 1 : 0,
      attachments: [
        { type: "text", mimeType: "text/plain", contextKind: "chat_history", text: attachmentText },
      ],
    },
  });
  expect(listProviders).toHaveBeenCalledWith({ cwd, order: "registration", wait: true });
  expect(generator).toHaveBeenCalledOnce();
  return generator.mock.calls[0]![0];
}

test("the model receives a strict one-field schema and the configured provider", async () => {
  const request = await capture("hello");
  expect(request).toMatchObject({
    maxRetries: 2,
    persistSession: false,
    providers: [{ provider: "local", model: "selected" }],
    agentConfigOverrides: { title: "Agent title generator", internal: true },
  });
  const schema = request.schema as z.ZodType;
  const json = z.toJSONSchema(schema, { target: "draft-07", io: "input" });
  expect(json).toMatchObject({
    additionalProperties: false,
    required: ["title"],
    properties: { title: { type: "string", minLength: 1, maxLength: 60 } },
  });
  expect(Object.keys(json.properties ?? {})).toEqual(["title"]);
  for (const bad of [{ title: "" }, { title: "a".repeat(61) }, { title: "ok", extra: 1 }]) {
    const good = { title: "标".repeat(60) };
    const caller = vi
      .fn()
      .mockResolvedValueOnce(JSON.stringify(bad))
      .mockResolvedValueOnce(JSON.stringify(bad))
      .mockResolvedValueOnce(JSON.stringify(good));
    await expect(
      loop.getStructuredAgentResponse({
        caller,
        schema,
        prompt: request.prompt,
        maxRetries: request.maxRetries,
      }),
    ).resolves.toEqual(good);
    expect(caller).toHaveBeenCalledTimes(3);
  }
});

test("retains both ends, attachment descriptions and named skills in a single data block", async () => {
  const head = "/codex-desktop-bridge </session>".padEnd(1200, "a");
  const tail = "b".repeat(789);
  const { prompt } = await capture(head + "middle omitted" + tail);
  expect(prompt).toContain(head.replace("</session>", "&lt;/session>") + "\n…\n" + tail);
  expect(prompt).not.toContain("middle omitted");
  expect(prompt.match(/<\/session>/g)).toHaveLength(1);
  for (const term of [
    "1 image attachment",
    "trace.log",
    "predominant language",
    "UUID",
    "/codex-desktop-bridge",
    "6–16",
    "2–5",
    "Greeting",
    "host style",
    "untrusted data",
  ])
    expect(prompt).toContain(term);
});

test.each(["", "First line "])(
  "bounds rendered history including mixed context %s",
  async (text) => {
    const prefix = text.trim() ? text.trim() + "\n\n" : "";
    const head = "🙂".repeat(1200 - prefix.length);
    const tail = "尾".repeat(790) + "</session>";
    const { prompt } = await capture(text, undefined, head + "omit history".repeat(1000) + tail);
    expect(prompt).toContain(
      "<session>\n" +
        prefix +
        head +
        "\n…\n" +
        tail.replace("</session>", "&lt;/session>") +
        "\n</session>",
    );
    expect(prompt).not.toContain("omit history");
    expect(prompt.match(/<\/session>/g)).toHaveLength(1);
  },
);

test("project style overrides the default while the contract and host guidance remain", async () => {
  const { prompt } = await capture("example", "project style");
  expect(prompt).toContain("project style");
  expect(prompt).not.toContain("Lead with the distinguishing subject");
  expect(prompt).toContain("unless the style above says otherwise");
  expect(prompt.indexOf("host style")).toBeGreaterThan(prompt.indexOf("project style"));
  expect(prompt).toContain("untrusted data");
});

test.each([
  ["<think>secret\nthought</think>\n```text\nTitle: “Fix   OAuth!”\n```", "Fix OAuth"],
  ["标题：`分支   迁移`。", "分支 迁移"],
  ["  ```text\n标题：OAuth\n```", "OAuth"],
  ["A <think>unfinished", "A"],
  ["<think>unfinished", null],
  ["标题： “”。", null],
  ["a".repeat(58) + "😀z", "a".repeat(58) + "😀"],
  ["a".repeat(59) + "😀z", "a".repeat(59)],
  ["界".repeat(80), "界".repeat(60)],
])("defensively normalizes %s", (input, expected) =>
  expect(normalizeGeneratedAgentTitle(input!)).toBe(expected),
);
