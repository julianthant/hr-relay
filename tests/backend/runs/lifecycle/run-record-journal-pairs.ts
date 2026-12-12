import { stopSyntheticDatabaseWorkers, syntheticDatabasePath } from "../../../support/helpers/synthetic-database-admission.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import type { createRunRecordServiceTestWorld } from "../../../support/helpers/backend/run-record-service-world.js";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { CreateRunRequestSchema } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { retainedRunProtectedBindings, valueFreeProtectedData } from "../../../../src/models/write-safety/protected-input.js";
import { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../../src/rules/commands/commands.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { HASH_A, NOW, UUID_5 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { RunLifecycleOperationSchema as RunLifecycleCommandOperationSchema } from "../../../../src/models/run/lifecycle-command.js";

type Fixture = Awaited<ReturnType<ReturnType<typeof createRunRecordServiceTestWorld>["fixture"]>>;

export function lifecycleCommand(
  request: unknown,
  operation: z.input<typeof RunLifecycleCommandOperationSchema>,
  fence: z.input<typeof RunLifecycleCommandRecordSchema>["fence"] = { kind: "none" },
) {
  const commandId = z.object({ commandId: z.string() }).parse(request).commandId;
  const create = CreateRunRequestSchema.parse(request);
  const fingerprintInput = valueFreeProtectedData(create, retainedRunProtectedBindings({
    envelope: { workflow: create.workflow }, input: create.input,
  }));
  return RunLifecycleCommandRecordSchema.parse({
    kind: "run-lifecycle",
    commandId,
    operation,
    request: fingerprintInput,
    requestFingerprint: sha256Hex(
      `hrauto:run-lifecycle-command:v1\0${operation}\0${canonicalJsonStringify(fingerprintInput)}`,
    ),
    fence,
    recordedAt: NOW,
  });
}

export function assertAuditWithoutCommand(auditOnly: Fixture) {
  const auditOnlyRecord = lifecycleCommand(auditOnly.request, "create");
  const audit = RunLifecycleCommandAuditRecordSchema.parse({
    kind: "run-lifecycle",
    auditId: auditOnlyRecord.commandId,
    request: auditOnlyRecord,
    result: { kind: "run", runId: UUID_5, appliedVersion: 1 },
    completedAt: NOW,
  });
  const auditOnlySqlite = new DatabaseSync(join(auditOnly.root, "state.db"));
  try {
    auditOnlySqlite.exec("PRAGMA foreign_keys = OFF");
    auditOnlySqlite.prepare(`
      INSERT INTO command_audits (id, command_id, payload_json, created_at)
      VALUES (?, ?, ?, ?)
    `).run(audit.auditId, audit.request.commandId, canonicalJsonStringify(audit), audit.completedAt);
  } finally {
    auditOnlySqlite.close();
  }
  const auditOnlyGeneration = auditOnly.database.getMeta().authorityGeneration;
  assert.throws(() => auditOnly.service.create(auditOnly.request), /has an audit without its command/u);
  assert.equal(auditOnly.database.getMeta().authorityGeneration, auditOnlyGeneration);
  assert.throws(() => AuthorityDatabase.stopped.inspectExistingReadOnly(join(auditOnly.root, "state.db")), /^Error: authority database foreign-key validation failed for 1 row\(s\)$/u);
  const repair = new DatabaseSync(join(auditOnly.root, "state.db"));
  try {
    const trigger = repair.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='command_audits_retained'").get();
    assert.ok(trigger);
    repair.exec("BEGIN EXCLUSIVE; DROP TRIGGER command_audits_retained");
    assert.equal(repair.prepare("DELETE FROM command_audits WHERE id=? AND command_id=? AND payload_json=?")
      .run(audit.auditId, audit.request.commandId, canonicalJsonStringify(audit)).changes, 1);
    repair.exec(String(trigger.sql));
    repair.exec("COMMIT");
  } finally { repair.close(); }
  stopSyntheticDatabaseWorkers({ database: auditOnly.database, path: syntheticDatabasePath(auditOnly.database) });
}

export function assertMismatchedAudit(mismatched: Fixture) {
  const matchedCommand = lifecycleCommand(mismatched.request, "create");
  const mismatchedRequest = RunLifecycleCommandRecordSchema.parse({
    ...matchedCommand,
    operation: "claim-next",
    requestFingerprint: HASH_A,
  });
  const mismatchedGeneration = mismatched.database.getMeta().authorityGeneration;
  assert.throws(()=>mismatched.database.withAuthorityTransaction(({ lifecycleJournal }) => {
    lifecycleJournal.insertCommand(matchedCommand);
    lifecycleJournal.insertAudit({
      kind: "run-lifecycle",
      auditId: matchedCommand.commandId,
      request: mismatchedRequest,
      result: { kind: "run", runId: UUID_5, appliedVersion: 1 },
      completedAt: NOW,
    });
  }),/command-audit-request-mismatch/u);
  assert.equal(mismatched.database.authority.lifecycleJournal.getCommand(matchedCommand.commandId),undefined);
  assert.equal(mismatched.database.authority.lifecycleJournal.findAuditByCommand(matchedCommand.commandId),undefined);
  assert.equal(mismatched.database.getMeta().authorityGeneration, mismatchedGeneration);
}
