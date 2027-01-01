import { describe, expect, test, vi } from "vitest";
import { CodexContextCatalogCache, contextWindowOptions } from "./context-window.js";

describe("context window catalog", () => {
  test("formats one million and suppresses a redundant maximum", () => {
    expect(
      contextWindowOptions({
        slug: "large",
        context_window: 262144,
        max_context_window: 1000000,
      }),
    ).toContainEqual({ id: "1000000", label: "1M (maximum)" });
    expect(
      contextWindowOptions({
        slug: "small",
        context_window: 262144,
        max_context_window: 262144,
      }),
    ).toEqual([{ id: "default", label: "Default", isDefault: true }]);
  });

  test("shares by identity, retries transient failures, and revalidates on expiry", async () => {
    let now = 0;
    const cache = new CodexContextCatalogCache(() => now);
    const load = vi
      .fn(async () => [{ slug: "large" }])
      .mockRejectedValueOnce(new Error("temporary"));
    await expect(cache.read("identity-a", load)).rejects.toThrow("temporary");
    const retry = cache.read("identity-a", load);
    expect(cache.read("identity-a", load)).toBe(retry);
    expect(await retry).toEqual([{ slug: "large" }]);
    await cache.read("identity-b", load);
    expect(load).toHaveBeenCalledTimes(3);
    now = 60_001;
    await cache.read("identity-a", load);
    expect(load).toHaveBeenCalledTimes(4);
  });
});
