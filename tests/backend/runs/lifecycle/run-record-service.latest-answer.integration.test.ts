import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it } from "vitest";
import { deriveIdempotencyKeyDigest } from "../../../../src/rules/write-safety/write-safety.js";
import { WRITE_FIXTURE_NODE_ID, WRITE_FIXTURE_NOW, WRITE_FIXTURE_RUN_ID, WRITE_FIXTURE_WORKER_ID, unknownProbeVerdict } from "../../../support/fixtures/write-sequencer-contracts.js";
import { answerParkedSave, parkedSaveOf } from "../../../support/helpers/backend/parked-save-answer.js";
import { createParkedWriteRoundTripTestWorld } from "../../../support/helpers/backend/parked-write-round-trip-world.js";
import { queueFor } from "../../../support/helpers/backend/parked-write-section.js";
import { editOpenStore, editStoredProof, shiftAuditedVersion } from "../../../support/helpers/backend/stored-proof-edit.js";

const { roundTrip, parkedIntent, cleanup } = createParkedWriteRoundTripTestWorld();
afterEach(cleanup);

async function waiting() {
  const h = await roundTrip();
  assert.equal((await h.park()).outcomes[0]?.state, "parked-write");
  const { run, intent } = parkedSaveOf(h.database, WRITE_FIXTURE_RUN_ID);
  const { runId, workflow, traceId, itemId, attempt } = run.envelope;
  const target = { runId, workflowId: workflow, traceId, itemId, runAttempt: attempt, nodeId: WRITE_FIXTURE_NODE_ID,
    runVersion: run.version, writeIntentId: intent.writeIntentId, intentGeneration: intent.generation, intentVersion: intent.version,
    writeAttemptId: intent.currentAttemptId, occurrenceKeyDigest: intent.idempotencyKeyDigest, bindingProofDigest: intent.bindingProofDigest,
    workerId: WRITE_FIXTURE_WORKER_ID, expectedVersion: 1, lifetimeId: randomUUID(), installationId: randomUUID(), profileId: randomUUID() };
  const check = () => {
    const commandId = randomUUID(), requestedBy = "local-operator";
    const request = { family: "worker-browser", type: "check-parked-write", source: "run-detail", commandId, requestedBy, requestedAt: WRITE_FIXTURE_NOW, target };
    h.database.authority.commands.insert(request);
    h.database.authority.commandAudits.insert({ request, auditId: randomUUID(), completedAt: WRITE_FIXTURE_NOW,
      result: { state: "applied", commandId, affectedTargets: [{ family: "worker-browser", workerId: target.workerId }, { family: "run", runId }] },
      parkedWriteCheck: { result: { commandId, requestedBy, target, observedAt: WRITE_FIXTURE_NOW, held: true,
        provenance: "not-observed", state: "unknown", code: "PARKED_CHECK_UNKNOWN", evidenceDigest: "0".repeat(64) } },
      versionChanges: [], affectedDependencyIds: [] });
  };
  h.world.events.length = 0;
  return { h, check, runId, workflow };
}

it.each(["later check", "missing link", "damaged audit", "shared proof"] as const)("holds Not saved with a %s before either claim path", async damage => {
  const { h, runId, workflow, check } = await waiting();
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const intent = parkedIntent(h.database);
  assert.ok(intent.status === "parked" && intent.recheck !== undefined);
  const { commandId } = intent.recheck;
  if (damage === "later check") check();
  else editOpenStore(DatabaseSync, h, raw => {
    if (damage === "damaged audit") shiftAuditedVersion(raw, commandId, -1);
    else if (damage === "shared proof") {
      const idempotencyKey = "synthetic:other-save";
      const other = { ...intent, writeIntentId: randomUUID(), runId: randomUUID(), idempotencyKey,
        idempotencyKeyDigest: deriveIdempotencyKeyDigest(intent.system, idempotencyKey) };
      editStoredProof(raw, undefined, `INSERT INTO write_intents
        (id, system, idempotency_key, idempotency_key_digest, status, generation, run_id, payload_json, created_at, updated_at)
        SELECT ?, system, ?, ?, status, generation, ?, ?, created_at, updated_at FROM write_intents WHERE id=?`,
      [other.writeIntentId, idempotencyKey, other.idempotencyKeyDigest, other.runId, JSON.stringify(other), intent.writeIntentId]);
    } else editStoredProof(raw, undefined, "UPDATE write_intents SET payload_json=json_remove(payload_json,'$.recheck') WHERE id=?", [intent.writeIntentId]);
  });
  const before = parkedIntent(h.database);
  const { runs, writeAttempts } = h.database.authority;
  const queued = runs.get(runId);
  const row = queueFor(h).buildDashboardDayWire(h.clock.todayLocal()).queueSurfaces[0];
  assert.equal(row?.status, "blocked");
  assert.match(row.cardLine ?? "", /do not save again/iu);
  assert.deepEqual(row.actions.map(action => action.key), ["rename"]);
  assert.equal(runs.claimNext({ workflow, workerId: WRITE_FIXTURE_WORKER_ID, now: WRITE_FIXTURE_NOW }).state, "idle");
  assert.deepEqual((await h.resume()).outcomes, []);
  assert.deepEqual(h.world.events, []);
  assert.deepEqual(runs.get(runId), queued);
  assert.deepEqual(parkedIntent(h.database), before);
  assert.equal(writeAttempts.listByIntent(intent.writeIntentId).length, 1);
});

it("reads after an earlier Check again but holds a later check for the same attempt", async () => {
  const { h, runId, check } = await waiting();
  check();
  assert.equal(answerParkedSave(h, runId, "recheck-write").state, "applied");
  h.world.probeResults.push(unknownProbeVerdict(WRITE_FIXTURE_NOW));
  assert.equal((await h.resume()).outcomes[0]?.state, "parked-write");
  assert.deepEqual(h.world.events, ["probe"]);
  assert.equal(answerParkedSave(h, runId, "resolve-write-absent").state, "applied");
  const before = parkedIntent(h.database);
  check();
  assert.deepEqual((await h.resume()).outcomes, []);
  assert.deepEqual(h.world.events, ["probe"]);
  assert.deepEqual(parkedIntent(h.database), before);
});
