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
        ? { state: "recorded", request, result, appliedVersion: null } : { state: "unavailable" });
      assert.equal(f.db.getMeta().authorityGeneration, settledGeneration);
    }
  } finally { await f.dispose(); }
});

it("rejects a comparison conflict audit that records an effect on another target", async () => {
  const f = await foundationFixture();
  try {
    const requestedAt = f.clock.now().toISOString();
    const request = IntakeCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt, requestedBy: "local-operator",
      source: "dashboard", family: "intake", type: "inspect-intake", target: { intakeSessionId: randomUUID(), expectedVersion: 1 },
      payload: { comparisonManifestId: randomUUID() } });
    f.db.authority.commands.insert(request);
    f.db.authority.commandAudits.insert({ auditId: randomUUID(), request, completedAt: requestedAt, affectedDependencyIds: [],
      result: { state: "conflict", commandId: request.commandId, currentVersion: 2, message: "Fixture version conflict" },
      versionChanges: [{ target: { family: "run", runId: UUID_1 }, before: 1, after: 2 }] });
    const query = createIntakeCommandResultQuery(f.db);
    assert.throws(() => query(request.target.intakeSessionId, request.commandId), /intake-command-result-version-mismatch/u);
  } finally { await f.dispose(); }
});

it("requires an explicit comparison audit to evaluate the submitted revision", async () => {
  const f = await foundationFixture();
  try {
    const query = createIntakeCommandResultQuery(f.db);
    const requestedAt = f.clock.now().toISOString();
    const intakeSessionId = randomUUID();
    const target = { family: "intake" as const, intakeSessionId };
    for (const [before, after] of [[3, 4], [1, 2], [3, 3], [2, 3], [2, 2]] as const) {
      const request = IntakeCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt, requestedBy: "local-operator",
        source: "dashboard", family: "intake", type: "inspect-intake", target: { intakeSessionId, expectedVersion: 2 },
        payload: { comparisonManifestId: randomUUID() } });
      const result = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [target] });
      f.db.authority.commands.insert(request);
      f.db.authority.commandAudits.insert({ auditId: randomUUID(), request, result, completedAt: requestedAt,
        affectedDependencyIds: [], versionChanges: [{ target, before, after }] });
      const generation = f.db.getMeta().authorityGeneration;
      const read = () => query(intakeSessionId, request.commandId);
      if (before === 2) {
        const revision = before === after ? { appliedVersion: null, noOpVersion: after } : { appliedVersion: after };
        assert.deepEqual(read(), { state: "recorded", request, result, ...revision });
      } else {
        assert.throws(read, /intake-command-result-version-mismatch/u);
      }
      assert.equal(f.db.getMeta().authorityGeneration, generation);
    }
  } finally { await f.dispose(); }
});

it.each(["substituted", "missing", "duplicate"] as const)("rejects %s enqueue audit run targets with a valid Intake advance", async mode => {
  const f = await foundationFixture();
  try {
    const requestedAt = f.clock.now().toISOString();
    const intakeSessionId = randomUUID();
    const intake = { family: "intake" as const, intakeSessionId };
    const runs = [UUID_1, randomUUID()].map(runId => ({ family: "run" as const, runId }));
    const query = createIntakeCommandResultQuery(f.db);
    const contradicted = {
      substituted: [runs[0], { ...runs[1], runId: randomUUID() }],
      missing: [runs[0]],
      duplicate: [runs[0], runs[0]],
    }[mode];
    for (const [targets, matches] of [[contradicted, false], [[...runs].reverse(), true]] as const) {
      const request = IntakeCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt, requestedBy: "local-operator",
        source: "dashboard", family: "intake", type: "enqueue-intake-manifest", target: { intakeSessionId, expectedVersion: 2 },
        payload: { dryRun: true } });
      const result = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [intake, ...runs] });
      f.db.authority.commands.insert(request);
      f.db.authority.commandAudits.insert({ auditId: randomUUID(), request, result, completedAt: requestedAt, affectedDependencyIds: [],
        versionChanges: [{ target: intake, before: 2, after: 3 }, ...targets.map(target => ({ target, before: 0, after: 1 }))] });
      const generation = f.db.getMeta().authorityGeneration;
      const read = () => query(intakeSessionId, request.commandId);
      if (matches) {
        assert.deepEqual(read(), { state: "recorded", request, result, appliedVersion: 3 });
      } else {
        assert.throws(read, /intake-command-result-target-mismatch/u);
      }
      assert.equal(f.db.getMeta().authorityGeneration, generation);
    }
  } finally { await f.dispose(); }
});

it("rejects enqueue dependency effects with a valid Intake advance and exact run membership", async () => {
  const f = await foundationFixture();
  try {
    const requestedAt = f.clock.now().toISOString();
    const intakeSessionId = randomUUID();
    const intake = { family: "intake" as const, intakeSessionId };
    const run = { family: "run" as const, runId: UUID_1 };
    const request = IntakeCommandRequestSchema.parse({ commandId: randomUUID(), requestedAt, requestedBy: "local-operator",
      source: "dashboard", family: "intake", type: "enqueue-intake-manifest", target: { intakeSessionId, expectedVersion: 2 },
      payload: { dryRun: true } });
    const result = CommandResultSchema.parse({ state: "applied", commandId: request.commandId, affectedTargets: [intake, run] });
    f.db.authority.commands.insert(request);
    f.db.authority.commandAudits.insert({ auditId: randomUUID(), request, result, completedAt: requestedAt,
      affectedDependencyIds: [randomUUID()], versionChanges: [{ target: intake, before: 2, after: 3 }, { target: run, before: 0, after: 1 }] });
    const generation = f.db.getMeta().authorityGeneration;
    const query = createIntakeCommandResultQuery(f.db);
    assert.throws(() => query(intakeSessionId, request.commandId), /intake-command-result-version-mismatch/u);
    assert.equal(f.db.getMeta().authorityGeneration, generation);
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
    const audit = h.database.authority.commandAudits.findByCommand(outcome.commandId);
    assert.ok(audit);
    const change = audit.versionChanges[0];
    const before: number | undefined = change?.before;
    assert.equal(readback.appliedVersion, change === undefined || before === change.after ? null : change.after);
    assert.deepEqual(readback.request, h.database.authority.commands.get(outcome.commandId));
    assert.deepEqual(query(commandId(), outcome.commandId), { state: "unavailable" });
    assert.deepEqual(query(id, commandId()), { state: "unavailable" });
    assert.deepEqual(query(id, UUID_1), { state: "unavailable" });
    assert.equal(h.database.getMeta().authorityGeneration, generation);
  });
  it("keeps the applied revision for an earlier update and exposes an exact no-op without inventing a revision", async () => {
    const h = await surface();
    const id = (await uploadRoster(h.intake)).session.intakeSessionId;
    const before = await h.intake.read(id);
    const payload = { sourceRow: 1, reason: "Fixture review" };
    const applied = CommandResultSchema.parse(await h.send(id, before.expectedVersion, "exclude-intake-row", payload));
    const noOp = CommandResultSchema.parse(await h.send(id, before.expectedVersion + 1, "exclude-intake-row", payload));
    const later = CommandResultSchema.parse(await h.send(id, before.expectedVersion + 1, "exclude-intake-row", { sourceRow: 2, reason: "Later review" }));
    assert.equal(applied.state, "applied");
    assert.equal(noOp.state, "applied");
    assert.equal(later.state, "applied");
    const generation = h.database.getMeta().authorityGeneration;
    const query = createIntakeCommandResultQuery(h.database);
    assert.deepEqual(query(id, applied.commandId), { state: "recorded", request: h.database.authority.commands.get(applied.commandId), result: applied, appliedVersion: before.expectedVersion + 1 });
    assert.deepEqual(query(id, noOp.commandId), { state: "recorded", request: h.database.authority.commands.get(noOp.commandId), result: noOp,
      appliedVersion: null, noOpVersion: before.expectedVersion + 1 });
    assert.equal((await h.intake.read(id)).expectedVersion, before.expectedVersion + 2);
    assert.equal(h.database.getMeta().authorityGeneration, generation);
  });

});
