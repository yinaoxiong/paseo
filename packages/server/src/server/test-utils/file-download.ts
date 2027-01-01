import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm, stat, writeFile, type FileHandle } from "node:fs/promises";
import nodePath from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import type { DownloadMetadata, DownloadSink } from "@getpaseo/client/internal/daemon-client";

export async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export class DiskDownloadDestination implements DownloadSink {
  readonly supportsStreaming = true;
  readonly partialPath: string;
  private handle: FileHandle | null = null;
  private metadata: DownloadMetadata | null = null;
  private stopped = false;
  private committed = false;
  written = 0;
  pendingBytes = 0;
  peakPendingBytes = 0;
  readonly baselineExternalBytes = process.memoryUsage().external;
  peakExternalBytes = this.baselineExternalBytes;
  peakRetainedExternalBytes: number | null = null;
  private blocks = 0;

  constructor(
    readonly path: string,
    private readonly beforeWrite: () => Promise<void> = async () => {},
  ) {
    this.partialPath = `${path}.partial`;
  }

  async begin(metadata: DownloadMetadata): Promise<void> {
    if (this.stopped || this.metadata) throw new Error("Destination is closed");
    this.metadata = metadata;
    this.handle = await open(this.partialPath, "wx");
  }

  async write(chunk: Uint8Array): Promise<void> {
    this.pendingBytes += chunk.byteLength;
    this.peakPendingBytes = Math.max(this.peakPendingBytes, this.pendingBytes);
    this.peakExternalBytes = Math.max(this.peakExternalBytes, process.memoryUsage().external);
    this.blocks += 1;
    if (typeof global.gc === "function" && this.blocks % 32 === 0) {
      global.gc();
      global.gc();
      this.peakRetainedExternalBytes = Math.max(
        this.peakRetainedExternalBytes ?? 0,
        process.memoryUsage().external,
      );
    }
    try {
      await this.beforeWrite();
      if (this.stopped || !this.handle) throw new Error("Destination is closed");
      await this.handle.writeFile(chunk);
      this.written += chunk.byteLength;
    } finally {
      this.pendingBytes -= chunk.byteLength;
    }
  }

  externalWriter(): null {
    return null;
  }

  async restart(): Promise<DiskDownloadDestination> {
    await this.abort();
    return new DiskDownloadDestination(this.path, this.beforeWrite);
  }

  async commit() {
    const metadata = this.metadata;
    if (this.stopped || !this.handle || !metadata) throw new Error("Destination is closed");
    const fileStat = await this.handle.stat();
    if (fileStat.size !== metadata.size || this.written !== metadata.size)
      throw new Error("Incomplete file");
    await this.handle.close();
    this.handle = null;
    await rename(this.partialPath, this.path);
    this.committed = true;
    this.stopped = true;
    return {
      storage: "file" as const,
      uri: pathToFileURL(this.path).toString(),
      fileName: metadata.fileName ?? "download",
      mimeType: metadata.mime,
      size: metadata.size,
    };
  }

  async abort(): Promise<void> {
    this.stopped = true;
    await this.handle?.close();
    this.handle = null;
    if (!this.committed) await rm(this.partialPath, { force: true });
  }
}

interface DownloadProofInput {
  label: string;
  sourcePath: string;
  destination: DiskDownloadDestination;
  transport: "http" | "direct-stream" | "relay";
  checks?: Record<string, boolean | string | number>;
}

export async function recordDownloadProof(input: DownloadProofInput): Promise<void> {
  const output =
    process.env.PASEO_DOWNLOAD_EVIDENCE_DIR ??
    nodePath.join(tmpdir(), `paseo-download-proof-${process.pid}`);
  await mkdir(output, { recursive: true });
  const name = input.label.replace(/[^a-z0-9_.-]/gi, "_");
  await writeFile(
    nodePath.join(output, `${name}.json`),
    JSON.stringify(
      {
        label: input.label,
        runtime: "node",
        sourcePath: input.sourcePath,
        outputPath: input.destination.path,
        bytes: (await stat(input.destination.path)).size,
        sourceSha256: await fileSha256(input.sourcePath),
        outputSha256: await fileSha256(input.destination.path),
        transport: input.transport,
        e2ee: input.transport === "relay",
        peakPendingBytes: input.destination.peakPendingBytes,
        baselineExternalBytes: input.destination.baselineExternalBytes,
        peakExternalBytes: input.destination.peakExternalBytes,
        peakRetainedExternalBytes: input.destination.peakRetainedExternalBytes,
        checks: input.checks ?? {},
      },
      null,
      2,
    ) + "\n",
    { flag: "wx" },
  );
}
