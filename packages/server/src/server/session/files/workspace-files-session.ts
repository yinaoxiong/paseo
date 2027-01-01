import path from "node:path";
import type pino from "pino";
import type { SessionDelivery } from "../owned-subscriptions/index.js";
import type { FileVersion } from "@getpaseo/protocol/messages";
import { getErrorMessage } from "@getpaseo/protocol/error-utils";
import {
  encodeFileTransferFrame,
  FileTransferOpcode,
  type FileTransferFrame,
} from "@getpaseo/protocol/binary-frames/index";
import type {
  FileDownloadTokenRequest,
  FileDownloadRequest,
  FileDownloadAckRequest,
  FileDownloadCancelRequest,
  FileEntryCreateRequest,
  FileEntryDeleteRequest,
  FileEntryDuplicateRequest,
  FileEntryRenameRequest,
  FileExplorerRequest,
  FileUploadRequest,
  FileSubscribeRequest,
  FileUnsubscribeRequest,
  FileWriteRequest,
  SessionInboundMessage,
  SessionOutboundMessage,
} from "../../messages.js";
import { FileUploadStore } from "../../file-upload/index.js";
import type { DownloadTokenStore } from "../../file-download/token-store.js";
import { DownloadFlow } from "../../file-download/flow.js";
import {
  createExplorerEntry,
  deleteExplorerEntry,
  duplicateExplorerEntry,
  getDownloadableFileInfo,
  getExplorerFileVersion,
  listDirectoryEntries,
  readExplorerFile,
  renameExplorerEntry,
  streamExplorerFile,
  writeExplorerFile,
} from "../../file-explorer/service.js";
import type { FileObserver } from "../../file-explorer/observer.js";
import { getProjectIcon } from "../../../utils/project-icon.js";
import { DAEMON_STATE_ACCESS_MESSAGE, type DaemonStateGuard } from "../../daemon-state-guard.js";

/**
 * What a workspace file-access request reaches outside its own domain: the
 * outbound message channel (text + binary). `hasBinaryChannel` gates the
 * binary file-explorer transfer path the same way the terminal subsystem does
 * — old clients without a binary channel fall back to inline JSON file content.
 */
export interface WorkspaceFilesSessionHost {
  emit(msg: SessionOutboundMessage, source?: object): void;
  emitBinary(frame: Uint8Array, source?: object): Promise<void>;
  hasBinaryChannel(): boolean;
  retainWorkspaceDemand(key: string, cwd: string): () => void;
  isFileReadAllowed?(cwd: string, relativePath?: string): boolean;
}

export interface WorkspaceFilesSessionOptions {
  host: WorkspaceFilesSessionHost;
  downloadTokenStore: DownloadTokenStore;
  paseoHome: string;
  daemonState: DaemonStateGuard;
  logger: pino.Logger;
  fileObserver: FileObserver;
}

/**
 * A client's workspace file-access surface: browsing directories, reading file
 * contents (inline JSON or binary frames), receiving uploads, issuing download
 * tokens, and reading project icons. It owns the upload store and reaches no
 * workspace-git, registry, or subscription state — file I/O scoped to a cwd is
 * the whole concern. Every request is refused when its path resolves into the
 * daemon's own state, whatever cwd the client names.
 */
export class WorkspaceFilesSession {
  private readonly host: WorkspaceFilesSessionHost;
  private readonly downloadTokenStore: DownloadTokenStore;
  private readonly logger: pino.Logger;
  private readonly fileUploads: FileUploadStore;
  private readonly fileObserver: FileObserver;
  private readonly daemonState: DaemonStateGuard;
  private readonly downloads = new Map<
    object | undefined,
    { flow: DownloadFlow; cwd: string; path: string }
  >();

  constructor(options: WorkspaceFilesSessionOptions) {
    this.host = options.host;
    this.downloadTokenStore = options.downloadTokenStore;
    this.logger = options.logger;
    this.fileUploads = new FileUploadStore({ paseoHome: options.paseoHome });
    this.fileObserver = options.fileObserver;
    this.daemonState = options.daemonState;
  }

  private reachesDaemonState(cwd: string, relativePath: string): boolean {
    return this.daemonState.reachesDaemonState({ cwd, relativePath });
  }

  private assertOutsideDaemonState(cwd: string, relativePath: string): void {
    if (this.reachesDaemonState(cwd, relativePath)) throw new Error(DAEMON_STATE_ACCESS_MESSAGE);
  }

  private isDownloadAllowed(cwd: string, relativePath: string): boolean {
    return this.host.isFileReadAllowed ? this.host.isFileReadAllowed(cwd, relativePath) : true;
  }

  private assertDownloadAllowed(cwd: string, relativePath: string): void {
    if (!this.isDownloadAllowed(cwd, relativePath)) {
      throw new Error("File download is no longer authorized");
    }
  }

  revokeDisallowedDownloads(): void {
    for (const active of this.downloads.values()) {
      if (!this.isDownloadAllowed(active.cwd, active.path)) {
        active.flow.cancel(new Error("File download is no longer authorized"));
      }
    }
  }

  async handleDownloadRequest(request: FileDownloadRequest, source?: object): Promise<void> {
    let flow: DownloadFlow | null = null;
    try {
      if (!this.host.hasBinaryChannel()) throw new Error("Binary downloads are unavailable");
      this.assertOutsideDaemonState(request.cwd, request.path);
      this.assertDownloadAllowed(request.cwd, request.path);
      if (this.downloads.has(source))
        throw new Error("A download is already active on this connection");
      flow = new DownloadFlow(request.requestId);
      const activeEntry = { flow, cwd: request.cwd, path: request.path };
      this.downloads.set(source, activeEntry);
      const transfer = flow;
      await streamExplorerFile(
        { root: request.cwd, relativePath: request.path },
        async (file) => {
          activeEntry.path = file.path;
          this.assertDownloadAllowed(request.cwd, file.path);
          transfer.assertActive();
          if (request.expectedRevision && request.expectedRevision !== file.revision)
            throw new Error("File changed during download");
          const ready = transfer.waitForWrite(0);
          await this.host.emitBinary(
            encodeFileTransferFrame({
              opcode: FileTransferOpcode.FileBegin,
              requestId: request.requestId,
              metadata: {
                mime: file.mimeType,
                size: file.size,
                encoding: "binary",
                modifiedAt: file.modifiedAt,
                revision: file.revision,
                fileName: path.basename(file.path),
              },
            }),
            source,
          );
          await ready;
          let written = 0;
          for await (const chunk of file.chunks) {
            this.assertDownloadAllowed(request.cwd, file.path);
            transfer.assertActive();
            written += chunk.byteLength;
            const acknowledged = transfer.waitForWrite(written);
            await this.host.emitBinary(
              encodeFileTransferFrame({
                opcode: FileTransferOpcode.FileChunk,
                requestId: request.requestId,
                payload: chunk,
              }),
              source,
            );
            await acknowledged;
          }
          this.assertDownloadAllowed(request.cwd, file.path);
          transfer.assertActive();
          await this.host.emitBinary(
            encodeFileTransferFrame({
              opcode: FileTransferOpcode.FileEnd,
              requestId: request.requestId,
            }),
            source,
          );
        },
        { detectEncoding: false },
      );
      this.host.emit(
        { type: "fs.download.response", payload: { requestId: request.requestId, error: null } },
        source,
      );
    } catch (error) {
      this.host.emit(
        {
          type: "fs.download.response",
          payload: { requestId: request.requestId, error: getErrorMessage(error) },
        },
        source,
      );
    } finally {
      if (flow) {
        flow.cancel(new Error("Download ended"));
        if (this.downloads.get(source)?.flow === flow) this.downloads.delete(source);
      }
    }
  }

  async handleDownloadAckRequest(request: FileDownloadAckRequest, source?: object): Promise<void> {
    let error: string | null = null;
    try {
      const active = this.downloads.get(source);
      if (!active || active.flow.requestId !== request.transferId)
        throw new Error("Download is not owned by this connection");
      active.flow.acknowledge(request.bytesWritten);
    } catch (failure) {
      error = getErrorMessage(failure);
    }
    this.host.emit(
      { type: "fs.download.ack.response", payload: { requestId: request.requestId, error } },
      source,
    );
  }

  async handleDownloadCancelRequest(
    request: FileDownloadCancelRequest,
    source?: object,
  ): Promise<void> {
    const active = this.downloads.get(source);
    const ownsTransfer = active?.flow.requestId === request.transferId;
    if (ownsTransfer) active.flow.cancel(new Error("Download cancelled"));
    this.host.emit(
      {
        type: "fs.download.cancel.response",
        payload: {
          requestId: request.requestId,
          error: ownsTransfer ? null : "Download is not owned by this connection",
        },
      },
      source,
    );
  }

  cancelDownloadsForSource(source?: object): void {
    this.downloads.get(source)?.flow.cancel(new Error("Download connection closed"));
  }

  cancelAllDownloads(): void {
    for (const active of this.downloads.values())
      active.flow.cancel(new Error("Download connection closed"));
  }

  async handleFileSubscribeRequest(
    request: FileSubscribeRequest,
    ownership: SessionDelivery,
  ): Promise<void> {
    let bootstrap: ReturnType<FileObserver["subscribe"]> | undefined;
    let releaseDemand: (() => void) | undefined;
    const owner = ownership.begin(
      "files",
      request.subscriptionId,
      async () => {
        releaseDemand?.();
        await bootstrap?.then(
          (subscription) => subscription.unsubscribe(),
          () => undefined,
        );
      },
      `file:${request.subscriptionId}`,
      this.host.isFileReadAllowed
        ? { allow: () => this.host.isFileReadAllowed!(request.cwd, request.path) }
        : undefined,
    );
    if (!owner.signal.aborted) {
      releaseDemand = this.host.retainWorkspaceDemand(`file:${owner.id}`, request.cwd);
    }
    let ready = false;
    let pending: FileVersion | null = null;
    const emitVersion = (version: FileVersion) =>
      owner.emit({
        type: "fs.file.update",
        payload: { subscriptionId: owner.responseId, version },
      });
    try {
      this.assertOutsideDaemonState(request.cwd, request.path);
      bootstrap = this.fileObserver.subscribe(
        { cwd: request.cwd, path: request.path },
        (version) => {
          if (owner.signal.aborted) return;
          if (ready) emitVersion(version);
          else pending = version;
        },
      );
      const subscription = await bootstrap;
      if (owner.signal.aborted) {
        subscription.unsubscribe();
        return;
      }
      this.host.emit({
        type: "fs.file.subscribe.response",
        payload: {
          subscriptionId: owner.responseId,
          initial: subscription.initial,
          requestId: request.requestId,
        },
      });
      ready = true;
      if (pending) emitVersion(pending);
    } catch (error) {
      await owner.release();
      this.host.emit({
        type: "fs.file.subscribe.response",
        payload: {
          subscriptionId: owner.responseId,
          initial: {
            status: "error",
            cwd: request.cwd,
            path: request.path,
            error: getErrorMessage(error),
          },
          requestId: request.requestId,
        },
      });
    }
  }

  async handleFileUnsubscribeRequest(
    request: FileUnsubscribeRequest,
    ownership: SessionDelivery,
  ): Promise<void> {
    await ownership.release(request.subscriptionId);
    this.host.emit({
      type: "fs.file.unsubscribe.response",
      payload: { subscriptionId: request.subscriptionId, requestId: request.requestId },
    });
  }

  async handleFileWriteRequest(request: FileWriteRequest): Promise<void> {
    const result = this.reachesDaemonState(request.cwd, request.path)
      ? ({ status: "error", error: DAEMON_STATE_ACCESS_MESSAGE } as const)
      : await writeExplorerFile({
          root: request.cwd,
          relativePath: request.path,
          content: request.content,
          contentEncoding: request.contentEncoding,
          expectedModifiedAt: request.expectedModifiedAt,
          expectedRevision: request.expectedRevision,
        });
    this.host.emit({
      type: "fs.file.write.response",
      payload: { result, requestId: request.requestId },
    });
  }

  async handleFileEntryCreateRequest(request: FileEntryCreateRequest): Promise<void> {
    const targetPath = path.join(request.parentPath, request.name);
    const result =
      this.reachesDaemonState(request.cwd, request.parentPath) ||
      this.reachesDaemonState(request.cwd, targetPath)
        ? DAEMON_STATE_REFUSAL
        : await createExplorerEntry({
            root: request.cwd,
            parentPath: request.parentPath,
            name: request.name,
            kind: request.kind,
          });
    this.host.emit({
      type: "fs.entry.create.response",
      payload: {
        cwd: request.cwd,
        parentPath: request.parentPath,
        path: result.status === "ok" ? result.path : null,
        success: result.status === "ok",
        error: result.status === "ok" ? null : result.error,
        requestId: request.requestId,
      },
    });
  }

  async handleFileEntryRenameRequest(request: FileEntryRenameRequest): Promise<void> {
    const renamedPath = path.join(path.dirname(request.path), request.name);
    const result =
      this.reachesDaemonState(request.cwd, request.path) ||
      this.reachesDaemonState(request.cwd, renamedPath)
        ? DAEMON_STATE_REFUSAL
        : await renameExplorerEntry({
            root: request.cwd,
            relativePath: request.path,
            name: request.name,
          });
    this.host.emit({
      type: "fs.entry.rename.response",
      payload: {
        cwd: request.cwd,
        path: request.path,
        renamedPath: result.status === "ok" ? result.path : null,
        success: result.status === "ok",
        error: result.status === "ok" ? null : result.error,
        requestId: request.requestId,
      },
    });
  }

  async handleFileEntryDuplicateRequest(request: FileEntryDuplicateRequest): Promise<void> {
    const result = this.reachesDaemonState(request.cwd, request.path)
      ? DAEMON_STATE_REFUSAL
      : await duplicateExplorerEntry({
          root: request.cwd,
          relativePath: request.path,
        });
    this.host.emit({
      type: "fs.entry.duplicate.response",
      payload: {
        cwd: request.cwd,
        path: request.path,
        duplicatedPath: result.status === "ok" ? result.path : null,
        success: result.status === "ok",
        error: result.status === "ok" ? null : result.error,
        requestId: request.requestId,
      },
    });
  }

  async handleFileEntryDeleteRequest(request: FileEntryDeleteRequest): Promise<void> {
    const result = this.reachesDaemonState(request.cwd, request.path)
      ? DAEMON_STATE_REFUSAL
      : await deleteExplorerEntry({
          root: request.cwd,
          relativePath: request.path,
        });
    this.host.emit({
      type: "fs.entry.delete.response",
      payload: {
        cwd: request.cwd,
        path: request.path,
        success: result.status === "ok",
        error: result.status === "ok" ? null : result.error,
        requestId: request.requestId,
      },
    });
  }

  async handleFileExplorerRequest(request: FileExplorerRequest, source?: object): Promise<void> {
    const { cwd: workspaceCwd, path: requestedPath = ".", mode, requestId } = request;
    const cwd = workspaceCwd.trim();
    if (!cwd) {
      this.host.emit(
        {
          type: "file_explorer_response",
          payload: {
            cwd: workspaceCwd,
            path: requestedPath,
            mode,
            directory: null,
            file: null,
            error: "cwd is required",
            requestId,
          },
        },
        source,
      );
      return;
    }

    try {
      this.assertOutsideDaemonState(cwd, requestedPath);
      if (mode === "list") {
        const listed = await listDirectoryEntries({
          root: cwd,
          relativePath: requestedPath,
        });
        const directory = {
          ...listed,
          entries: listed.entries.filter((entry) => !this.reachesDaemonState(cwd, entry.path)),
        };

        this.host.emit(
          {
            type: "file_explorer_response",
            payload: {
              cwd,
              path: directory.path,
              mode,
              directory,
              file: null,
              error: null,
              requestId,
            },
          },
          source,
        );
        return;
      }

      if (request.ifRevision) {
        const version = await getExplorerFileVersion({
          root: cwd,
          relativePath: requestedPath,
        });
        if (version.status === "ready") {
          if (request.maxBytes && version.size > request.maxBytes) {
            throw new Error("File is too large to display");
          }
          if (version.revision === request.ifRevision) {
            this.host.emit(
              {
                type: "file_explorer_response",
                payload: {
                  cwd,
                  path: version.path,
                  mode,
                  directory: null,
                  file: null,
                  error: null,
                  requestId,
                  notModified: true,
                  revision: version.revision,
                  modifiedAt: version.modifiedAt,
                  size: version.size,
                  mimeType: version.mimeType,
                  kind: version.kind,
                },
              },
              source,
            );
            return;
          }
        }
      } else if (request.maxBytes) {
        const file = await getDownloadableFileInfo({ root: cwd, relativePath: requestedPath });
        if (file.size > request.maxBytes) {
          throw new Error("File is too large to display");
        }
      }
      if (request.acceptBinary && this.host.hasBinaryChannel()) {
        await streamExplorerFile({ root: cwd, relativePath: requestedPath }, async (file) => {
          await this.host.emitBinary(
            encodeFileTransferFrame({
              opcode: FileTransferOpcode.FileBegin,
              requestId,
              metadata: {
                mime: file.mimeType,
                size: file.size,
                encoding: file.encoding,
                modifiedAt: file.modifiedAt,
                revision: file.revision,
              },
            }),
            source,
          );
          for await (const chunk of file.chunks) {
            await this.host.emitBinary(
              encodeFileTransferFrame({
                opcode: FileTransferOpcode.FileChunk,
                requestId,
                payload: chunk,
              }),
              source,
            );
          }
          await this.host.emitBinary(
            encodeFileTransferFrame({
              opcode: FileTransferOpcode.FileEnd,
              requestId,
            }),
            source,
          );
        });
      } else {
        const file = await readExplorerFile({
          root: cwd,
          relativePath: requestedPath,
        });

        this.host.emit(
          {
            type: "file_explorer_response",
            payload: {
              cwd,
              path: file.path,
              mode,
              directory: null,
              file,
              error: null,
              requestId,
            },
          },
          source,
        );
      }
    } catch (error) {
      this.logger.error(
        { err: error, cwd, path: requestedPath },
        `Failed to fulfill file explorer request for workspace ${cwd}`,
      );
      this.host.emit(
        {
          type: "file_explorer_response",
          payload: {
            cwd,
            path: requestedPath,
            mode,
            directory: null,
            file: null,
            error: getErrorMessage(error),
            requestId,
          },
        },
        source,
      );
    }
  }

  handleFileUploadRequest(request: FileUploadRequest, ownership: SessionDelivery): void {
    let cancel: (() => Promise<void>) | undefined;
    const operation = ownership.operation(
      (message) =>
        message.type === "file.upload.response" && message.payload.requestId === request.requestId,
      () => cancel?.(),
    );
    cancel = this.fileUploads.beginUpload(request, operation.source, (response) => {
      if (response) operation.emit(response);
      void operation
        .release()
        .catch((error) => this.logger.error({ err: error }, "Upload cleanup failed"));
    });
  }

  async handleFileTransferFrame(frame: FileTransferFrame, source: object): Promise<void> {
    await this.fileUploads.receiveFrame(frame, source);
  }

  async handleProjectIconRequest(
    request: Extract<SessionInboundMessage, { type: "project_icon_request" }>,
  ): Promise<void> {
    const { cwd: workspaceCwd, requestId } = request;
    const cwd = workspaceCwd.trim();
    if (!cwd) {
      this.host.emit({
        type: "project_icon_response",
        payload: {
          cwd: workspaceCwd,
          icon: null,
          error: "cwd is required",
          requestId,
        },
      });
      return;
    }

    try {
      this.assertOutsideDaemonState(cwd, ".");
      const icon = await getProjectIcon(cwd, { daemonState: this.daemonState });
      this.host.emit({
        type: "project_icon_response",
        payload: {
          cwd,
          icon,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.host.emit({
        type: "project_icon_response",
        payload: {
          cwd,
          icon: null,
          error: getErrorMessage(error),
          requestId,
        },
      });
    }
  }

  async handleFileDownloadTokenRequest(request: FileDownloadTokenRequest): Promise<void> {
    const { cwd: workspaceCwd, path: requestedPath, requestId } = request;
    const cwd = workspaceCwd.trim();
    if (!cwd) {
      this.host.emit({
        type: "file_download_token_response",
        payload: {
          cwd: workspaceCwd,
          path: requestedPath,
          token: null,
          fileName: null,
          mimeType: null,
          size: null,
          error: "cwd is required",
          requestId,
        },
      });
      return;
    }

    this.logger.debug(
      { cwd, path: requestedPath },
      `Handling file download token request for workspace ${cwd} (${requestedPath})`,
    );

    try {
      this.assertOutsideDaemonState(cwd, requestedPath);
      const info = await getDownloadableFileInfo({
        root: cwd,
        relativePath: requestedPath,
      });

      const entry = this.downloadTokenStore.issueToken({
        path: info.path,
        absolutePath: info.absolutePath,
        fileName: info.fileName,
        mimeType: info.mimeType,
        size: info.size,
        ...(this.host.isFileReadAllowed
          ? { isAllowed: () => this.host.isFileReadAllowed!(cwd, info.path) }
          : {}),
        revision: info.revision,
      });

      this.host.emit({
        type: "file_download_token_response",
        payload: {
          cwd,
          path: info.path,
          token: entry.token,
          fileName: entry.fileName,
          mimeType: entry.mimeType,
          size: entry.size,
          revision: entry.revision,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.logger.error(
        { err: error, cwd, path: requestedPath },
        `Failed to issue download token for workspace ${cwd}`,
      );
      this.host.emit({
        type: "file_download_token_response",
        payload: {
          cwd,
          path: requestedPath,
          token: null,
          fileName: null,
          mimeType: null,
          size: null,
          error: getErrorMessage(error),
          requestId,
        },
      });
    }
  }
}

const DAEMON_STATE_REFUSAL = { status: "error", error: DAEMON_STATE_ACCESS_MESSAGE } as const;
