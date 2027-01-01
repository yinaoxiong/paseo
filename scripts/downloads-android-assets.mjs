/** Native Android assets: use the checkout's npm mirror for pinned grammar tarballs. */
import { resolveNpmRegistry } from "./personal/environment-preferences.mjs";
const registry = new URL(resolveNpmRegistry());
if (
  registry.protocol !== "https:" ||
  registry.username ||
  registry.password ||
  registry.search ||
  registry.hash
)
  throw Error("Use an anonymous HTTPS npm registry for native QA assets");
const upstream = globalThis.fetch;
globalThis.fetch = (input, options) => {
  let target = input;
  if (typeof input === "string" && input.startsWith("https://registry.npmjs.org/"))
    target =
      registry.href.replace(/\/$/, "") + "/" + input.slice("https://registry.npmjs.org/".length);
  return upstream(target, { ...options, signal: options?.signal ?? AbortSignal.timeout(120000) });
};
console.log("Native Android grammar registry: " + registry.href);
