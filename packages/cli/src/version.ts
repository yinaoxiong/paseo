import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI_PACKAGE_NAMES = new Set(["@getpaseo/cli", "@yinaoxiong/paseo-cli"]);

export function resolveCliVersion(): string {
  // The thin entry and shared esbuild chunks live at different depths under dist/.
  for (let directory = dirname(fileURLToPath(import.meta.url)); ; directory = dirname(directory)) {
    const manifest = join(directory, "package.json");
    if (existsSync(manifest)) {
      const { name, version } = JSON.parse(readFileSync(manifest, "utf8")) as {
        name?: string;
        version?: unknown;
      };
      if (name && CLI_PACKAGE_NAMES.has(name) && typeof version === "string" && version.trim()) {
        return version.trim();
      }
    }
    if (dirname(directory) === directory) break;
  }
  throw new Error("Unable to resolve the Paseo CLI version from package.json.");
}
