export type CodexMcpElicitationPersistOption = "session" | "always";

export const CODEX_MCP_PERSIST_ACTIONS: ReadonlyArray<{
  option: CodexMcpElicitationPersistOption;
  id: string;
  label: string;
}> = [
  { option: "session", id: "mcp_persist_session", label: "Allow for this session" },
  { option: "always", id: "mcp_persist_always", label: "Always allow" },
];
