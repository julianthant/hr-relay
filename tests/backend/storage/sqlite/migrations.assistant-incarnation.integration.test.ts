import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { z } from "zod";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { upgradeProfileAtStartup } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { inspectNativeAuthority } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { verifyBackupManifestAtPath } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/backend/storage/sqlite/migrations.js";
import { ASSISTANT_CHAT_TTL_MS } from "../../../../src/models/dashboard/assistant.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { restoreSchema65AssistantChats } from "../../../support/fixtures/storage/historical-recent-schema.js";
import {
  boundProfileCredentials, createBoundProfileFixture, prepareUnenrolledPredecessor, type BoundProfileStorageFixture,
} from "../../../support/helpers/admission-fixture.js";
import { historyEditToken } from "../../../support/helpers/assistant-m1-history-fixture.js";

const INVALID_CHAT = /authority table assistant_conversations failed native record validation/u;
const backupDirectory = (profile: BoundProfileStorageFixture) => join(profile.stateRoot, "backups", "authority");
const openOptions = (profile: BoundProfileStorageFixture) =>
  ({ path: profile.path, busyTimeoutMs: 250, migrationOwner: "assistant-incarnation-upgrade" });
const upgrade = (profile: BoundProfileStorageFixture, profileId: string) =>
  upgradeProfileAtStartup(profileBrowserClosure, profile.machine, profileId, { hostFacts: { primaryDisplay: null }, clock: systemClock });

const storedRows = (database: DatabaseSync) => ({
  chats: database.prepare("SELECT * FROM assistant_conversations ORDER BY id").all(),
  messages: database.prepare("SELECT * FROM assistant_messages ORDER BY id").all(),
});
const rowsWithoutIncarnation = (database: DatabaseSync) => ({
  chats: database.prepare(`SELECT id,profile_id,revision,selected_at,json_remove(payload_json,'$.incarnation') AS payload_json,
    draft,composer,import_total,import_notice,created_at,expires_at FROM assistant_conversations ORDER BY id`).all(),
  messages: database.prepare("SELECT * FROM assistant_messages ORDER BY id").all(),
});
const incarnations = (database: DatabaseSync) => new Map(z.array(z.strictObject({ id: z.uuid(), incarnation: z.uuidv4() }))
  .parse(database.prepare("SELECT id,payload_json->>'$.incarnation' AS incarnation FROM assistant_conversations").all())
  .map(chat => [chat.id, chat.incarnation]));

function seedSchema65Chats(profile: BoundProfileStorageFixture) {
  const profileId = profile.admission.profileBinding.profileId;
  const instant = systemClock.now(), now = instant.toISOString();
  const past = new Date(instant.getTime() - ASSISTANT_CHAT_TTL_MS - 86_400_000).toISOString();
  const expired = randomUUID(), titleOnly = randomUUID(), queued = randomUUID(), drafted = randomUUID(), imported = randomUUID();
  const messageId = randomUUID();
  const fresh = AuthorityDatabase.open(profile.admission, openOptions(profile),
    { clock: systemClock, credentials: boundProfileCredentials(profile.admission) });
  try {
    fresh.bindAssistantEpoch(() => 1);
    const history = fresh.authority.assistantHistory;
    history.apply({ operation: "create", conversationId: expired, title: "Chat" }, past);
    for (const conversationId of [titleOnly, queued, drafted]) history.apply({ operation: "create", conversationId, title: "Chat" }, now);
    assert.equal(history.changeQueue({ operation: "enqueue", expectedQueueRevision: 0,
      request: { conversationId: queued, expectedRevision: 1, messageId, message: "Queued question" } }, now, { slug: "gpt-6.1-sol", effort: "medium" }), true);
    history.apply({ operation: "draft", conversationId: drafted, draft: "Unsent draft", composer: "Typing" }, now);
    history.apply({ operation: "import", conversationId: imported, title: "Chat", draft: "", composer: "", notice: null,
      start: 1, total: 1, messages: [{ messageId: randomUUID(), role: "assistant", text: "Imported answer" }] }, now);
  } finally { fresh.close(); }
  prepareUnenrolledPredecessor(profile.machine, profileId);
  profile.admission.release();
  using raw = new DatabaseSync(profile.path);
  restoreSchema65AssistantChats(raw);
  const inspection = inspectNativeAuthority(raw, 65), rows = storedRows(raw);
  assert.equal(rows.chats.length, 5);
  assert.equal(rows.messages.length, 1);
  return { profileId, now, queued, drafted, messageId, inspection, rows };
}

function assertCurrentSchemaRequiresIncarnation(path: string, chat: string) {
  using raw = new DatabaseSync(path);
  const stored = z.object({ payload_json: z.string() }).parse(raw.prepare("SELECT payload_json FROM assistant_conversations WHERE id=?").get(chat)).payload_json;
  const write = raw.prepare("UPDATE assistant_conversations SET payload_json=? WHERE id=?");
  for (const incarnation of [undefined, null, "not-a-uuid"]) {
    write.run(JSON.stringify({ ...z.looseObject({}).parse(JSON.parse(stored)), incarnation }), chat);
    assert.throws(() => inspectNativeAuthority(raw), INVALID_CHAT);
  }
  write.run(stored, chat);
  assert.equal(inspectNativeAuthority(raw).schemaVersion, CURRENT_AUTHORITY_SCHEMA_VERSION);
}

it("gives every schema-65 chat its own incarnation and keeps its queue, draft, messages and verified backup", async () => {
  const profile = await createBoundProfileFixture();
  try {
    const { profileId, now, queued, drafted, messageId, inspection, rows } = seedSchema65Chats(profile);
    assert.deepEqual(await upgrade(profile, profileId),
      { state: "upgraded", fromSchemaVersion: 65, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, credentials: "unchanged" });
    let assigned: ReturnType<typeof incarnations>;
    {
      using upgraded = new DatabaseSync(profile.path, { readOnly: true });
      assigned = incarnations(upgraded);
      assert.equal(new Set(assigned.values()).size, rows.chats.length);
      assert.deepEqual(rowsWithoutIncarnation(upgraded), rows);
    }

    const admission = profile.machine.profiles.admitProfile(profileId);
    try {
      const manifests = readdirSync(backupDirectory(profile)).filter(name => name.endsWith(".manifest.json"));
      assert.equal(manifests.length, 1);
      const backup = await verifyBackupManifestAtPath(admission, join(backupDirectory(profile), manifests[0]));
      assert.equal(backup.manifest.schemaVersion, 65);
      assert.equal(backup.manifest.authorityContentFingerprint, inspection.authorityContentFingerprint);
      {
        using saved = new DatabaseSync(backup.backupPath, { readOnly: true });
        assert.deepEqual(storedRows(saved), rows);
      }

      const reopened = AuthorityDatabase.open(admission, openOptions(profile),
        { clock: systemClock, credentials: createCredentialStore({ admission, stateRoot: profile.stateRoot }) });
      try {
        reopened.bindAssistantEpoch(() => 1);
        const history = reopened.authority.assistantHistory;
        assert.equal(history.conversation(drafted, now)?.draft, "Unsent draft");
        assert.equal(history.apply({ operation: "rename", conversationId: queued, expectedRevision: 1, title: "Renamed",
          expectedEditToken: historyEditToken(history, queued, now) }, now).state, "saved");
        assert.deepEqual(history.queueView(queued, now), { activeId: null, revision: 1, items: [{ messageId, message: "Queued question", attachments: [] }] });
      } finally { reopened.close(); }
    } finally { admission.release(); }
    {
      using renamed = new DatabaseSync(profile.path, { readOnly: true });
      assert.equal(incarnations(renamed).get(queued), assigned.get(queued));
    }
    assertCurrentSchemaRequiresIncarnation(profile.path, queued);
  } finally { await profile.close(); }
});

it.each([
  ["an untrusted incarnation", "$.incarnation", /incarnation/u],
  ["a queued turn from another chat", "$.turnQueue.items[0].request.conversationId", /assistant-turn-queue-membership-invalid/u],
] as const)("refuses to upgrade a schema-65 chat holding %s and leaves the store unchanged", async (_fault, path, reason) => {
  const profile = await createBoundProfileFixture();
  try {
    const { profileId, queued } = seedSchema65Chats(profile);
    let before: ReturnType<typeof storedRows>;
    {
      using raw = new DatabaseSync(profile.path);
      raw.prepare("UPDATE assistant_conversations SET payload_json=json_set(payload_json,?,?) WHERE id=?").run(path, randomUUID(), queued);
      before = storedRows(raw);
    }
    await assert.rejects(upgrade(profile, profileId), error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, INVALID_CHAT);
      assert.match(error.message, reason);
      return true;
    });
    using refused = new DatabaseSync(profile.path, { readOnly: true });
    assert.equal(refused.prepare("PRAGMA user_version").get()?.user_version, 65);
    assert.deepEqual(storedRows(refused), before);
    assert.equal(existsSync(backupDirectory(profile)) && readdirSync(backupDirectory(profile)).some(name => name.endsWith(".manifest.json")), false);
  } finally { await profile.close(); }
});
