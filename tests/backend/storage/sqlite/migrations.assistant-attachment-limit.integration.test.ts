import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, SQLITE_MIGRATIONS } from "../../../../src/backend/storage/sqlite/migrations.js";
import { aggregateAssistantUsage } from "../../../../src/models/dashboard/assistant-usage.js";
import { removeChatIncarnations } from "../../../support/fixtures/storage/historical-recent-schema.js";
import { assistantM1HistoryFixture } from "../../../support/helpers/assistant-m1-history-fixture.js";
import { storageRecoveryFixture } from "../../../support/helpers/integration/storage-recovery-fixture.js";

it("upgrades an existing chat to ten attachments and retains its earlier files and their custody", async () => {
  const f = await storageRecoveryFixture(7), now = f.clock.now().toISOString();
  const profileId = f.admission.profileBinding.profileId;
  const previousVersion = 51;
  const stage = (storage: ReturnType<typeof assistantM1HistoryFixture>, conversationId: string, count: number) =>
    Array.from({ length: count }, (_, index) => storage.history.stage({ id: randomUUID(), conversationId, now,
      mediaType: "text/plain", name: `fixture-${String(index + 1)}.txt`, bytes: new Uint8Array([65 + index]) }).id);
  const open = () => new DatabaseSync(f.path, { enableForeignKeyConstraints: true });
  try {
    const before = open();
    let saved: { chat: string; message: string; attachments: ReturnType<ReturnType<typeof assistantM1HistoryFixture>["history"]["turnAttachments"]> };
    try {
      for (const statement of SQLITE_MIGRATIONS
        .filter(migration => migration.version > 7 && migration.version <= previousVersion)
        .flatMap(migration => migration.statements)) {
        before.exec(statement);
      }
      before.prepare("UPDATE database_states SET schema_version=?").run(previousVersion);
      before.exec(`PRAGMA user_version=${String(previousVersion)}`);
      const storage = assistantM1HistoryFixture({ now, acceptedAt: now, profileId }, before), chat = storage.create();
      const input = storage.input(chat), files = stage(storage, chat, 5);
      assert.throws(() => storage.history.accept({ ...input, attachments: files }), /CHECK constraint failed/u);
      const turn = storage.history.accept({ ...input, attachments: files.slice(0, 4) });
      assert.ok(storage.history.settle(turn, { delivery: "answered", usage: aggregateAssistantUsage([]) }, now));
      saved = { chat, message: input.messageId, attachments: storage.history.turnAttachments(input.messageId, now) };
      assert.equal(saved.attachments.length, 4);
      removeChatIncarnations(before);
    } finally { before.close(); }

    assert.equal((await f.run()).state, "upgraded");
    const after = open();
    try {
      assert.equal(after.prepare("PRAGMA user_version").get()?.user_version, CURRENT_AUTHORITY_SCHEMA_VERSION);
      assert.equal(SQLITE_MIGRATIONS.at(-1)?.version, CURRENT_AUTHORITY_SCHEMA_VERSION);
      assert.ok(after.prepare("SELECT 1 FROM pragma_table_info('assistant_chain_steps') WHERE name='operation_json'").get());
      const storage = assistantM1HistoryFixture({ now, acceptedAt: now, profileId }, after);
      assert.deepEqual(storage.history.turnAttachments(saved.message, now), saved.attachments);
      assert.throws(() => after.prepare("UPDATE assistant_attachments SET ordinal=10 WHERE id=?").run(saved.attachments[0]?.id ?? ""),
        /assistant-attachment-immutable/u);
      const input = storage.input(saved.chat), files = stage(storage, saved.chat, 11);
      assert.throws(() => storage.history.accept({ ...input, attachments: files }), /CHECK constraint failed/u);
      const selected = files.slice(0, 10);
      storage.history.accept({ ...input, attachments: selected });
      assert.deepEqual(storage.history.turnAttachments(input.messageId, now).map(({ id, ordinal }) => [id, ordinal]),
        selected.map((id, index) => [id, index + 1]));
      assert.deepEqual(after.prepare("PRAGMA foreign_key_check").all(), []);
    } finally { after.close(); }
  } finally { await f.dispose(); }
});
