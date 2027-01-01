import { describe, expect, it } from "vitest";
import { resolveFilePreviewReadTarget } from "./preview-target";

describe("resolveFilePreviewReadTarget", () => {
  it("uses the workspace cwd for relative paths", () => {
    expect(
      resolveFilePreviewReadTarget({
        path: "packages/app/src/message.tsx",
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      cwd: "/Users/test/project",
      path: "packages/app/src/message.tsx",
    });
  });

  it("uses the workspace cwd for absolute paths inside the workspace", () => {
    expect(
      resolveFilePreviewReadTarget({
        path: "/Users/test/project/packages/app/src/message.tsx",
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      cwd: "/Users/test/project",
      path: "/Users/test/project/packages/app/src/message.tsx",
    });
  });

  it("uses the filesystem root for absolute paths outside the workspace", () => {
    expect(
      resolveFilePreviewReadTarget({
        path: "/tmp/paseo-preview.txt",
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      cwd: "/",
      path: "/tmp/paseo-preview.txt",
    });
  });

  it("uses the home root for tilde paths", () => {
    expect(
      resolveFilePreviewReadTarget({
        path: "~/.paseo/plans/file-preview.md",
        workspaceRoot: "/Users/test/project",
      }),
    ).toEqual({
      cwd: "~",
      path: "~/.paseo/plans/file-preview.md",
    });
  });

  it("uses the drive root for Windows absolute paths outside the workspace", () => {
    expect(
      resolveFilePreviewReadTarget({
        path: "C:/Users/test/Desktop/file.txt",
        workspaceRoot: "D:/repo",
      }),
    ).toEqual({
      cwd: "C:/",
      path: "C:/Users/test/Desktop/file.txt",
    });
  });

  it("rejects relative paths without an absolute workspace root", () => {
    expect(resolveFilePreviewReadTarget({ path: "src/app.ts" })).toBeNull();
    expect(
      resolveFilePreviewReadTarget({
        path: "src/app.ts",
        workspaceRoot: "relative/root",
      }),
    ).toBeNull();
  });
});

it.each([
  ["D:/repo", "/D:/repo/a.ts", "D:/repo", "D:/repo/a.ts"],
  ["D:\\repo", "/d:\\repo\\a.ts", "D:\\repo", "d:\\repo\\a.ts"],
  ["D:/repo", "/C:/Temp/b.html", "C:/", "C:/Temp/b.html"],
  ["D:/repo", "/D:/repo2/a.ts", "D:/", "D:/repo2/a.ts"],
  ["/repo", "/C:/Temp/b.html", "/", "/C:/Temp/b.html"],
  [undefined, "/C:/Temp/b.html", "/", "/C:/Temp/b.html"],
  ["D:/repo", "/tmp/a.ts", "/", "/tmp/a.ts"],
  ["D:/repo", "/C:relative", "/", "/C:relative"],
  ["D:/repo", "//C:/a.ts", "/", "//C:/a.ts"],
] as const)(
  "previews a historical tool path under %s from %s",
  (workspaceRoot, path, cwd, expected) => {
    expect(resolveFilePreviewReadTarget({ workspaceRoot, path })).toEqual({ cwd, path: expected });
  },
);
