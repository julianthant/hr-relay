import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "vitest";
import { createIntakeCommandResultQuery } from "../../../../src/backend/runs/queries/intake-command-result.js";
import { CommandResultSchema, IntakeCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { UUID_1 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { commandId, intakeSurfaces, uploadRoster } from "../../../support/helpers/backend/intake-service-surface.js";
import { foundationFixture } from "../../../support/helpers/database-foundation/fixtures.js";

const surface = intakeSurfaces();

it("keeps an admitted request UNKNOWN without a recorded audit and withholds another actor's request", async () => {
  const f = await foundationFixture();
  try {
    const query = createIntakeCommandResultQuery(f.db);
    for (const actor of ["local-operator", "other-actor"]) {
      const request = IntakeCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: actor,
        source: "dashboard", family: "intake", type: "validate-intake", target: { intakeSessionId: randomUUID(), expectedVersion: 1 } });
      f.db.authority.commands.insert(request);
      const generation = f.db.getMeta().authorityGeneration;
      assert.deepEqual(query(request.target.intakeSessionId, request.commandId), { state: "unavailable" });
      assert.equal(f.db.getMeta().authorityGeneration, generation);
      assert.equal(f.db.authority.commandAudits.findByCommand(request.commandId), undefined);
      const result = { state: "rejected", commandId: request.commandId, code: "policy-refused", message: "Fixture refusal" };
      f.db.authority.commandAudits.insert({ auditId: randomUUID(), request, result, completedAt: f.clock.now().toISOString(), versionChanges: [], affectedDependencyIds: [] });
      const settledGeneration = f.db.getMeta().authorityGeneration;
      assert.deepEqual(query(request.target.intakeSessionId, request.commandId), actor === "local-operator"
        ? { state: "recorded", request, result } : { state: "unavailable" });
      assert.equal(f.db.getMeta().authorityGeneration, settledGeneration);
    }
  } finally { await f.dispose(); }
});

describe("intake command readback", () => {
  it("reads only the actual recorded intake request and result for its exact session without effects", async () => {
    const h = await surface(), id = (await uploadRoster(h.intake)).session.intakeSessionId;
    const outcome = CommandResultSchema.parse(await h.send(id, 1, "inspect-intake", { sheet: "default", headerRowIndex: 1 }));
    const query = createIntakeCommandResultQuery(h.database);
    const generation = h.database.getMeta().authorityGeneration;
    const readback = query(id, outcome.commandId); assert.equal(readback.state, "recorded");
    if (readback.state !== "recorded") throw new Error("missing recorded command");
    assert.deepEqual(readback.result, outcome);
    assert.deepEqual(readback.request, h.database.authority.commands.get(outcome.commandId));
    assert.deepEqual(query(commandId(), outcome.commandId), { state: "unavailable" });
    assert.deepEqual(query(id, commandId()), { state: "unavailable" });
    assert.deepEqual(query(id, UUID_1), { state: "unavailable" });
    assert.equal(h.database.getMeta().authorityGeneration, generation);
  });
});
