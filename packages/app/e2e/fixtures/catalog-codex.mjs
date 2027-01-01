import readline from "node:readline";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const fast = { id: "priority", name: "Fast", description: "Faster processing, increased usage" };
const ultra = {
  id: "ultrafast",
  name: "Ultrafast",
  description: "Lowest latency, increased usage",
};
const models = [
  { id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", isDefault: true, serviceTiers: [fast, ultra] },
  { id: "gpt-6-sol", displayName: "GPT-6 Sol", serviceTiers: [fast] },
].map((model) =>
  Object.assign(model, {
    model: model.id,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
  }),
);

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}
function fixtureReply(params) {
  if (process.env.PASEO_ANDROID_MATH_QA !== "1") return "Ready to work on this project.";
  const pending = JSON.stringify(params.input).match(/plain QA_PENDING_([a-f0-9]{32})/);
  if (pending) return "QA_PENDING_REPLY_" + pending[1];
  if (JSON.stringify(params.input).includes("plain"))
    return "Plain QA ready. No formula in this reply.";
  const numerator = Array.from({ length: 24 }, (_, i) => `a_{${i + 1}}`).join("+");
  return [
    "Math QA ready.",
    ...Array.from({ length: 24 }, (_, i) => `Earlier QA line ${i + 1}.`),
    "Short formula $x^2$ inside prose.",
    `$$\\sum_{k=1}^{100}\\frac{${numerator}}{1+k^2}=A+B+C+D+E+F+G+H+I+J+K+L+M+N$$`,
    ...Array.from({ length: 3 }, (_, i) => `Scroll QA line ${i + 1}.`),
    "Math QA marker.",
  ].join("\n\n");
}

function respond(method, params) {
  switch (method) {
    case "initialize":
      return { userAgent: "codex/0.159.0" };
    case "model/list":
      return { data: models };
    case "config/read":
      return { config: { model: models[0].id, model_reasoning_effort: "medium" } };
    case "collaborationMode/list":
      return { data: [] };
    case "skills/list":
      return { data: [] };
    case "thread/list":
    case "thread/loaded/list":
      return { data: [] };
    case "thread/start":
      return { thread: { id: randomUUID() }, model: params.model };
    case "thread/resume":
      return { thread: { id: params.threadId } };
    case "thread/read":
      return { thread: { id: params.threadId, turns: [] } };
    case "turn/start": {
      const turnId = randomUUID();
      const streaming =
        process.env.PASEO_CATALOG_REPLY_FILE &&
        JSON.stringify(params.input).includes("T005_STREAM");
      if (streaming) {
        const itemId = randomUUID();
        const chunks = [
          "T005 live first paragraph.\n\nIncomplete inline $\\frac{1",
          "}{2}$ finishes here.\n\n\\[\n\\begin{aligned}\na&=1\\\\\n\n",
          "b&=2\n\\end{aligned}\n\\]\n\nT005 live final paragraph.",
        ];
        send({
          method: "turn/started",
          params: { threadId: params.threadId, turn: { id: turnId } },
        });
        send({
          method: "item/started",
          params: {
            threadId: params.threadId,
            turnId,
            item: { id: itemId, type: "agentMessage", text: "" },
          },
        });
        chunks.forEach((delta, index) =>
          setTimeout(
            () =>
              send({
                method: "item/agentMessage/delta",
                params: { threadId: params.threadId, turnId, itemId, delta },
              }),
            300 + index * 6000,
          ),
        );
        setTimeout(() => {
          send({
            method: "item/completed",
            params: {
              threadId: params.threadId,
              turnId,
              item: { id: itemId, type: "agentMessage", text: chunks.join("") },
            },
          });
          send({
            method: "turn/completed",
            params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } },
          });
        }, 18300);
        return { turn: { id: turnId } };
      }
      setTimeout(() => {
        send({
          method: "turn/started",
          params: { threadId: params.threadId, turn: { id: turnId } },
        });
        send({
          method: "item/completed",
          params: {
            threadId: params.threadId,
            turnId,
            item: {
              id: randomUUID(),
              type: "agentMessage",
              text: process.env.PASEO_CATALOG_REPLY_FILE
                ? readFileSync(process.env.PASEO_CATALOG_REPLY_FILE, "utf8")
                : fixtureReply(params),
            },
          },
        });
        send({
          method: "turn/completed",
          params: { threadId: params.threadId, turn: { id: turnId, status: "completed" } },
        });
      }, 50);
      return { turn: { id: turnId } };
    }
    default:
      throw new Error(`Unsupported Codex fixture request: ${method}`);
  }
}

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.159.0");
} else {
  readline.createInterface({ input: process.stdin }).on("line", (line) => {
    const request = JSON.parse(line);
    if (request.id === undefined) return;
    try {
      send({ id: request.id, result: respond(request.method, request.params ?? {}) });
    } catch (error) {
      send({ id: request.id, error: { code: -32601, message: error.message } });
    }
  });
}
