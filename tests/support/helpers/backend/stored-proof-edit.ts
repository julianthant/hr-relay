import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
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

export function shiftAuditedVersion(raw: DatabaseSync, commandId: string, by: 1 | -1) {
  editStoredProof(raw, "command_audits_immutable",
    "UPDATE command_audits SET payload_json=json_set(payload_json,'$.versionChanges[0].before',json_extract(payload_json,'$.versionChanges[0].before')+CAST(? AS INTEGER)) WHERE command_id=?",
    [String(by), commandId]);
}

export function shiftOpenAudit(Database: typeof DatabaseSync, { database, profile }: { database: AuthorityDatabase; profile: { path: string } }, commandId: string) {
  const exec = vi.spyOn(Database.prototype, "exec");
  try {
    assert.equal(database.authority.runs.listPage({ offset: 0, limit: 1 }).length, 1);
    const connection = exec.mock.contexts.find((db): db is DatabaseSync => db instanceof Database && db.location() === profile.path);
    assert.ok(connection);
    shiftAuditedVersion(connection, commandId, -1);
  } finally {
    exec.mockRestore();
  }
}
