import assert from "node:assert/strict";
import { it } from "vitest";
import { createIntakeCommandResultQuery } from "../../../../src/backend/runs/queries/intake-command-result.js";
import { sourceColumnId } from "../../../../src/models/intake/mapping.js";
import { CommandResultSchema } from "../../../../src/rules/commands/commands.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { intakeSurfaces, uploadRoster } from "../../../support/helpers/backend/intake-service-surface.js";

const surface = intakeSurfaces();

it.each([
  { scenario: "new correction with an absent column", missingColumn: true, noOp: false },
  { scenario: "identical correction with an absent column", missingColumn: true, noOp: true },
  { scenario: "new correction with a mismatched canonical field", missingColumn: false, noOp: false },
  { scenario: "identical correction with a mismatched canonical field", missingColumn: false, noOp: true },
])("refuses a $scenario at the evaluated revision", async ({ missingColumn, noOp }) => {
  const { intake, database, send } = await surface();
  const { session } = await uploadRoster(intake);
  const { intakeSessionId, expectedVersion, headerFingerprint, columns } = session;
  const field = "emplId";
  assert.equal((await send(intakeSessionId, expectedVersion, "confirm-intake-mapping", {
    targetFieldId: field, sourceColumnId: columns[0].sourceColumnId, headerFingerprint,
  })).state, "applied");
  const submitted = database.authority.intakeSessions.get(intakeSessionId);
  assert.ok(submitted);
  const binding = submitted.bindings[0];
  const payload = { sourceRow: 1, field, correctedValue: "10456799" };
  const evaluated = database.withAuthorityTransaction(({ intakeSessions }) => intakeSessions.update({
    ...submitted,
    version: submitted.version + 1,
    bindings: [missingColumn ? { ...binding, sourceColumnId: sourceColumnId("Absent header", 1) }
      : { ...binding, canonicalFieldId: "department" }],
    corrections: noOp ? [{ ...payload, correctedAt: NOW }] : [],
  }));
  assert.deepEqual(database.authority.intakeSessions.get(intakeSessionId), evaluated);

  const result = CommandResultSchema.parse(await send(intakeSessionId, submitted.version, "correct-intake-row", payload));
  assert.equal(result.state, "rejected");
  assert.equal(result.code, "invalid-state");
  assert.deepEqual(database.authority.intakeSessions.get(intakeSessionId), evaluated);
  assert.deepEqual(database.authority.commandAudits.findByCommand(result.commandId)?.versionChanges, []);

  assert.equal((await send(intakeSessionId, evaluated.version, "inspect-intake", { headerRowIndex: 0 })).state, "applied");
  assert.deepEqual(database.authority.intakeSessions.get(intakeSessionId)?.bindings, []);
  assert.deepEqual(createIntakeCommandResultQuery(database)(intakeSessionId, result.commandId), {
    state: "recorded",
    request: database.authority.commands.get(result.commandId),
    result,
    appliedVersion: null,
  });
});
