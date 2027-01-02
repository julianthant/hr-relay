import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { AuthoritySchemaVersionError } from "../../../../src/backend/storage/sqlite/authority-errors.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { aggregateAssistantUsage } from "../../../../src/models/dashboard/assistant-usage.js";
import { removeChatIncarnations } from "../../../support/fixtures/storage/historical-recent-schema.js";
import { assistantM1HistoryFixture } from "../../../support/helpers/assistant-m1-history-fixture.js";
import { storageRecoveryFixture } from "../../../support/helpers/integration/storage-recovery-fixture.js";

it("preserves existing Assistant history through the stopped upgrade and fences the new queue format", async () => {
  const fixture = await storageRecoveryFixture(7), now = fixture.clock.now().toISOString();
  const profileId = fixture.admission.profileBinding.profileId;
  const predecessor = 55, current = CURRENT_AUTHORITY_SCHEMA_VERSION;
  const historyRows = (database: DatabaseSync) => ({
    chats: database.prepare(`SELECT id,profile_id,revision,selected_at,json_remove(payload_json,'$.incarnation') AS payload_json,
      draft,composer,import_total,import_notice,created_at,expires_at FROM assistant_conversations ORDER BY id`).all(),
    messages: database.prepare("SELECT * FROM assistant_messages ORDER BY ordinal").all(),
  });
  const open = () => new DatabaseSync(fixture.path, { enableForeignKeyConstraints: true });
  try {
    let chat: string, before: ReturnType<typeof historyRows>;
    {
      using database = open();
      for (const statement of SQLITE_MIGRATIONS
        .filter(migration => migration.version > 7 && migration.version <= predecessor)
        .flatMap(migration => migration.statements)) {
        database.exec(statement);
      }
      database.prepare("UPDATE database_states SET schema_version=?").run(predecessor);
      database.exec(`PRAGMA user_version=${String(predecessor)}`);
      const storage = assistantM1HistoryFixture({ now, acceptedAt: now, profileId }, database);
      chat = storage.create();
      const accepted = storage.history.accept(storage.input(chat, "Earlier question"));
      assert.ok(storage.history.settle(accepted, { delivery: "answered", usage: aggregateAssistantUsage([]),
        reply: { id: crypto.randomUUID(), kind: "answer", modelText: "Earlier answer",
          parts: [{ kind: "text", runs: [{ kind: "plain", text: "Earlier answer" }] }] } }, now));
      removeChatIncarnations(database);
      assert.equal(inspectNativeAuthority(database, predecessor).schemaVersion, predecessor);
      before = historyRows(database);
    }

    assert.deepEqual(await fixture.run(), { state: "upgraded", fromSchemaVersion: predecessor, toSchemaVersion: current, credentials: "unchanged" });
    using database = open();
    assert.equal(inspectNativeAuthority(database).schemaVersion, current);
    assert.deepEqual(historyRows(database), before);
    const storage = assistantM1HistoryFixture({ now, acceptedAt: now, profileId }, database);
    assert.deepEqual(storage.history.queueView(chat, now), { activeId: null, revision: 0, items: [] });
    const followup = storage.input(chat, "Follow-up");
    assert.equal(storage.history.changeQueue({ operation: "enqueue", expectedQueueRevision: 0, request: {
      conversationId: chat, expectedRevision: followup.expectedRevision, messageId: followup.messageId, message: followup.text,
    } }, now, { slug: "gpt-6.1-sol", effort: "medium" }), true);
    assert.deepEqual(storage.history.queueView(chat, now)?.items, [{ messageId: followup.messageId, message: followup.text, attachments: [] }]);
    assert.equal(inspectNativeAuthority(database).schemaVersion, current);
    assert.throws(() => inspectNativeAuthority(database, predecessor),
      error => error instanceof AuthoritySchemaVersionError && error.schemaVersion === current);
  } finally { await fixture.dispose(); }
});
