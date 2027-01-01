import { verifyPrivateDelta } from "./private-delta.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./repo-paths.mjs";

const server = "packages/server/src/server/";
const tools = server + "agent/tools/paseo-tools.ts";
const codex = server + "agent/providers/codex-app-server-agent.ts";
const client = "packages/client/src/daemon-client-core.ts";
const desktop = "packages/desktop/src/";

function checkBindings(read) {
  const compact = (file) =>
    read(file)
      .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "")
      .replace(/\s+/g, "");
  const bootstrap = compact(server + "bootstrap.ts");
  const websocket = compact(server + "websocket-server.ts");
  const session = compact(server + "session.ts");
  assert.ok(
    bootstrap.includes("constagentAutoName=newAgentAutoName({agentManager,") &&
      bootstrap.includes("newWorkspaceAutoName({agentManager,agentStorage,") &&
      bootstrap
        .split("newVoiceAssistantWebSocketServer(")[1]
        ?.split("workspaceAutoName,")[0]
        .includes("workspaceFileObserver,agentAutoName,projectConfigStore,"),
    "agent-auto-title bootstrap",
  );
  assert.ok(
    websocket.includes("this.agentAutoName=wsConfig.agentAutoName;") &&
      websocket.split("newSession({")[1]?.includes("agentAutoName:this.agentAutoName,"),
    "agent-auto-title websocket",
  );
  assert.ok(
    session.includes("this.agentAutoName=options.agentAutoName;") &&
      session.includes("this.workspaceAutoName.registerFirstAgent(") &&
      session.includes("this.agentAutoName.schedule(") &&
      session.includes("this.agentAutoName?.schedule("),
    "agent-auto-title session",
  );
  const constants = compact(server + "agent/providers/codex-mcp-actions.ts");
  const ids = [
    ...constants
      .slice(constants.indexOf("CODEX_MCP_PERSIST_ACTIONS"))
      .matchAll(/\{option:"([^"]+)",id:"([^"]+)"/g),
  ].map((m) => m.slice(1));
  assert.deepEqual(
    ids,
    [
      ["session", "mcp_persist_session"],
      ["always", "mcp_persist_always"],
    ],
    "Codex persistence IDs",
  );
  const guard = compact(tools);
  assert.ok(
    guard.includes('import{CODEX_MCP_PERSIST_ACTIONS}from"../providers/codex-mcp-actions.js"') &&
      guard.includes(
        'if(callerAgentId&&response.behavior==="allow"&&CODEX_MCP_PERSIST_ACTIONS.some(({id})=>id===response.selectedActionId)){',
      ) &&
      guard.includes(
        'thrownewPaseoToolInputError("OnlytheusermaygrantCodexapprovalbeyondthisrequest"',
      ),
    "Delegated Codex persistence guard",
  );
  assert.ok(
    /import\{[^}]*\bCODEX_MCP_PERSIST_ACTIONS\b[^}]*\}from"\.\/codex-mcp-actions\.js"/.test(
      compact(codex),
    ) && compact(codex).includes("CODEX_MCP_PERSIST_ACTIONS.find("),
    "Codex provider action source",
  );
}


export function assertPrivateWiring(
  cwd = repoRoot,
  read = (file) => readFileSync(path.join(cwd, file), "utf8"),
) {
  const dependabot = ".github/dependabot.yml";
  assert.equal(
    execFileSync("git", ["ls-tree", "--name-only", "HEAD", "--", dependabot], {
      cwd,
      encoding: "utf8",
    }),
    "",
    dependabot + " present in HEAD",
  );
  assert.equal(
    lstatSync(path.join(cwd, dependabot), { throwIfNoEntry: false }),
    undefined,
    dependabot + " present in worktree",
  );
  const inventory = read(".planning/PRIVATE_FEATURES.md");
  const sources = new Map();
  function check(id, file, ...markers) {
    assert.ok(inventory.includes("`" + id + "`"), "Missing inventory entry: " + id);
    if (!sources.has(file))
      sources.set(file, read(file).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ""));
    for (const marker of markers)
      assert.ok(sources.get(file).includes(marker), id + ": missing " + marker + " in " + file);
  }
  check("revision-downloads", server + "file-download/flow.ts", "class DownloadFlow");
  check(
    "revision-downloads",
    server + "session/files/workspace-files-session.ts",
    "new DownloadFlow(",
  );
  check(
    "revision-downloads",
    "packages/protocol/src/messages.ts",
    '"file_download_token_request"',
    '"file_download_token_response"',
  );
  check("revision-downloads", client, "async downloadFile(", '"file_download_token_request"');
  check(
    "connected-host-availability",
    server + "connected-hosts/index.ts",
    "live?.accepted",
    "generation === epoch",
    "lastOnlineAt: new Date(",
  );
  check(
    "mcp-remote-profiles",
    tools,
    '["list_profiles", "listProfiles"]',
    'localHostOperations.get("list_profiles")',
  );
  const profiles = read(tools)
    .split(/registerTool\(\s*"list_profiles",/)[1]
    ?.split("registerTool(")[0];
  assert.ok(
    profiles?.includes("serverId: z.string().optional()"),
    "mcp-remote-profiles outputSchema",
  );
  check(
    "mcp-remote-profiles",
    server + "agent/host-operations/index.ts",
    "listProfiles: () => listRemoteProfiles(client)",
    "this.untilDisconnected(super.getDaemonConfig(",
    "this.untilDisconnected(super.listUsageReports(",
    "await client.getDaemonConfig()",
    "client.listUsageReports()",
    "projectCompactUsageEntry(entry)",
  );
  check(
    "mcp-pure-unarchive",
    server + "agent/lifecycle-command.ts",
    "function unarchiveAgentCommand(",
  );
  check("mcp-pure-unarchive", tools, '"unarchive_agent",', "await unarchiveAgentCommand(");
  check("mcp-pure-unarchive", client, "async unarchiveAgent(");
  check(
    "codex-archived-import",
    codex,
    "[false, true].map((archived)",
    "readCodexThreadWindow(client,",
    "archived: window.archived",
  );
  check(
    "schedule-responses",
    server + "schedule/log-projection.ts",
    "function projectScheduleLogs(",
  );
  check("schedule-responses", tools, '"schedule_logs",', "projectScheduleLogs({");
  check(
    "schedule-thinking",
    tools,
    '["thinkingOptionId", params.thinking]',
    "inheritModel && callerAgent.config.thinkingOptionId",
  );
  check(
    "schedule-agent-settings",
    tools,
    "params.inheritCallerSettings !== false",
    '["modeId", params.mode]',
    "...params.features",
  );
  check(
    "codex-context-window",
    server + "agent/providers/codex/context-window.ts",
    "function contextWindowConfig(",
  );
  check(
    "codex-context-window",
    codex,
    'from "./codex/context-window.js"',
    "contextWindowConfig(this.",
  );
  check("personal-identity", desktop + "features/personal-build.ts", "function isPersonalBuild(");
  check(
    "personal-identity",
    desktop + "features/auto-updater.ts",
    'import { isPersonalBuild } from "./personal-build.js"',
    "isPersonalBuild(app.getVersion())",
  );
  check(
    "personal-identity",
    desktop + "daemon/daemon-manager.ts",
    'import { isPersonalBuild } from "../features/personal-build.js"',
    "!isPersonalBuild(appVersion)",
  );
  for (const file of ["main.ts", "daemon/daemon-manager.ts", "features/personal-build.ts"]) {
    const source = read(desktop + file);
    assert.doesNotMatch(
      source,
      /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*)["'][^"']*(?:auto-updater|electron-updater)(?:\.js)?["']/,
      "Eager updater import in " + file,
    );
    if (file !== "features/personal-build.ts")
      assert.match(
        source,
        /import\(["']\.\.?\/features\/auto-updater\.js["']\)/,
        "Missing lazy updater import in " + file,
      );
  }
  check(
    "agent-auto-title",
    server + "agent-auto-name.ts",
    "generateAgentTitle(",
    "setTitleIfUnchanged(",
  );
  check(
    "agent-auto-title",
    server + "workspace-auto-name.ts",
    "listByWorkspaces(",
    "setTitleIfUnchanged(",
  );
  check(
    "agent-auto-title",
    server + "agent/agent-manager.ts",
    "requireRegistry().setTitleIfUnchanged(",
  );
  check("agent-auto-title", server + "agent/agent-storage.ts", "async setTitleIfUnchanged(");
  checkBindings(read);
  verifyPrivateDelta(cwd, read);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assertPrivateWiring();
  console.log("Private wiring verified");
}
