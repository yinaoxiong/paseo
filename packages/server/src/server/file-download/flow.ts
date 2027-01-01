interface PendingWrite {
  bytes: number;
  resolve: () => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
}

/** Send completion is not receiver backpressure: wait for the actual file write. */
export class DownloadFlow {
  private pending: PendingWrite | null = null;
  private failure: Error | null = null;

  constructor(readonly requestId: string) {}

  assertActive(): void {
    if (this.failure) throw this.failure;
  }

  waitForWrite(bytes: number): Promise<void> {
    this.assertActive();
    if (this.pending) throw new Error("Download already has a pending write");
    const promise = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(
        () => this.cancel(new Error("Download write acknowledgement timed out")),
        30_000,
      );
      timeout.unref();
      this.pending = { bytes, resolve, reject, timeout };
    });
    // The write acknowledgement can fail while the physical send is still awaiting completion.
    void promise.catch(() => undefined);
    return promise;
  }

  acknowledge(bytes: number): void {
    const pending = this.pending;
    if (!pending || pending.bytes !== bytes) {
      const error = new Error("Invalid download write acknowledgement");
      this.cancel(error);
      throw error;
    }
    this.pending = null;
    clearTimeout(pending.timeout);
    pending.resolve();
  }

  cancel(error: Error): void {
    this.failure ??= error;
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    clearTimeout(pending.timeout);
    pending.reject(this.failure);
  }
}
