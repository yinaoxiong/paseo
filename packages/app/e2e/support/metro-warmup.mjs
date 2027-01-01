// Cold CI transforms the whole web bundle. The shared deadline bounds the document and all of its bundles.
export const COLD_BUNDLE_TIMEOUT_MS = 300_000;

// Inline requires put the file pane, the terminal pane and other heavy screens in lazy chunks that
// Metro transforms on first request (6-22 s on a CI runner). The entry bundle lists every chunk URL,
// so warming them here keeps that cost out of the first test that opens each screen.
const LAZY_CHUNK_URL = /"(\/[^"]*\.bundle\?[^"]*modulesOnly=true&runModule=false)"/g;

/** @param {URL} url @param {AbortSignal} signal */
async function fetchWarm(url, signal) {
  const response = await fetch(url, { signal });
  if (!response.ok) {
    throw new Error(`Metro bundle warmup failed for ${url.pathname}: HTTP ${response.status}`);
  }
  return response.text();
}

/**
 * @param {number} port
 * @param {{ environment?: { E2E_METRO_WARMUP_TIMEOUT_MS?: string }, timeoutSignal?: (milliseconds: number) => AbortSignal, includeLazyChunks?: boolean }} [ports]
 */
export async function warmMetro(
  port,
  {
    environment = process.env,
    includeLazyChunks = true,
    timeoutSignal = (milliseconds) => AbortSignal.timeout(milliseconds),
  } = {},
) {
  const timeoutMs = Number(environment.E2E_METRO_WARMUP_TIMEOUT_MS ?? COLD_BUNDLE_TIMEOUT_MS);
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 1_800_000) {
    throw new Error("E2E_METRO_WARMUP_TIMEOUT_MS must be an integer between 1 and 1800000");
  }
  const signal = timeoutSignal(timeoutMs);
  const origin = `http://127.0.0.1:${port}`;
  try {
    const documentResponse = await fetch(origin, { signal });
    if (!documentResponse.ok) {
      throw new Error(`Metro document warmup failed with HTTP ${documentResponse.status}`);
    }
    const document = await documentResponse.text();
    const scriptSources = [...document.matchAll(/<script[^>]+src=["']([^"']+)["']/g)].map(
      (match) => match[1],
    );
    if (scriptSources.length === 0) {
      throw new Error("Metro document warmup found no scripts to compile");
    }
    for (const source of scriptSources) {
      const scriptUrl = new URL(source, origin);
      if (scriptUrl.origin !== origin) continue;
      const bundle = await fetchWarm(scriptUrl, signal);
      if (!includeLazyChunks) continue;
      const chunkPaths = new Set([...bundle.matchAll(LAZY_CHUNK_URL)].map((match) => match[1]));
      for (const chunkPath of chunkPaths) {
        await fetchWarm(new URL(chunkPath, origin), signal);
      }
    }
  } catch (error) {
    if (signal.aborted) {
      throw new Error(`Metro warmup exceeded ${timeoutMs}ms at ${origin}`, { cause: error });
    }
    throw error;
  }
}
