import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { officialPersonalBase } from "./trusted-source.mjs";

const production = (file) =>
  /^packages\/(?:server|client|protocol|desktop|app)\/src\/.*\.tsx?$/.test(file) &&
  !/(?:^|\/)(?:__tests__|test(?:ing|-utils)?|fixtures|__mocks__|generated)\/|\.(?:test|spec|stories|d)\.tsx?$/.test(
    file,
  );
const gitOutput = (cwd, args, input) =>
  execFileSync("git", args, { cwd, input, maxBuffer: 64 * 1024 * 1024 });
const names = (cwd, ...args) => gitOutput(cwd, args).toString().split("\0").filter(production);

function baselineSources(cwd, files) {
  const bytes = gitOutput(
    cwd,
    ["cat-file", "--batch"],
    files.map((file) => officialPersonalBase + ":" + file + "\n").join(""),
  );
  let start = 0;
  return files.map(() => {
    const eol = bytes.indexOf(10, start);
    const header = bytes.toString("utf8", start, eol);
    start = eol + 1;
    if (header.endsWith(" missing")) return "";
    assert.match(header, /^[a-f0-9]+ blob [0-9]+$/);
    const end = start + Number(header.split(" ")[2]);
    const source = bytes.toString("utf8", start, end);
    start = end + 1;
    return source;
  });
}

function declarations(ts, file, text) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const api = new Set();
  const fields = new Set();
  for (const stmt of tree.statements) {
    const exported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (exported && stmt.name && ts.isIdentifier(stmt.name)) api.add(stmt.name.text);
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name)) continue;
      const name = decl.name.text;
      if (exported) api.add(name);
      if (
        !file.startsWith("packages/protocol/src/") ||
        !name.endsWith("Schema") ||
        !decl.initializer
      )
        continue;
      function collect(node) {
        // Zod omit masks describe removed keys, not new wire fields.
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === "omit"
        ) {
          collect(node.expression.expression);
          return;
        }
        if (
          ts.isPropertyAssignment(node) &&
          (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
        )
          fields.add(name + "." + node.name.text);
        ts.forEachChild(node, collect);
      }
      collect(decl.initializer);
    }
  }
  return { api, fields };
}

function moduleName(file) {
  return file
    .replace(/\.[cm]?[jt]sx?$/, "")
    .replace(/\/index$/, "")
    .replace(/\/$/, "");
}
function resolveModule(from, specifier) {
  if (specifier.startsWith("@/"))
    return moduleName(from.split("/src/")[0] + "/src/" + specifier.slice(2));
  if (specifier.startsWith("@getpaseo/"))
    return moduleName(specifier.replace(/^@getpaseo\/([^/]+)\/?/, "packages/$1/src/"));
  return moduleName(path.posix.join(path.posix.dirname(from), specifier));
}

// The same key (status, error, requestId...) has different owners on different
// messages. Match a wire discriminant or a specific projection/handler in its
// production module. A new schema needs a route even if the key is familiar.
function endpointFacts(ts, file, text) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const facts = new Set();
  function isMessageGuard(node) {
    return (
      ts.isIfStatement(node) &&
      ts.isBinaryExpression(node.expression) &&
      node.expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
      ts.isPropertyAccessExpression(node.expression.left) &&
      node.expression.left.name.text === "type" &&
      ts.isStringLiteral(node.expression.right)
    );
  }
  function record(node, note) {
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node))
      note("put", node.name.text);
    if (ts.isBindingElement(node) && !node.dotDotDotToken)
      note("bind", (node.propertyName ?? node.name).text);
    if (ts.isPropertyAccessExpression(node)) {
      const object = node.expression;
      const receiver = ts.isPropertyAccessExpression(object)
        ? object.name.text
        : (object.text ?? "");
      note("read", receiver + "." + node.name.text);
    }
    if (ts.isCallExpression(node)) {
      const name = node.expression.name?.text ?? node.expression.text;
      if (name) note("call", name);
    }
  }
  function visit(node, scope, wire) {
    if (ts.isTypeNode(node)) return;
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node)
    )
      scope = node.name?.text;
    if (ts.isPropertyAssignment(node) && ts.isArrowFunction(node.initializer))
      scope = node.name.text;
    const note = (kind, key) => {
      facts.add(kind + ":" + key);
      if (scope) facts.add(scope + "/" + kind + ":" + key);
      if (wire) facts.add(wire + "/" + kind + ":" + key);
    };
    if (ts.isObjectLiteralExpression(node)) {
      const tag = node.properties.find(
        (prop) =>
          ts.isPropertyAssignment(prop) &&
          (prop.name.text === "type" || prop.name.text === "status") &&
          ts.isStringLiteral(prop.initializer),
      );
      if (tag) wire = tag.initializer.text;
    }
    if (ts.isCaseClause(node) && ts.isStringLiteral(node.expression)) {
      wire = node.expression.text;
      note("case", wire);
    }
    if (isMessageGuard(node)) {
      const type = node.expression.right.text;
      facts.add("case:" + type);
      visit(node.thenStatement, scope, type);
      if (node.elseStatement) visit(node.elseStatement, scope, wire);
      return;
    }
    record(node, note);
    ts.forEachChild(node, (child) => visit(child, scope, wire));
  }
  visit(tree);
  return facts;
}

function protocolRoutes(ts, read) {
  const cache = new Map();
  const endpoint = (file, ...checks) => {
    if (!cache.has(file)) cache.set(file, endpointFacts(ts, file, read(file)));
    return checks.every((check) => cache.get(file).has(check));
  };
  const server = (file, ...checks) =>
    endpoint("packages/server/src/server/" + file + ".ts", ...checks);
  const app = (file, ...checks) => endpoint("packages/app/src/" + file, ...checks);
  const client = (...checks) => endpoint("packages/client/src/daemon-client-core.ts", ...checks);
  const downloads = "session/files/workspace-files-session";
  const codex = "agent/providers/codex-app-server-agent";
  const schedule = (...checks) =>
    endpoint("packages/protocol/src/schedule/normalize-options.ts", ...checks);
  const controls = (...checks) => endpoint("packages/protocol/src/option-controls.ts", ...checks);
  const routes = new Map();
  function pair(schema, fields, serverSide, clientSide) {
    for (const field of fields.split(" ")) {
      const key = schema + "Schema." + field;
      routes.set(key + "#server", () => serverSide?.(field));
      routes.set(key + "#client", () => clientSide?.(field));
    }
  }
  pair(
    "AgentFeatureSelect",
    "status",
    () =>
      controls("featureFromControl/read:control.status", "featureFromControl/put:status") &&
      server("agent/agent-projections", "call:featuresFromControls"),
    () =>
      controls("controlFromFeature/read:feature.status", "controlFromFeature/put:status") &&
      endpoint(
        "packages/client/src/compat/legacy-provider-options.ts",
        "call:controlsFromFeatures",
      ),
  );
  pair(
    "AgentOptionSelectControl",
    "status",
    () => server(codex, "controls/put:status", "controls/call:contextStatus"),
    () => app("composer/agent-controls/utils.ts", "read:control.status"),
  );
  pair(
    "AgentOptionStatus",
    "phase message appliedValue observedWindow",
    (f) => server(codex, "contextStatus/put:" + f),
    (f) =>
      app(
        f === "phase"
          ? "composer/agent-controls/utils.ts"
          : "composer/agent-controls/control-items.tsx",
        "read:control.status",
        "read:status." + f,
      ),
  );
  pair(
    "AgentUnarchiveResponseMessage",
    "changed archivedAt",
    (f) => server("session", "agent.unarchive.response/put:" + f),
    (f) =>
      endpoint(
        "packages/client/src/index.ts",
        "unarchive/call:unarchiveAgentWithReceipt",
        "unarchive/put:" + f,
      ),
  );
  pair(
    "CompatibleStoredSchedule",
    "target",
    (f) => server("schedule/store", "put:" + f, "call:normalizeScheduleTarget"),
    (f) =>
      client(
        "normalizeScheduleMessage/read:schedule." + f,
        "normalizeScheduleMessage/call:normalizeScheduleTarget",
      ),
  );
  pair(
    "CompatibleScheduleTarget",
    "config featureValues",
    (f) => {
      const shared = schedule(
        "normalizeScheduleTarget/" + (f === "config" ? "read:target.config" : "bind:featureValues"),
      );
      return shared && server("schedule/service", "call:normalizeScheduleTarget");
    },
    (f) =>
      client("scheduleCreate/read:" + (f === "config" ? "target.config" : "config.featureValues")),
  );
  pair(
    "ScheduleUpdateNewAgentConfig",
    "featureValues providerOptions",
    (f) =>
      schedule("normalizeScheduleUpdateConfig/bind:" + f) &&
      server("schedule/service", "call:normalizeScheduleUpdateConfig"),
    (f) =>
      schedule("normalizeScheduleUpdateConfig/bind:" + f) &&
      client("scheduleUpdate/call:normalizeScheduleUpdateConfig"),
  );
  pair(
    "ScheduleInspectResponse",
    "supportsProviderOptionsUpdate",
    (f) => server("session", "put:" + f),
    (f) => client("requireCompatibleScheduleUpdate/read:current." + f),
  );

  for (const action of ["", "Ack", "Cancel"]) {
    const name = "FileDownload" + action;
    const prefix = "fs.download." + (action ? action.toLowerCase() + "." : "");
    const method = "handleDownload" + action + "Request";
    const fields = action
      ? "transferId" + (action === "Ack" ? " bytesWritten" : "")
      : "cwd path expectedRevision";
    pair(
      name + "Request",
      "type requestId " + fields,
      (f) =>
        server("session", prefix + "request/call:" + method) &&
        (f === "type" || server(downloads, method + "/read:request." + f)),
      (f) => client(prefix + "request/put:" + f),
    );
    const response = prefix + "response";
    pair(
      name + "Response",
      "type payload requestId error",
      (f) => server(downloads, response + "/put:" + f),
      (f) =>
        client("case:" + response) &&
        (f === "type" || client(response + "/read:" + (f === "payload" ? "msg." : "payload.") + f)),
    );
  }
  pair(
    "FileDownloadTokenResponse",
    "revision",
    (f) => server(downloads, "file_download_token_response/put:" + f),
    null,
  );
  pair(
    "ServerInfoStatusPayload",
    "codexContextWindow scheduleAgentSettings streamingFileDownloads",
    (f) => server("websocket-server", "server_info/put:" + f),
    (f) => client("read:features." + f),
  );
  return routes;
}

function references(ts, files, read, symbols) {
  const exportedNames = new Set(symbols.map((entry) => entry.name));
  const pattern = new RegExp(
    "\\b(?:" + [...exportedNames].map((s) => s.replaceAll("$", "\\$")).join("|") + ")\\b",
  );
  const imported = new Set();
  for (const file of files) {
    const text = read(file);
    if (!pattern.test(text)) continue;
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
    const locals = new Set();
    function visit(node) {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
      if (ts.isIdentifier(node)) {
        locals.add(node.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    for (const statement of tree.statements) {
      if (!ts.isImportDeclaration(statement)) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      const origin = resolveModule(file, statement.moduleSpecifier.text);
      if (origin === moduleName(file)) continue;
      for (const part of bindings.elements) {
        if (locals.has(part.name.text))
          imported.add(origin + "#" + (part.propertyName ?? part.name).text);
      }
    }
  }
  return imported;
}

function exceptions(file, reason, symbols) {
  return symbols.map((name) => [file + "#" + name, reason]);
}
const exportExceptions = new Map([
  ...exceptions(
    "packages/app/src/components/context-window-meter.tsx",
    "module implementation and its public types",
    ["ContextWindowMeterView"],
  ),
  ...exceptions(
    "packages/app/src/desktop/updates/runtime-info.ts",
    "module implementation and its public types",
    ["resolveDesktopRuntimePresentation"],
  ),
  ...exceptions("packages/client/src/file-download.ts", "SDK public signature", ["DownloadSink"]),
  ...exceptions("packages/client/src/index.ts", "SDK public signature", ["AgentUnarchiveResult"]),
  ...exceptions(
    "packages/protocol/src/messages.ts",
    "protocol schema, inferred type or SDK constant",
    [
      "AgentOptionStatusSchema",
      "FileDownloadRequestSchema",
      "FileDownloadAckRequestSchema",
      "FileDownloadCancelRequestSchema",
      "FileDownloadResponseSchema",
      "FileDownloadAckResponseSchema",
      "FileDownloadCancelResponseSchema",
      "FileDownloadRequest",
      "FileDownloadAckRequest",
      "FileDownloadCancelRequest",
    ],
  ),
  ...exceptions(
    "packages/server/src/server/agent/providers/codex/context-window.ts",
    "module implementation and its public types",
    ["PersistedContextWindow"],
  ),
  ...exceptions(
    "packages/server/src/server/agent/providers/cursor-acp-agent.ts",
    "module implementation and its public types",
    ["CURSOR_CONTEXT_FEATURE_OPTION", "resolveCursorModelConfigOptions"],
  ),
  ...exceptions(
    "packages/server/src/server/schedule/log-projection.ts",
    "module implementation and its public types",
    [
      "SCHEDULE_LOG_LIST_PREVIEW_CHARS",
      "SCHEDULE_LOG_DETAIL_CHARS",
      "ScheduleInspectPayload",
      "ScheduleLogsPayload",
      "ProjectScheduleLogsInput",
    ],
  ),
]);
// Each entry names the missing side. The other side must still be present.
const fieldExceptions = new Map([
  [
    "FileDownloadTokenResponseSchema.revision#client",
    "optional SDK token metadata, the App uses the opaque token",
  ],
  ...["Ack", "Cancel"].flatMap((action) =>
    ["type", "payload", "requestId", "error"].map((field) => [
      "FileDownload" + action + "ResponseSchema." + field + "#client",
      "fire-and-forget flow control. Only the main download response settles the receiver",
    ]),
  ),
  ["AgentOptionStatusSchema.appliedValue#client", "write-only metadata for SDK consumers"],
  ["AgentOptionStatusSchema.observedWindow#client", "write-only context telemetry"],
]);

export function verifyPrivateDelta(cwd, read) {
  const ts = createRequire(import.meta.url)("typescript");
  const changed = names(
    cwd,
    "diff",
    "--no-renames",
    "--diff-filter=AM",
    "--name-only",
    "-z",
    officialPersonalBase,
    "--",
    "packages",
  );
  const added = names(cwd, "ls-files", "--others", "--exclude-standard", "-z", "--", "packages");
  const files = [...new Set([...changed, ...added])];
  const before = baselineSources(cwd, files);
  const symbols = [];
  const fields = new Set();
  for (const [i, file] of files.entries()) {
    const old = declarations(ts, file, before[i]),
      current = declarations(ts, file, read(file));
    for (const name of current.api) if (!old.api.has(name)) symbols.push({ file, name });
    for (const key of current.fields) if (!old.fields.has(key)) fields.add(key);
  }
  const productionFiles = names(
    cwd,
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    "packages",
  );
  const imported = references(ts, productionFiles, read, symbols);
  const routes = protocolRoutes(ts, read);
  const errors = [];
  for (const { file, name } of symbols) {
    const key = file + "#" + name;
    if (!imported.has(moduleName(file) + "#" + name) && !exportExceptions.has(key))
      errors.push("Unused private export: " + key);
  }
  for (const key of fields) {
    for (const side of ["server", "client"]) {
      if (!fieldExceptions.has(key + "#" + side) && !routes.get(key + "#" + side)?.())
        errors.push("Unpaired field: " + key + "#" + side);
    }
  }
  assert.equal(errors.length, 0, errors.join("\n"));
}
