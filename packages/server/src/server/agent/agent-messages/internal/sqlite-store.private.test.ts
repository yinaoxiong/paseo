import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { createTempDir, removeTempDir } from "../../../../test-utils/temp-dir.js";
import { createTestLogger } from "../../../../test-utils/test-logger.js";
import {
  openDaemonDatabase,
  type DaemonDatabase,
  type SchemaModule,
} from "../../../database/index.js";
import { agentMessageQueueSchema, createSqliteAgentMessageQueueStore } from "./sqlite-store.js";

const legacySchema: SchemaModule = {
  name: agentMessageQueueSchema.name,
  migrations: [
    agentMessageQueueSchema.migrations[0]!,
    {
      up: (sql) =>
        sql.exec(
          "CREATE TABLE agent_message_queue_settled_notices (" +
            "recipient_id TEXT NOT NULL, id_json TEXT NOT NULL, fingerprint_json TEXT NOT NULL, " +
            "settlement TEXT NOT NULL CHECK (settlement IN ('delivered', 'withdrawn')), " +
            "PRIMARY KEY (recipient_id, id_json))",
        ),
    },
  ],
};

function inspectQueue(db: DaemonDatabase) {
  return db.read((sql) => ({
    version: sql.get<{ version: number }>(
      "SELECT version FROM schema_versions WHERE module = ?",
      agentMessageQueueSchema.name,
    )?.version,
    authors: sql
      .all<{ name: string }>("PRAGMA table_info(agent_message_queue_items)")
      .filter((column) => column.name === "author_json").length,
    notices: sql.all<{ settlement: string }>(
      "SELECT settlement FROM agent_message_queue_settled_notices",
    ),
  }));
}

test("repairs private 0.22.4 v2 once and preserves both queued messages and settled notices across restarts", async () => {
  const home = await createTempDir("paseo-private-queue-");
  const open = (schema: SchemaModule) =>
    openDaemonDatabase({
      path: join(home, "paseo.db"),
      modules: [schema],
      logger: createTestLogger(),
    });
  const old = { id: "old", recipientId: "agent", text: "pending", seq: 1 };
  const author = {
    accountId: "acct_one",
    label: "One",
    origin: { sessionId: "s1", transport: "direct" as const },
  };
  const enqueuedAt = "2026-12-01T00:00:00.000Z";
  const before = { version: 2, authors: 0, notices: [{ settlement: "delivered" }] };
  let db: DaemonDatabase | undefined;
  try {
    db = open(legacySchema);
    db.write((sql) => {
      sql.run("INSERT INTO agent_message_queue_recipients VALUES (?, 2)", old.recipientId);
      sql.run(
        "INSERT INTO agent_message_queue_settled_notices VALUES (?, ?, ?, 'delivered')",
        old.recipientId,
        JSON.stringify("settled"),
        JSON.stringify("fp"),
      );
      sql.run(
        "INSERT INTO agent_message_queue_items " +
          "(recipient_id, id_json, seq, enqueued_at, text_json, attachments_json, unarchive, clear_pending_permissions, held, state) " +
          "VALUES (?, ?, 1, ?, ?, '[]', 1, 0, 0, 'queued')",
        old.recipientId,
        JSON.stringify(old.id),
        enqueuedAt,
        JSON.stringify(old.text),
      );
    });
    expect(inspectQueue(db)).toEqual(before);
    db.close();
    db = open(agentMessageQueueSchema);
    expect(inspectQueue(db)).toEqual(before);
    const store = createSqliteAgentMessageQueueStore(db);
    expect(inspectQueue(db)).toEqual({ ...before, authors: 1 });
    expect(await store.listAll()).toMatchObject([old]);
    await store.enqueue({
      id: "new",
      recipientId: old.recipientId,
      enqueuedAt,
      text: "next",
      attachments: [],
      source: null,
      author,
      unarchive: true,
      clearPendingPermissions: false,
      urgency: null,
      held: false,
    });
    db.close();
    db = open(agentMessageQueueSchema);
    const write = vi.spyOn(db, "write");
    const reopened = createSqliteAgentMessageQueueStore(db);
    expect(write).not.toHaveBeenCalled();
    expect(inspectQueue(db)).toEqual({ ...before, authors: 1 });
    expect(await reopened.listAll()).toMatchObject([
      old,
      { id: "new", seq: 2, text: "next", author },
    ]);
  } finally {
    db?.close();
    await removeTempDir(home);
  }
});
