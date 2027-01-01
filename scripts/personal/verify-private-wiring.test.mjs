import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { repoRoot } from "./repo-paths.mjs";
import { assertPrivateWiring } from "./verify-private-wiring.mjs";

test("private wiring matches this checkout", () => assertPrivateWiring());

test("rejects Dependabot independently in HEAD and in the worktree", (t) => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "private-wiring-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
      cwd,
      stdio: "pipe",
    });
  git("init", "-b", "fixture");
  git("commit", "--allow-empty", "-m", "empty");
  mkdirSync(path.join(cwd, ".github"));
  const file = path.join(cwd, ".github/dependabot.yml");
  writeFileSync(file, "version: 2\n");
  assert.throws(() => assertPrivateWiring(cwd), /dependabot.yml present in worktree/);
  git("add", ".");
  git("commit", "-m", "restore");
  rmSync(file);
  assert.throws(() => assertPrivateWiring(cwd), /dependabot.yml present in HEAD/);
});

function tamper(file, change, expected) {
  assert.throws(
    () =>
      assertPrivateWiring(repoRoot, (name) => {
        const source = readFileSync(path.join(repoRoot, name), "utf8");
        return name === file ? change(source) : source;
      }),
    expected,
  );
}

test("agent-auto-title wires the shared generator and the workspace storage into production", () => {
  const server = "packages/server/src/server/";
  for (const [file, pattern] of [
    ["bootstrap", /new AgentAutoName\(/],
    ["bootstrap", /new WorkspaceAutoName\(\{\s*agentManager,\s*agentStorage,/],
    ["bootstrap", /workspaceFileObserver,\s*agentAutoName,/],
    ["websocket-server", /wsConfig\.agentAutoName/],
    ["websocket-server", /agentAutoName: this\.agentAutoName/],
    ["session", /this\.agentAutoName = options\.agentAutoName/],
    ["session", /this\.agentAutoName\.schedule\(/],
    ["session", /this\.agentAutoName\?\.schedule\(/],
    ["session", /this\.workspaceAutoName\.registerFirstAgent\(/],
    ["agent-auto-name", /generateAgentTitle\(/],
    ["workspace-auto-name", /listByWorkspaces\(/],
    ["agent/agent-manager", /requireRegistry\(\).setTitleIfUnchanged\(/],
    ["agent/agent-storage", /async setTitleIfUnchanged\(/],
  ]) {
    tamper(
      server + file + ".ts",
      (source) => source.replace(pattern, "disconnected"),
      /agent-auto-title/,
    );
  }
});


test("missing private entry points and eager desktop imports fail closed", () => {
  const server = "packages/server/src/server/";
  const tools = server + "agent/tools/paseo-tools.ts";
  const codex = server + "agent/providers/codex-app-server-agent.ts";
  const manager = "packages/desktop/src/daemon/daemon-manager.ts";
  for (const [file, marker, id] of [
    [
      server + "session/files/workspace-files-session.ts",
      "new DownloadFlow(",
      "revision-downloads",
    ],
    ["packages/client/src/daemon-client-core.ts", "async downloadFile(", "revision-downloads"],
    ["packages/protocol/src/messages.ts", "file_download_token_request", "revision-downloads"],
    [server + "connected-hosts/index.ts", "live?.accepted", "connected-host-availability"],
    [tools, "await unarchiveAgentCommand(", "mcp-pure-unarchive"],
    [codex, "[false, true].map((archived)", "codex-archived-import"],
    [tools, "projectScheduleLogs({", "schedule-responses"],
    [tools, "params.thinking]", "schedule-thinking"],
    [tools, "params.inheritCallerSettings !== false", "schedule-agent-settings"],
    [codex, "contextWindowConfig(this.", "codex-context-window"],
    [manager, "!isPersonalBuild(appVersion)", "personal-identity"],
    [manager, 'import("../features/auto-updater.js")', "Missing lazy"],
    [".planning/PRIVATE_FEATURES.md", "schedule-thinking", "Missing inventory entry"],
  ])
    tamper(file, (source) => source.replaceAll(marker, "removed"), new RegExp(id));
  for (const file of [
    manager,
    "packages/desktop/src/main.ts",
    "packages/desktop/src/features/personal-build.ts",
  ]) {
    tamper(file, (source) => 'import "../features/auto-updater.js";\n' + source, /Eager updater/);
  }
});

test("private feature bindings reject stale Codex delegation guards", () => {
  const agent = "packages/server/src/server/agent/";
  for (const [file, marker, error] of [
    [agent + "providers/codex-mcp-actions.ts", "mcp_persist_always", /Codex persistence IDs/],
    [agent + "tools/paseo-tools.ts", "CODEX_MCP_PERSIST_ACTIONS.some", /Delegated Codex/],
  ])
    tamper(file, (source) => source.replaceAll(marker, "removed"), error);
});

test("private exports and protocol additions need production references on the correct side", () => {
  const read = (file) => {
    let source = readFileSync(path.join(repoRoot, file), "utf8");
    if (file === "packages/app/src/components/context-window-meter.tsx")
      source += "\nexport function orphanedHook(){}\n";
    if (file === "packages/client/src/daemon-client-core.ts")
      source = source.replace('type: "fs.download.request",', 'type: "different.request",');
    if (file === "packages/server/src/server/session.ts")
      source = source.replace(
        "          changed,\n          archivedAt: null,",
        "          removedChanged: changed,\n          archivedAt: null,",
      );
    if (file === "packages/app/src/composer/agent-controls/utils.ts")
      source = source.replace("control.status", "control.removedStatus");
    if (file === "packages/protocol/src/messages.ts")
      source = source.replace(
        "const FileDownloadRequestSchema = z.object({",
        "$&\nmissingProducer: z.string(),",
      );
    return source;
  };
  assert.throws(
    () => assertPrivateWiring(repoRoot, read),
    (error) => {
      assert.match(error.message, /Unused private export: .*#orphanedHook/);
      assert.match(
        error.message,
        /Unpaired field: FileDownloadRequestSchema\.expectedRevision#client/,
      );
      assert.match(
        error.message,
        /Unpaired field: AgentUnarchiveResponseMessageSchema\.changed#server/,
      );
      assert.match(error.message, /Unpaired field: AgentOptionStatusSchema\.phase#client/);
      assert.match(
        error.message,
        /Unpaired field: FileDownloadRequestSchema\.missingProducer#server/,
      );
      assert.match(
        error.message,
        /Unpaired field: FileDownloadRequestSchema\.missingProducer#client/,
      );
      return true;
    },
  );
});


test("mcp-remote-profiles connects the selector, output and both disconnect guards", () => {
  assertPrivateWiring();
  const agent = "packages/server/src/server/agent/";
  for (const marker of [
    '["list_profiles", "listProfiles"]',
    'localHostOperations.get("list_profiles")',
  ]) {
    tamper(
      agent + "tools/paseo-tools.ts",
      (source) => source.replace(marker, ""),
      /mcp-remote-profiles/,
    );
  }
  tamper(
    agent + "tools/paseo-tools.ts",
    (source) =>
      source.replace(/("List agent profiles"[\s\S]*?)serverId: z.string\(\).optional\(\)/, "$1"),
    /mcp-remote-profiles outputSchema/,
  );
  for (const marker of [
    "this.untilDisconnected(super.getDaemonConfig(",
    "this.untilDisconnected(super.listUsageReports(",
    "listProfiles: () => listRemoteProfiles(client)",
    "projectCompactUsageEntry(entry)",
  ]) {
    tamper(
      agent + "host-operations/index.ts",
      (source) => source.replace(marker, ""),
      /mcp-remote-profiles/,
    );
  }
});
