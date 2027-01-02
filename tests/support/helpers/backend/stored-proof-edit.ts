import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { vi } from "vitest";
import type { AuthorityDatabase } from "../synthetic-storage-admission.js";

export function editStoredProof(raw: DatabaseSync, trigger: string | undefined, sql: string, values: string[]) {
  raw.exec("BEGIN IMMEDIATE");
  const guard = trigger === undefined ? undefined : raw.prepare("SELECT sql FROM sqlite_schema WHERE name=?").get(trigger)?.sql;
  if (trigger !== undefined) raw.exec(`DROP TRIGGER ${trigger}`);
  assert.equal(raw.prepare(sql).run(...values).changes, 1);
  if (trigger !== undefined) {
    assert.ok(typeof guard === "string");
    raw.exec(guard);
  }
  raw.exec("COMMIT");
}

export function withDamagedSave(raw: DatabaseSync, id: string, status: string, check: () => void) {
  const row = raw.prepare("SELECT run_id, status, payload_json FROM write_intents WHERE id=?").get(id);
  assert.ok(row && typeof row.run_id === "string" && typeof row.status === "string" && typeof row.payload_json === "string");
  if (status === "owner") assert.equal(raw.prepare("UPDATE write_intents SET run_id=NULL WHERE id=?").run(id).changes, 1);
  else assert.equal(raw.prepare("UPDATE write_intents SET status=?, payload_json='{}' WHERE id=?").run(status, id).changes, 1);
  try {
    check();
  } finally {
    editStoredProof(raw, "write_intents_no_retry", "UPDATE write_intents SET run_id=?, status=?, payload_json=? WHERE id=?",
      [row.run_id, row.status, row.payload_json, id]);
  }
}

export function shiftAuditedVersion(raw: DatabaseSync, commandId: string, by: 1 | -1) {
  editStoredProof(raw, "command_audits_immutable",
    "UPDATE command_audits SET payload_json=json_set(payload_json,'$.versionChanges[0].before',json_extract(payload_json,'$.versionChanges[0].before')+CAST(? AS INTEGER)) WHERE command_id=?",
    [String(by), commandId]);
}

type OpenStore = { database: AuthorityDatabase; profile: { path: string } };

export function editOpenStore(Database: typeof DatabaseSync, { database, profile }: OpenStore, edit: (raw: DatabaseSync) => void) {
  const exec = vi.spyOn(Database.prototype, "exec");
  try {
    assert.equal(database.authority.runs.listPage({ offset: 0, limit: 1 }).length, 1);
    const connection = exec.mock.contexts.find((db): db is DatabaseSync => db instanceof Database && db.location() === profile.path);
    assert.ok(connection);
    edit(connection);
  } finally {
    exec.mockRestore();
  }
}

export function damageQueuedAnswer(Database: typeof DatabaseSync, store: OpenStore, writeIntentId: string, damage: "newer attempt" | "unsettled transition") {
  const { writeIntents, writeAttempts, commandAudits, lifecycleJournal, evidenceReceipts } = store.database.authority;
  const intent = writeIntents.get(writeIntentId);
  assert.ok(intent?.status === "parked" && intent.recheck);
  const { commandId } = intent.recheck;
  const transition = lifecycleCommandId("write-recheck", commandId);
  editOpenStore(Database, store, raw => {
    if (damage === "unsettled transition") {
      editStoredProof(raw, undefined, "UPDATE commands SET state='admitted', outcome_json=NULL WHERE id=? AND state='succeeded'", [transition]);
      return;
    }
    const id = randomUUID();
    editStoredProof(raw, undefined, `INSERT INTO write_attempts (id, intent_id, generation, run_id, payload_json, created_at)
      SELECT ?, intent_id, generation+1, run_id, json_set(payload_json,'$.writeAttemptId',?,'$.generation',generation+1), created_at
      FROM write_attempts WHERE id=?`, [id, id, intent.currentAttemptId]);
  });
  const evidence = () => ({
    intent: writeIntents.get(writeIntentId), attempts: writeAttempts.listByIntent(writeIntentId),
    answer: commandAudits.findByCommand(commandId), transition: lifecycleJournal.findAuditByCommand(transition),
    receipt: evidenceReceipts.findByRun(intent.runId),
  });
  const before = evidence();
  assert.ok(before.answer && before.transition);
  assert.equal(before.attempts.length, damage === "newer attempt" ? 2 : 1);
  return () => assert.deepEqual(evidence(), before);
}
