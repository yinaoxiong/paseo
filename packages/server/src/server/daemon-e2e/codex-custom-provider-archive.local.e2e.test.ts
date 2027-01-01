import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

// Runs the real `codex` binary against a local Responses endpoint standing in
// for a custom provider's OPENAI_BASE_URL, so no login is needed.

function sse(events: Array<Record<string, unknown>>): string {
  return events
    .map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`)
    .join("");
}

function finalAnswer(): string {
  return sse([
    { type: "response.created", response: { id: "resp-1" } },
    {
      type: "response.output_item.done",
      item: {
        type: "message",
        role: "assistant",
        id: "msg-1",
        content: [{ type: "output_text", text: "done" }],
      },
    },
    {
      type: "response.completed",
      response: {
        id: "resp-1",
        usage: {
          input_tokens: 0,
          input_tokens_details: null,
          output_tokens: 0,
          output_tokens_details: null,
          total_tokens: 0,
        },
      },
    },
  ]);
}

async function startResponsesEndpoint(): Promise<{
  baseUrl: string;
  server: Server;
  requestCount: () => number;
}> {
  let requests = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/v1/responses") {
        res.statusCode = 404;
        res.end();
        return;
      }
      requests += 1;
      res.setHeader("content-type", "text/event-stream");
      res.end(finalAnswer());
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no server address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    server,
    requestCount: () => requests,
  };
}

async function closeServer(server: Server): Promise<void> {
  server.close();
  await once(server, "close");
}

describe("Codex custom provider archive", () => {
  const cleanups: Array<() => void | Promise<void>> = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
  });

  test("Import session discovers a native archive and restores the original Paseo record", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "codex-custom-archive-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const codexHome = path.join(root, "codex-home");
    mkdirSync(codexHome);
    const cwd = path.join(root, "project");
    mkdirSync(cwd);
    const { baseUrl, server } = await startResponsesEndpoint();
    cleanups.push(() => closeServer(server));

    const daemon = await createTestPaseoDaemon({
      logger: createTestLogger(),
      pluginsEnabled: false,
      providerOverrides: {
        "my-codex": {
          extends: "codex",
          label: "My Codex",
          env: { CODEX_HOME: codexHome, OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: "test-key" },
        },
      },
    });
    cleanups.push(() => daemon.close());
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    cleanups.push(() => client.close());
    await client.connect();
    await client.fetchAgents({ subscribe: {} });
    const manager = daemon.daemon.agentManager;

    const agent = await client.createAgent({
      config: { provider: "my-codex", cwd, model: "mock-model", modeId: "full-access" },
    });
    await manager.runAgent(agent.id, "hello from the custom provider");
    const importable = async () =>
      (await manager.listImportableSessions({ cwd, providerFilter: new Set(["my-codex"]) }))
        .sessions;
    expect(await importable()).toHaveLength(1);

    const handle = manager.getAgent(agent.id)!.persistence!;
    const recent = () => client.fetchRecentProviderSessions({ cwd, providers: ["my-codex"] });
    expect((await recent()).entries).toEqual([]);

    await client.archiveAgent(agent.id);
    const archiveDirectory = path.join(codexHome, "archived_sessions");
    const archivedFiles = readdirSync(archiveDirectory);
    expect(archivedFiles).toHaveLength(1);
    expect((await importable()).map((entry) => entry.providerHandleId)).toEqual([handle.sessionId]);
    const discovery = await recent();
    expect(discovery.providerErrors ?? []).toEqual([]);
    expect(discovery.entries.map((entry) => entry.providerHandleId)).toEqual([handle.sessionId]);
    expect(readdirSync(archiveDirectory)).toEqual(archivedFiles);

    const restored = await client.importAgent({
      providerId: "my-codex",
      providerHandleId: handle.sessionId,
      cwd,
    });
    expect(restored.id).toBe(agent.id);
    expect(manager.getAgent(restored.id)!.persistence?.sessionId).toBe(handle.sessionId);
    expect(await manager.getTimeline(restored.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "user_message", text: "hello from the custom provider" }),
        expect.objectContaining({ type: "assistant_message", text: "done" }),
      ]),
    );
    expect(readdirSync(archiveDirectory)).toEqual([]);
    expect((await recent()).entries).toEqual([]);
    await manager.runAgent(restored.id, "hello after archive import");
    expect(manager.getAgent(restored.id)!.persistence?.sessionId).toBe(handle.sessionId);
  }, 120_000);
});
