import { fileURLToPath } from "node:url";

// Neutral checkout paths. Import release/version policy only in release adapters.
export const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
export const runtimePackages = [
  "highlight",
  "relay",
  "protocol",
  "client",
  "plugin",
  "server",
  "cli",
];
