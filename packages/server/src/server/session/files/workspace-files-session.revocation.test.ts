import * as fs from "node:fs/promises";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../../test-utils/temp-dir.js";
import {
  decodeFileTransferFrame,
  FileTransferOpcode,
} from "@getpaseo/protocol/binary-frames/index";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { DaemonStateGuard } from "../../daemon-state-guard.js";
import { DownloadTokenStore } from "../../file-download/token-store.js";
import { FileObserver } from "../../file-explorer/observer.js";
import {
  requiredPermissionForInbound,
  requiredPermissionForOutbound,
} from "../../authorization/operation-permissions.js";
import { checkInboundScope } from "../session-scope-guard.js";
import { WorkspaceFilesSession } from "./workspace-files-session.js";

describe("streaming file downloads permission, scope and mid-stream revocation isolation", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  test("gates all six fs.download.* operations under workspace.read and enforces SessionScope fileRead on request", async () => {
    for (const type of [
      "fs.download.request",
      "fs.download.ack.request",
      "fs.download.cancel.request",
    ] as const) {
      expect(requiredPermissionForInbound({ type } as never)).toBe("workspace.read");
    }
    for (const type of [
      "fs.download.response",
      "fs.download.ack.response",
      "fs.download.cancel.response",
    ] as const) {
      expect(requiredPermissionForOutbound({ type } as never)).toBe("workspace.read");
    }

    const ctx = {
      authorization: { hasScope: () => true },
      allowsWorkspace: () => false,
      allowsProject: () => false,
      allowsAgent: () => false,
      allowsCwdAndOptionalRelative: (cwd: string, rel?: string) =>
        cwd === "/allowed" && rel === "ok.bin",
      allowsFileRead: (cwd: string, rel?: string) => cwd === "/allowed" && rel === "ok.bin",
      allowsDirectory: () => false,
      allowsPath: () => false,
    } as never;

    expect(
      (
        await checkInboundScope(
          {
            type: "fs.download.request",
            requestId: "r-ok",
            cwd: "/allowed",
            path: "ok.bin",
          },
          ctx,
        )
      ).allowed,
    ).toBe(true);
    expect(
      (
        await checkInboundScope(
          {
            type: "fs.download.request",
            requestId: "r-denied",
            cwd: "/forbidden",
            path: "secret.bin",
          },
          ctx,
        )
      ).allowed,
    ).toBe(false);
    expect(
      (
        await checkInboundScope(
          {
            type: "fs.download.ack.request",
            requestId: "a-1",
            transferId: "r-ok",
            bytesWritten: 0,
          },
          ctx,
        )
      ).allowed,
    ).toBe(true);
    expect(
      (
        await checkInboundScope(
          {
            type: "fs.download.cancel.request",
            requestId: "c-1",
            transferId: "r-ok",
          },
          ctx,
        )
      ).allowed,
    ).toBe(true);
  });

  test("enforces allow, out-of-scope deny, cross-connection ACK/cancel isolation, mid-stream revocation with zero post-revocation leak, and subsequent allowed transfer", async () => {
    const root = await createTempDir("paseo-dl-revocation-", { cleanup: "manual" });
    cleanups.push(() => removeTempDir(root));
    const allowedDir = path.join(root, "ws-a");
    const otherDir = path.join(root, "ws-b");
    const paseoHome = path.join(root, "home");
    await fs.mkdir(allowedDir, { recursive: true });
    await fs.mkdir(otherDir, { recursive: true });
    await fs.mkdir(paseoHome, { recursive: true });

    // 200 KiB file guarantees multiple 64 KiB binary chunks so revocation occurs mid-stream.
    const multiChunkPayload = Buffer.alloc(200 * 1024, 0x41);
    const smallPayload = Buffer.from("subsequent-allowed-transfer-ok");
    await fs.writeFile(path.join(allowedDir, "large.bin"), multiChunkPayload);
    await fs.writeFile(path.join(allowedDir, "small.bin"), smallPayload);
    await fs.writeFile(path.join(otherDir, "secret.bin"), Buffer.from("top-secret"));

    let workspaceReadAllowed = true;
    let allowedCwds = new Set([allowedDir]);
    const textBySource = new Map<object, SessionOutboundMessage[]>();
    type DecodedFrame = NonNullable<ReturnType<typeof decodeFileTransferFrame>>;
    const framesBySource = new Map<object, DecodedFrame[]>();
    let onFrameSent: ((frame: DecodedFrame, source: object) => void) | null = null;

    const session = new WorkspaceFilesSession({
      host: {
        emit: (msg, source) => {
          const key = source ?? ({} as object);
          const list = textBySource.get(key) ?? [];
          list.push(msg);
          textBySource.set(key, list);
        },
        emitBinary: async (raw, source) => {
          const key = source ?? ({} as object);
          const decoded = decodeFileTransferFrame(raw);
          if (!decoded) throw new Error("Invalid file transfer frame");
          const list = framesBySource.get(key) ?? [];
          list.push(decoded);
          framesBySource.set(key, list);
          onFrameSent?.(decoded, key);
        },
        hasBinaryChannel: () => true,
        retainWorkspaceDemand: () => () => {},
        isFileReadAllowed: (cwd) => workspaceReadAllowed && allowedCwds.has(cwd),
      },
      downloadTokenStore: new DownloadTokenStore({ ttlMs: 60_000 }),
      paseoHome,
      daemonState: new DaemonStateGuard({ paseoHome }),
      fileObserver: new FileObserver(),
      logger: createTestLogger(),
    });

    const connA = { id: "conn-a" };
    const connB = { id: "conn-b" };

    // 1. Out-of-scope deny emits zero binary frames
    await session.handleDownloadRequest(
      { type: "fs.download.request", requestId: "req-denied", cwd: otherDir, path: "secret.bin" },
      connA,
    );
    expect(framesBySource.get(connA) ?? []).toHaveLength(0);
    expect(textBySource.get(connA)?.at(-1)).toMatchObject({
      type: "fs.download.response",
      payload: { requestId: "req-denied", error: expect.stringContaining("authorized") },
    });

    // 2. Start multi-chunk download on connA; verify cross-connection ACK/cancel from connB are rejected;
    //    then narrow scope mid-stream after the first FileChunk and verify ZERO further chunks or FileEnd.
    let firstChunkBytes = 0;
    const firstChunkObserved = Promise.withResolvers<void>();
    onFrameSent = (frame, src) => {
      if (src !== connA || frame.requestId !== "req-mid-revoke") return;
      if (frame.opcode === FileTransferOpcode.FileBegin) {
        void session.handleDownloadAckRequest(
          {
            type: "fs.download.ack.request",
            requestId: "ack-begin",
            transferId: "req-mid-revoke",
            bytesWritten: 0,
          },
          connA,
        );
      } else if (frame.opcode === FileTransferOpcode.FileChunk && firstChunkBytes === 0) {
        firstChunkBytes = frame.payload.byteLength;
        firstChunkObserved.resolve();
      }
    };

    const midRevokePromise = session.handleDownloadRequest(
      {
        type: "fs.download.request",
        requestId: "req-mid-revoke",
        cwd: allowedDir,
        path: "large.bin",
      },
      connA,
    );
    await firstChunkObserved.promise;

    // Cross-connection ACK and cancel from connB must be rejected and must NOT abort connA.
    await session.handleDownloadAckRequest(
      {
        type: "fs.download.ack.request",
        requestId: "bad-ack",
        transferId: "req-mid-revoke",
        bytesWritten: firstChunkBytes,
      },
      connB,
    );
    await session.handleDownloadCancelRequest(
      { type: "fs.download.cancel.request", requestId: "bad-cancel", transferId: "req-mid-revoke" },
      connB,
    );
    expect(textBySource.get(connB)).toEqual([
      {
        type: "fs.download.ack.response",
        payload: { requestId: "bad-ack", error: "Download is not owned by this connection" },
      },
      {
        type: "fs.download.cancel.response",
        payload: { requestId: "bad-cancel", error: "Download is not owned by this connection" },
      },
    ]);

    const framesBeforeRevoke = (framesBySource.get(connA) ?? []).length;
    // Narrow SessionScope mid-stream while connA awaits ACK for chunk 1.
    allowedCwds = new Set();
    session.revokeDisallowedDownloads();
    await midRevokePromise;

    const framesAfterRevoke = framesBySource.get(connA) ?? [];
    expect(framesAfterRevoke).toHaveLength(framesBeforeRevoke);
    expect(framesAfterRevoke.some((f) => f.opcode === FileTransferOpcode.FileEnd)).toBe(false);
    expect(textBySource.get(connA)?.at(-1)).toMatchObject({
      type: "fs.download.response",
      payload: { requestId: "req-mid-revoke", error: "File download is no longer authorized" },
    });

    // 3. Also verify permission revocation (workspace.read removed) mid-stream halts immediately.
    allowedCwds = new Set([allowedDir]);
    workspaceReadAllowed = true;
    const permRevokeBegin = Promise.withResolvers<void>();
    onFrameSent = (frame, src) => {
      if (
        src === connA &&
        frame.requestId === "req-perm-revoke" &&
        frame.opcode === FileTransferOpcode.FileBegin
      ) {
        permRevokeBegin.resolve();
      }
    };
    const permRevokePromise = session.handleDownloadRequest(
      {
        type: "fs.download.request",
        requestId: "req-perm-revoke",
        cwd: allowedDir,
        path: "large.bin",
      },
      connA,
    );
    await permRevokeBegin.promise;
    const countBeforePermRevoke = (framesBySource.get(connA) ?? []).length;
    workspaceReadAllowed = false;
    session.revokeDisallowedDownloads();
    await permRevokePromise;
    expect((framesBySource.get(connA) ?? []).length).toBe(countBeforePermRevoke);
    expect(textBySource.get(connA)?.at(-1)).toMatchObject({
      type: "fs.download.response",
      payload: { requestId: "req-perm-revoke", error: "File download is no longer authorized" },
    });

    // 4. Subsequent allowed download succeeds cleanly (no leaked active download slot)
    workspaceReadAllowed = true;
    allowedCwds = new Set([allowedDir]);
    let acked = 0;
    const receivedChunks: Buffer[] = [];
    onFrameSent = (frame, src) => {
      if (src !== connA || frame.requestId !== "req-after-ok") return;
      if (frame.opcode === FileTransferOpcode.FileBegin) {
        void session.handleDownloadAckRequest(
          {
            type: "fs.download.ack.request",
            requestId: "ok-ack-0",
            transferId: "req-after-ok",
            bytesWritten: 0,
          },
          connA,
        );
      } else if (frame.opcode === FileTransferOpcode.FileChunk) {
        receivedChunks.push(Buffer.from(frame.payload));
        acked += frame.payload.byteLength;
        void session.handleDownloadAckRequest(
          {
            type: "fs.download.ack.request",
            requestId: `ok-ack-${acked}`,
            transferId: "req-after-ok",
            bytesWritten: acked,
          },
          connA,
        );
      }
    };
    await session.handleDownloadRequest(
      {
        type: "fs.download.request",
        requestId: "req-after-ok",
        cwd: allowedDir,
        path: "small.bin",
      },
      connA,
    );
    expect(Buffer.concat(receivedChunks).toString("utf8")).toBe("subsequent-allowed-transfer-ok");
    expect(textBySource.get(connA)?.at(-1)).toEqual({
      type: "fs.download.response",
      payload: { requestId: "req-after-ok", error: null },
    });
  });
});
