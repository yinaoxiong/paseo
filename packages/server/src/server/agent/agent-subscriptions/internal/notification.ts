import type { AgentPermissionRequest } from "../../agent-sdk-types.js";

export type SubscriptionNotificationReason =
  | "host removed"
  | "finished"
  | "errored"
  | "needs permission"
  | "was closed"
  | "was canceled"
  | "was archived"
  | "was deleted";

export const subscriptionNotificationEvents = {
  "host removed": "errored",
  finished: "finished",
  errored: "errored",
  "needs permission": "permission-required",
  "was closed": "closed",
  "was canceled": "errored",
  "was archived": "closed",
  "was deleted": "closed",
} as const;

const NOTIFICATION_MESSAGE_LIMIT = 4000;
const NOTIFICATION_MESSAGE_HEAD_LIMIT = 2000;
const NOTIFICATION_MESSAGE_TAIL_LIMIT =
  NOTIFICATION_MESSAGE_LIMIT - NOTIFICATION_MESSAGE_HEAD_LIMIT;
const NOTIFICATION_ERROR_LIMIT = 2000;

function sliceHeadSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  if (end > 0) {
    const lastCode = text.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  return text.slice(0, end);
}

function sliceTailSafe(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let start = text.length - maxChars;
  if (start < text.length) {
    const firstCode = text.charCodeAt(start);
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
      start += 1;
    }
  }
  return text.slice(start);
}

interface SubscriptionNotificationBodyInput {
  targetAgentId: string;
  serverId?: string;
  title: string;
  reason: SubscriptionNotificationReason;
  lastAssistantMessage: string | null;
  error?: string | null;
  permissionRequest?: AgentPermissionRequest;
  /** Set when a queued prompt was dropped before delivery because the target was archived or deleted. */
  undeliveredMessageId?: string;
}

function formatUndeliveredNotificationBody(
  params: SubscriptionNotificationBodyInput & {
    undeliveredMessageId: string;
    reason: "was archived" | "was deleted";
  },
): string {
  const label =
    params.title && params.title !== params.targetAgentId
      ? `${params.targetAgentId} (${params.title})`
      : params.targetAgentId;
  const sections = [
    `Agent ${label} ${params.reason} before your queued message (${params.undeliveredMessageId}) was delivered.`,
  ];
  if (params.serverId) sections.push(`Server: ${params.serverId}`);
  return sections.join("\n\n");
}

export function formatSubscriptionNotificationBody(
  params: SubscriptionNotificationBodyInput,
): string {
  if (
    params.undeliveredMessageId &&
    (params.reason === "was archived" || params.reason === "was deleted")
  ) {
    return formatUndeliveredNotificationBody({
      ...params,
      undeliveredMessageId: params.undeliveredMessageId,
      reason: params.reason,
    });
  }

  if (params.reason === "host removed") {
    return (
      `Host ${params.serverId} was removed.\n\n` +
      `Status of agent ${params.targetAgentId} (${params.title}) is unknown.\n\n` +
      `Server: ${params.serverId}\n\n` +
      "Your subscription to this agent has been removed."
    );
  }

  const statusLine = `Agent ${params.targetAgentId} (${params.title}) ${params.reason}.`;
  const sections = [statusLine];
  if (params.serverId) sections.push(`Server: ${params.serverId}`);

  if ((params.reason === "errored" || params.reason === "was canceled") && params.error?.trim()) {
    let errorDetail = params.error.trim();
    if (errorDetail.length > NOTIFICATION_ERROR_LIMIT) {
      const omitted = errorDetail.length - NOTIFICATION_ERROR_LIMIT;
      errorDetail = `${errorDetail.slice(0, NOTIFICATION_ERROR_LIMIT)}\n[truncated ${omitted} chars]`;
    }
    sections.push(`Error: ${errorDetail}`);
  }

  if (params.reason === "was archived" || params.reason === "was deleted") {
    sections.push("Your subscription to this agent has been removed.");
  }

  if (params.reason === "needs permission" && params.permissionRequest) {
    sections.push(
      "Respond with `respond_to_permission` using the `agentId` and `requestId` below.",
      `<permission-request>\n${JSON.stringify(
        {
          agentId: params.targetAgentId,
          ...(params.serverId ? { serverId: params.serverId } : {}),
          requestId: params.permissionRequest.id,
          request: params.permissionRequest,
        },
        null,
        2,
      )}\n</permission-request>`,
    );
  }

  let lastAssistantMessage = params.lastAssistantMessage?.trim();
  if (lastAssistantMessage) {
    if (lastAssistantMessage.length > NOTIFICATION_MESSAGE_LIMIT) {
      const head = sliceHeadSafe(lastAssistantMessage, NOTIFICATION_MESSAGE_HEAD_LIMIT);
      const tail = sliceTailSafe(lastAssistantMessage, NOTIFICATION_MESSAGE_TAIL_LIMIT);
      const omitted = lastAssistantMessage.length - head.length - tail.length;
      lastAssistantMessage = `${head}\n[truncated ${omitted} chars; use get_agent_activity with finalMessageOnly=true for the full response]\n${tail}`;
    }
    sections.push(`<agent-response>\n${lastAssistantMessage}\n</agent-response>`);
  }

  return sections.join("\n\n");
}
