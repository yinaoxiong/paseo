import {
  FileTransferOpcode,
  type FileBegin,
  type FileTransferFrame,
} from "@getpaseo/protocol/binary-frames/file-transfer-wire";

export type DownloadMetadata = FileBegin["metadata"];

export class FileDownloadCancelledError extends Error {
  constructor() {
    super("Download cancelled");
    this.name = "FileDownloadCancelledError";
  }
}

// React Native's installed AbortSignal lacks throwIfAborted and reason.
export function throwIfFileDownloadAborted(signal?: Pick<AbortSignal, "aborted">): void {
  if (signal?.aborted) throw new FileDownloadCancelledError();
}

export interface DownloadSink {
  begin: (metadata: DownloadMetadata) => Promise<void>;
  write: (chunk: Uint8Array) => Promise<void>;
  abort: () => Promise<void>;
}

export interface DownloadFileOptions {
  expectedRevision?: string;
  cwd: string;
  path: string;
  sink: DownloadSink;
  signal?: AbortSignal;
  requestId?: string;
  onProgress?: (bytesWritten: number, totalBytes: number) => void;
}

interface ReceiverPorts {
  sink: DownloadSink;
  acknowledge: (bytesWritten: number) => void | Promise<void>;
  cancel: () => void;
  progress: (bytesWritten: number, totalBytes: number) => void;
}

export class FileDownloadReceiver {
  readonly result: Promise<DownloadMetadata>;
  private resolve!: (metadata: DownloadMetadata) => void;
  private reject!: (error: Error) => void;
  private metadata: DownloadMetadata | null = null;
  private bytesWritten = 0;
  private busy = false;
  private ended = false;
  private settled = false;
  private timeout: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly ports: ReceiverPorts) {
    this.result = new Promise<DownloadMetadata>((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.armTimeout();
  }

  receive(frame: FileTransferFrame): void {
    if (this.settled) return;
    if (this.busy || this.ended) {
      this.fail(new Error("Download exceeded its receive window"));
      return;
    }
    this.armTimeout();
    if (frame.opcode === FileTransferOpcode.FileEnd) {
      if (!this.metadata || this.bytesWritten !== this.metadata.size) {
        this.fail(new Error("Incomplete download"));
        return;
      }
      this.ended = true;
      return;
    }
    if (frame.opcode === FileTransferOpcode.FileBegin) {
      if (this.metadata || !Number.isSafeInteger(frame.metadata.size)) {
        this.fail(new Error("Invalid download metadata"));
        return;
      }
      this.metadata = frame.metadata;
      this.consume(() => this.ports.sink.begin(frame.metadata), 0);
      return;
    }
    const metadata = this.metadata;
    const chunk = frame.payload;
    const exceedsWindow = chunk.byteLength > 256 * 1024;
    const exceedsSize = metadata && this.bytesWritten + chunk.byteLength > metadata.size;
    if (!metadata || chunk.byteLength === 0 || exceedsWindow || exceedsSize) {
      this.fail(new Error("Invalid download block"));
      return;
    }
    this.consume(() => this.ports.sink.write(chunk), chunk.byteLength);
  }

  response(error: string | null): void {
    if (this.settled) return;
    if (error) {
      this.fail(new Error(error));
      return;
    }
    if (!this.ended || !this.metadata) {
      this.fail(new Error("Download completed without its final frame"));
      return;
    }
    this.settled = true;
    this.clearTimeout();
    this.resolve(this.metadata);
  }

  fail(error: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.clearTimeout();
    this.ports.cancel();
    void this.abortSink(error);
  }

  private async abortSink(error: Error): Promise<void> {
    try {
      await this.ports.sink.abort();
    } catch (cleanupError) {
      const reason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      this.reject(
        new Error(`${error.message}; download cleanup failed: ${reason}`, { cause: error }),
      );
      return;
    }
    this.reject(error);
  }

  private consume(write: () => Promise<void>, bytes: number): void {
    this.busy = true;
    void this.write(write, bytes);
  }

  private async write(write: () => Promise<void>, bytes: number): Promise<void> {
    try {
      if (this.settled) return;
      await write();
      this.busy = false;
      if (this.settled) return;
      this.bytesWritten += bytes;
      this.armTimeout();
      if (!this.metadata) throw new Error("Download has no metadata");
      this.ports.progress(this.bytesWritten, this.metadata.size);
      if (this.settled) return;
      await this.ports.acknowledge(this.bytesWritten);
    } catch (error) {
      this.busy = false;
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private armTimeout(): void {
    this.clearTimeout();
    this.timeout = setTimeout(
      () => this.fail(new Error("Download stopped making progress")),
      30_000,
    );
  }

  private clearTimeout(): void {
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = null;
  }
}
