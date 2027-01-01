import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync } from "fs";
import { once } from "node:events";
import { get, type IncomingMessage } from "node:http";
import path from "path";
import { open, stat, truncate } from "node:fs/promises";
import { createTempDirSync } from "../../test-utils/temp-dir.js";
import {
  DiskDownloadDestination,
  fileSha256,
  recordDownloadProof,
} from "../test-utils/file-download.js";
import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

async function requestHttpDownload(ctx: DaemonTestContext, cwd: string, name: string) {
  const ticket = await ctx.client.requestDownloadToken(cwd, name);
  expect(ticket.error).toBeNull();
  expect(ticket.revision).toBeTruthy();
  if (!ticket.token) throw new Error("No download token");
  const url = new URL("/api/files/download", "http://127.0.0.1:" + ctx.daemon.port);
  url.searchParams.set("token", ticket.token);
  if (typeof ticket.size !== "number") throw new Error("No download size");
  return {
    url,
    revision: ticket.revision,
    metadata: {
      fileName: ticket.fileName ?? name,
      size: ticket.size,
      mime: ticket.mimeType ?? "application/octet-stream",
      encoding: "binary" as const,
      modifiedAt: "",
      revision: ticket.revision,
    },
  };
}

async function writeHttpBody(
  response: Response,
  sink: { write(chunk: Uint8Array): Promise<unknown> },
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing HTTP download body");
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      await sink.write(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function tmpCwd(): string {
  return createTempDirSync("daemon-e2e-");
}

// Linux exposes the real open descriptors without replacing file or HTTP methods.
function openDownloadDescriptors(filePath: string): string[] {
  const realFilePath = realpathSync(filePath);
  return readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`) === realFilePath;
    } catch (error) {
      // A descriptor can close between listing it and reading its link.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  });
}

async function expectDownloadClosed(filePath: string): Promise<void> {
  await expect.poll(() => openDownloadDescriptors(filePath)).toEqual([]);
}

async function cancelDownloadAfterFirstChunk(url: string): Promise<void> {
  const request = get(url);
  try {
    const [response] = await once(request, "response");
    expect(response.statusCode).toBe(200);
    const [chunk] = await once(response, "data");
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.length).toBeLessThan(64 * 1024 * 1024);
    const closed = once(response, "close");
    response.destroy();
    request.destroy();
    await closed;
  } finally {
    request.destroy();
  }
}

// Use gpt-5.4-mini with low thinking preset for faster test execution
const CODEX_TEST_MODEL = "gpt-5.4-mini";
const CODEX_TEST_THINKING_OPTION_ID = "low";

describe("daemon E2E", () => {
  let ctx: DaemonTestContext;

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
  });

  afterEach(async () => {
    await ctx.cleanup();
  }, 60000);

  describe("daemon state", () => {
    test("blanket-bans daemon secrets for owners while keeping settings, logs, and worktrees readable", async () => {
      const home = ctx.daemon.paseoHome;
      writeFileSync(path.join(home, "hosts.json"), '{"hosts":[]}');
      writeFileSync(path.join(home, "config.json"), '{"daemon":{}}');
      writeFileSync(path.join(home, "daemon.log"), "daemon started\n");
      const worktree = path.join(home, "worktrees", "proj", "feature");
      mkdirSync(worktree, { recursive: true });
      writeFileSync(path.join(worktree, "README.md"), "worktree file");
      const denied = "Access to Paseo daemon state is not allowed";

      // Blanket-banned secrets are refused even for an owner client
      await expect(ctx.client.readFile(home, "local-credential")).rejects.toThrow(denied);
      await expect(
        ctx.client.readFile(path.dirname(home), `${path.basename(home)}/hosts.json`),
      ).rejects.toThrow(denied);
      const deniedToken = await ctx.client.requestDownloadToken(home, "local-credential");
      expect(deniedToken).toMatchObject({ token: null, error: denied });
      await expect(
        ctx.client.downloadFile({
          cwd: home,
          path: "hosts.json",
          sink: new DiskDownloadDestination(path.join(worktree, "denied-download")),
        }),
      ).rejects.toThrow(denied);
      const suggestions = await ctx.client.getDirectorySuggestions({
        query: "",
        cwd: home,
        includeFiles: true,
      });
      expect(suggestions.entries).not.toContainEqual(
        expect.objectContaining({ path: "local-credential" }),
      );
      expect(suggestions.entries).not.toContainEqual(
        expect.objectContaining({ path: "hosts.json" }),
      );

      // Owner can read settings/logs and list $PASEO_HOME with secrets hidden
      const configFile = await ctx.client.readFile(home, "config.json");
      expect(new TextDecoder().decode(configFile.bytes)).toBe('{"daemon":{}}');
      const logFile = await ctx.client.readFile(home, "daemon.log");
      expect(new TextDecoder().decode(logFile.bytes)).toBe("daemon started\n");
      const listing = await ctx.client.listDirectory(home, ".");
      const listedNames: string[] = [];
      for (const entry of listing.entries) listedNames.push(entry.name);
      expect(listedNames).toContain("config.json");
      expect(listedNames).toContain("daemon.log");
      expect(listedNames).not.toContain("local-credential");
      expect(listedNames).not.toContain("hosts.json");

      const worktreeFile = await ctx.client.readFile(worktree, "README.md");
      expect(new TextDecoder().decode(worktreeFile.bytes)).toBe("worktree file");
      const token = await ctx.client.requestDownloadToken(worktree, "README.md");
      expect(token.error).toBeNull();
      const download = await fetch(
        `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${token.token}`,
      );
      expect(download.status).toBe(200);
      expect(await download.text()).toBe("worktree file");
    });
  });

  describe("streaming file download", () => {
    test.each([
      { name: "empty.txt", bytes: new Uint8Array() },
      { name: "中文 报告.txt", bytes: new TextEncoder().encode("真实文件内容\n") },
      { name: "bytes.bin", bytes: new Uint8Array([0, 255, 13, 10, 128]) },
    ])("writes $name through the real socket to disk", async ({ name, bytes }) => {
      const cwd = tmpCwd();
      const source = path.join(cwd, name);
      const target = path.join(cwd, "received");
      writeFileSync(source, bytes);
      const sink = new DiskDownloadDestination(target);
      const metadata = await ctx.client.downloadFile({ cwd, path: name, sink });
      expect(metadata.fileName).toBe(name);
      expect(metadata.size).toBe(bytes.byteLength);
      await sink.commit();
      expect(await fileSha256(target)).toBe(await fileSha256(source));
      expect(sink.peakPendingBytes).toBeLessThanOrEqual(256 * 1024);
      await recordDownloadProof({
        label: `direct-${bytes.byteLength}`,
        sourcePath: source,
        destination: sink,
        transport: "direct-stream",
      });
    });

    test.each(["before-http", "after-http", "during-http"])(
      "HTTP tickets expose a same-size source rewrite at %s",
      async (phase) => {
        const cwd = tmpCwd();
        const name = "revision.bin";
        const source = path.join(cwd, name);
        writeFileSync(source, Buffer.alloc(16 * 1024 * 1024, 65));
        let modified = false;
        const mutate = async () => {
          if (modified) return;
          const file = await open(source, "r+");
          try {
            await file.write(Buffer.from([66]), 0, 1, 0);
            modified = true;
          } finally {
            await file.close();
          }
        };
        const sink = new DiskDownloadDestination(path.join(cwd, "received"), async () => {
          if (phase === "during-http") await mutate();
        });
        try {
          const ticket = await requestHttpDownload(ctx, cwd, name);
          if (phase === "before-http") await mutate();
          const response = await fetch(ticket.url, { redirect: "error" });
          if (phase === "before-http") {
            expect(response.status).toBe(409);
            await response.text();
          } else {
            expect(response.status).toBe(200);
            await sink.begin(ticket.metadata);
            try {
              await writeHttpBody(response, sink);
            } catch (error) {
              if (phase !== "during-http" || !modified) throw error;
            }
            if (phase === "after-http") await mutate();
          }
          expect(modified).toBe(true);
          const current = await requestHttpDownload(ctx, cwd, name);
          expect(current.revision).not.toBe(ticket.revision);
          await sink.abort();
          await expect(stat(sink.partialPath)).rejects.toMatchObject({ code: "ENOENT" });
          await expect(stat(sink.path)).rejects.toMatchObject({ code: "ENOENT" });
          await expectDownloadClosed(source);
        } finally {
          await sink.abort();
        }
      },
      60_000,
    );

    test("HTTP download token streams real endpoint bytes", async () => {
      const cwd = tmpCwd();
      const name = "http.txt";
      const text = "HTTP bytes on disk";
      writeFileSync(path.join(cwd, name), text);
      const { url } = await requestHttpDownload(ctx, cwd, name);
      const response = await fetch(url, { redirect: "error" });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(text);
    });

    test("streams a 128 MiB file while an independent RPC completes during a slow write", async () => {
      const cwd = tmpCwd();
      const source = path.join(cwd, "large.bin");
      const file = await open(source, "wx");
      const block = Buffer.alloc(256 * 1024);
      for (let index = 0; index < block.length; index += 1) block[index] = index % 251;
      try {
        for (let index = 0; index < 512; index += 1) await file.writeFile(block);
      } finally {
        await file.close();
      }
      let responsivenessChecked = false;
      const sink = new DiskDownloadDestination(path.join(cwd, "large-received"), async () => {
        if (!responsivenessChecked) {
          await ctx.client.ping({ timeoutMs: 2_000 });
          responsivenessChecked = true;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      });
      await ctx.client.downloadFile({ cwd, path: "large.bin", sink });
      await sink.commit();
      expect((await stat(sink.path)).size).toBe(128 * 1024 * 1024);
      expect(await fileSha256(sink.path)).toBe(await fileSha256(source));
      expect(sink.peakPendingBytes).toBe(256 * 1024);
      expect(responsivenessChecked).toBe(true);
      await recordDownloadProof({
        label: "direct-128MiB",
        sourcePath: source,
        destination: sink,
        transport: "direct-stream",
        checks: { rpcWhileWritePending: responsivenessChecked },
      });
    }, 120_000);

    test("HTTP streams 128 MiB with bounded pending writes and hash proof", async () => {
      const cwd = tmpCwd();
      const source = path.join(cwd, "http-large.bin");
      const handle = await open(source, "wx");
      try {
        const block = Buffer.alloc(256 * 1024, 53);
        for (let index = 0; index < 512; index++) await handle.writeFile(block);
      } finally {
        await handle.close();
      }
      let responsive = false;
      const sink = new DiskDownloadDestination(path.join(cwd, "http-large.received"), async () => {
        if (!responsive) {
          await ctx.client.ping({ timeoutMs: 2000 });
          responsive = true;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      });
      const { url, metadata } = await requestHttpDownload(ctx, cwd, "http-large.bin");
      const response = await fetch(url, { redirect: "error" });
      expect(response.status).toBe(200);
      await sink.begin(metadata);
      try {
        await writeHttpBody(response, sink);
        await sink.commit();
      } finally {
        await sink.abort();
      }
      expect(sink.written).toBe(128 * 1024 * 1024);
      expect(sink.peakPendingBytes).toBeLessThanOrEqual(1024 * 1024);
      expect(await fileSha256(sink.path)).toBe(await fileSha256(source));
      expect(responsive).toBe(true);
      await recordDownloadProof({
        label: "http-128MiB",
        sourcePath: source,
        destination: sink,
        transport: "http",
        checks: { rpcWhileWritePending: responsive },
      });
      await expectDownloadClosed(source);
    }, 120000);

    test("SDK rejects an expected revision after a source rewrite", async () => {
      const cwd = tmpCwd();
      const name = "commit.bin";
      const source = path.join(cwd, name);
      const firstSink = new DiskDownloadDestination(path.join(cwd, "first.received"));
      const staleSink = new DiskDownloadDestination(path.join(cwd, "stale.received"));
      try {
        writeFileSync(source, "revision one");
        const metadata = await ctx.client.downloadFile({ cwd, path: name, sink: firstSink });
        expect(metadata.revision).toBeTruthy();
        await firstSink.commit();
        writeFileSync(source, "revision two");
        await expect(
          ctx.client.downloadFile({
            cwd,
            path: name,
            expectedRevision: metadata.revision,
            sink: staleSink,
          }),
        ).rejects.toThrow(/File changed/i);
        await expect(stat(staleSink.path)).rejects.toMatchObject({ code: "ENOENT" });
        await expect(stat(staleSink.partialPath)).rejects.toMatchObject({ code: "ENOENT" });
        await expectDownloadClosed(source);
      } finally {
        await firstSink.abort();
        await staleSink.abort();
      }
    });

    test("cancellation removes its partial file and permits an immediate new download", async () => {
      const cwd = tmpCwd();
      writeFileSync(path.join(cwd, "cancel.bin"), Buffer.alloc(512 * 1024, 17));
      const controller = new AbortController();
      const sink = new DiskDownloadDestination(path.join(cwd, "cancel-received"));
      const download = ctx.client.downloadFile({
        cwd,
        path: "cancel.bin",
        sink,
        signal: controller.signal,
        onProgress: (written) => {
          if (written > 0) controller.abort();
        },
      });
      await expect(download).rejects.toThrow("Download cancelled");
      await expect(stat(sink.partialPath)).rejects.toMatchObject({ code: "ENOENT" });
      const next = new DiskDownloadDestination(path.join(cwd, "next"));
      await ctx.client.downloadFile({ cwd, path: "cancel.bin", sink: next });
      await next.commit();
      expect(await fileSha256(next.path)).toBe(await fileSha256(path.join(cwd, "cancel.bin")));
    });

    test("a changed source cannot complete or leave a partial download", async () => {
      const cwd = tmpCwd();
      const source = path.join(cwd, "changing.bin");
      writeFileSync(source, Buffer.alloc(512 * 1024, 23));
      let changed = false;
      const sink = new DiskDownloadDestination(path.join(cwd, "changing-received"), async () => {
        if (!changed) {
          changed = true;
          await truncate(source, 0);
        }
      });
      await expect(ctx.client.downloadFile({ cwd, path: "changing.bin", sink })).rejects.toThrow(
        "File changed during transfer",
      );
      await expect(stat(sink.partialPath)).rejects.toMatchObject({ code: "ENOENT" });
      await ctx.client.ping({ timeoutMs: 2_000 });
    });

    test("closing the physical connection removes a pending partial file", async () => {
      const cwd = tmpCwd();
      writeFileSync(path.join(cwd, "disconnect.bin"), Buffer.alloc(512 * 1024, 31));
      let stopped = false;
      const sink = new DiskDownloadDestination(path.join(cwd, "disconnected"), async () => {
        if (!stopped) {
          stopped = true;
          await ctx.client.close();
        }
      });
      await expect(ctx.client.downloadFile({ cwd, path: "disconnect.bin", sink })).rejects.toThrow(
        "Download connection closed",
      );
      await expect(stat(sink.partialPath)).rejects.toMatchObject({ code: "ENOENT" });
    });

    test.skipIf(process.platform !== "linux")(
      "HTTP destination failure releases the source and keeps the daemon connected",
      async () => {
        const cwd = tmpCwd();
        const name = "full-http.bin";
        const source = path.join(cwd, name);
        const full = await open("/dev/full", "w");
        try {
          writeFileSync(source, new Uint8Array([1, 2, 3]));
          const { url } = await requestHttpDownload(ctx, cwd, name);
          const response = await fetch(url, { redirect: "error" });
          expect(response.status).toBe(200);
          await expect(writeHttpBody(response, full)).rejects.toThrow(/ENOSPC|no space/i);
          await expectDownloadClosed(source);
          await ctx.client.ping({ timeoutMs: 2_000 });
        } finally {
          await full.close();
        }
      },
    );

    test.skipIf(process.platform !== "linux")(
      "real ENOSPC failure cancels transfer without closing the shared connection",
      async () => {
        const cwd = tmpCwd();
        const full = await open("/dev/full", "w");
        let closed = false;
        try {
          writeFileSync(path.join(cwd, "full.bin"), new Uint8Array([1, 2, 3]));
          await expect(
            ctx.client.downloadFile({
              cwd,
              path: "full.bin",
              sink: {
                begin: async () => {},
                write: async (chunk) => {
                  await full.write(chunk);
                },
                abort: async () => {
                  await full.close();
                  closed = true;
                },
              },
            }),
          ).rejects.toThrow(/ENOSPC|no space/i);
          expect(closed).toBe(true);
          await ctx.client.ping({ timeoutMs: 2_000 });
        } finally {
          if (!closed) await full.close();
        }
      },
    );
  });

  describe("file download tokens", () => {
    test("lets a page on a loopback alias of the request's host and port fetch a download", async () => {
      const cwd = tmpCwd();
      writeFileSync(path.join(cwd, "download.bin"), "download bytes");
      // The web UI behind a remapped port (for example Docker -p 8080:6767): the page is at
      // http://127.0.0.1:8080 and the app sends the request to localhost:8080. The WebSocket
      // accepts this origin, so the download must as well.
      const token = await ctx.client.requestDownloadToken(cwd, "download.bin");
      const request = get({
        host: "127.0.0.1",
        port: ctx.daemon.port,
        path: `/api/files/download?token=${token.token}`,
        headers: { Host: "localhost:8080", Origin: "http://127.0.0.1:8080" },
      });
      const [response] = (await once(request, "response")) as [IncomingMessage];
      response.resume();
      expect(response.statusCode).toBe(200);
      expect(response.headers["access-control-allow-origin"]).toBe("http://127.0.0.1:8080");
    });

    test.skipIf(process.platform !== "linux")(
      "releases file descriptors after repeated HTTP download cancellations",
      async () => {
        const directory = tmpCwd();
        const cwd = path.join(directory, "linked-files");
        const targetDir = path.join(directory, "files-target");
        mkdirSync(targetDir);
        symlinkSync(targetDir, cwd, "dir");
        const filePath = path.join(cwd, "large.bin");
        const fileSize = 64 * 1024 * 1024;
        writeFileSync(filePath, Buffer.alloc(fileSize));
        const completedToken = await ctx.client.requestDownloadToken(cwd, "large.bin");
        expect(completedToken.error).toBeNull();
        const completed = await fetch(
          `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${completedToken.token}`,
        );
        expect(completed.status).toBe(200);
        expect((await completed.arrayBuffer()).byteLength).toBe(fileSize);
        await expectDownloadClosed(filePath);

        for (let attempt = 0; attempt < 3; attempt++) {
          const token = await ctx.client.requestDownloadToken(cwd, "large.bin");
          expect(token.error).toBeNull();
          await cancelDownloadAfterFirstChunk(
            `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${token.token}`,
          );
          await expectDownloadClosed(filePath);
        }
      },
    );

    test("downloads ASCII and Unicode filenames through one workspace", async () => {
      const cwd = tmpCwd();
      const agent = await ctx.client.createAgent({
        provider: "codex",
        model: CODEX_TEST_MODEL,
        thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
        cwd,
        title: "Download Token Test Agent",
      });

      expect(agent.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );

      for (const { fileName, disposition } of [
        { fileName: "download.txt", disposition: 'attachment; filename="download.txt"' },
        {
          fileName: "café.txt",
          disposition: "attachment; filename=\"caf?.txt\"; filename*=UTF-8''caf%C3%A9.txt",
        },
        {
          fileName: "中文报告 (最终版).txt",
          disposition:
            "attachment; filename=\"???? (???).txt\"; filename*=UTF-8''%E4%B8%AD%E6%96%87%E6%8A%A5%E5%91%8A%20%28%E6%9C%80%E7%BB%88%E7%89%88%29.txt",
        },
        {
          fileName: "報告書.md",
          disposition:
            "attachment; filename=\"???.md\"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%E6%9B%B8.md",
        },
        {
          fileName: "보고서.txt",
          disposition:
            "attachment; filename=\"???.txt\"; filename*=UTF-8''%EB%B3%B4%EA%B3%A0%EC%84%9C.txt",
        },
        {
          fileName: "report-📄.txt",
          disposition:
            "attachment; filename=\"report-??.txt\"; filename*=UTF-8''report-%F0%9F%93%84.txt",
        },
      ]) {
        const filePath = path.join(cwd, fileName);
        const fileContents = `download test payload: ${fileName}`;
        writeFileSync(filePath, fileContents, "utf-8");

        const tokenResponse = await ctx.client.requestDownloadToken(cwd, fileName);

        expect(tokenResponse.error).toBeNull();
        expect(tokenResponse.token).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
        );
        expect(tokenResponse.fileName).toBe(fileName);

        const response = await fetch(
          `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${tokenResponse.token}`,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe(tokenResponse.mimeType);
        expect(response.headers.get("content-disposition")).toBe(disposition);

        const body = await response.text();
        expect(body).toBe(fileContents);
      }
    }, 60000);

    test("rejects invalid token", async () => {
      const response = await fetch(
        `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=invalid-token`,
      );

      expect(response.status).toBe(403);
    }, 30000);

    test("rejects expired token", async () => {
      await ctx.cleanup();
      ctx = await createDaemonTestContext({ downloadTokenTtlMs: 50 });

      const cwd = tmpCwd();
      const filePath = path.join(cwd, "expired.txt");
      writeFileSync(filePath, "expired", "utf-8");

      await ctx.client.createAgent({
        provider: "codex",
        model: CODEX_TEST_MODEL,
        thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
        cwd,
        title: "Expired Token Test Agent",
      });

      const tokenResponse = await ctx.client.requestDownloadToken(cwd, "expired.txt");

      expect(tokenResponse.error).toBeNull();
      expect(tokenResponse.token).toBeTruthy();

      await new Promise((resolve) => setTimeout(resolve, 150));

      const response = await fetch(
        `http://127.0.0.1:${ctx.daemon.port}/api/files/download?token=${tokenResponse.token}`,
      );

      expect(response.status).toBe(403);
    }, 60000);

    test("rejects paths outside the workspace cwd", async () => {
      const cwd = tmpCwd();
      await ctx.client.createAgent({
        provider: "codex",
        model: CODEX_TEST_MODEL,
        thinkingOptionId: CODEX_TEST_THINKING_OPTION_ID,
        cwd,
        title: "Outside Path Token Test Agent",
      });

      const tokenResponse = await ctx.client.requestDownloadToken(cwd, "../outside.txt");

      expect(tokenResponse.token).toBeNull();
      expect(tokenResponse.error).toBeTruthy();
    }, 60000);
  });
});
