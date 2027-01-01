import assert from "node:assert/strict";
import { createInterface } from "node:readline";

// A private inherited pipe keeps short-lived business alive until its birth
// identity and ownership have been durably recorded by the parent.
export const verificationStartLine = "PASEO_VERIFICATION_START";
export async function waitForVerificationStart({ input = process.stdin, timeoutMs = 30000 } = {}) {
  if (process.env.PASEO_VERIFICATION_START_HANDSHAKE !== "1") return;
  const lines = createInterface({ input });
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error("Verification start handshake timed out")),
        timeoutMs,
      );
      lines.once("line", (line) => {
        try {
          assert.equal(line, verificationStartLine, "Invalid verification start handshake");
          resolve();
        } catch (error) {
          reject(error);
        }
      });
      lines.once("close", () =>
        reject(new Error("Verification start pipe closed before acknowledgement")),
      );
      lines.once("error", reject);
    });
  } finally {
    clearTimeout(timer);
    lines.close();
    input.pause();
  }
}

export const verificationCancelMessage = "PASEO_VERIFICATION_CANCEL";
const cancellation = new AbortController();
export const verificationCancellation = cancellation.signal;

export function watchVerificationCancellation() {
  if (!process.channel) return;
  process.on("message", (message) => {
    if (message === verificationCancelMessage) cancellation.abort();
  });
  process.once("disconnect", () => cancellation.abort());
  process.channel.unref();
}
