import { readFileSync } from "node:fs";
import path from "node:path";
import { app } from "electron";

let packagedPersonalBuild: boolean | undefined;

function readPersonalBuildMarker(): boolean {
  if (!app.isPackaged) return false;
  try {
    const metadata: unknown = JSON.parse(
      readFileSync(path.join(app.getAppPath(), "package.json"), "utf8"),
    );
    return (
      typeof metadata === "object" &&
      metadata !== null &&
      "paseoPersonalBuild" in metadata &&
      metadata.paseoPersonalBuild === true
    );
  } catch {
    return false;
  }
}

export function isPersonalBuild(version: string, metadataMarker?: boolean): boolean {
  if (/[+-]personal\.\d+$/.test(version)) return true;
  return metadataMarker ?? (packagedPersonalBuild ??= readPersonalBuildMarker());
}
