import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

type StoredProfile = Readonly<{ profile: Readonly<{ path: string }> }>;

export function editStoredProof({ profile }: StoredProfile, trigger: string | undefined, sql: string, values: string[]) {
  using raw = new DatabaseSync(profile.path);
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

export function shiftAuditedVersion(stored: StoredProfile, commandId: string, by: 1 | -1) {
  editStoredProof(stored, "command_audits_immutable",
    "UPDATE command_audits SET payload_json=json_set(payload_json,'$.versionChanges[0].before',json_extract(payload_json,'$.versionChanges[0].before')+CAST(? AS INTEGER)) WHERE command_id=?",
    [String(by), commandId]);
}
