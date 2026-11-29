import assert from "node:assert/strict";
import { it } from "vitest";
import { readAssistantFailurePatterns } from "../../../../../src/backend/app/composition/dashboard/assistant-failure-patterns.js";
import { runQueuedSpanEvent } from "../../../../../src/backend/runs/commands/run-queued-span.js";
import { createDashboardReadHost } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../../src/rules/identity/ids.js";
import { testWorkerPorts } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { HASH_A } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { COMPOSED_LANE_ENTRY } from "../../../../support/helpers/backend/composed-queue-lane.js";
import { makeWorld, runRecordOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

it("reads terminal run state and its published search index on the served read lane", async () => {
  const profile = await createBoundProfileFixture();
  const world = await makeWorld({ profileFixture: async () => profile });
  try {
    const { database, clock } = world, snapshotTime = clock.now().toISOString();
    const descriptor = personLookupDescriptor, runId = uuidOf(1), failureId = uuidOf(2);
    const seeded = runRecordOf({ seed: 1, runNumber: 21, descriptor });
    const record = { ...seeded, input: { ...seeded.input, parsed: { ...seeded.input.parsed,
      schemaHash: deriveSchemaHash(descriptor.canonicalInput, "output") } } };
    database.authority.runs.enqueue(record);
    world.authority.put(record);
    world.writer.emit(runQueuedSpanEvent({ run: record, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Private fixture subject" }));
    testWorkerPorts(database, clock, { path: profile.path, descriptor, poolIndex: 1 });
    const slot = database.authority.workerSlots.list(descriptor.id).find(row => row.poolIndex === 1);
    assert.ok(slot);
    const claimed = database.authority.runs.claimNext({ workflow: descriptor.id, workerId: slot.workerId, now: snapshotTime });
    assert.equal(claimed.state, "claimed");
    if (claimed.state !== "claimed") throw new Error("failure pattern fixture was not claimed");
    const claim = { workerId: slot.workerId, claimGeneration: claimed.run.claimGeneration };
    const validating = database.authority.runs.transition({ runId, expectedVersion: claimed.run.version, claim, now: snapshotTime,
      lifecycle: { state: "validating", workerId: slot.workerId, claimedAt: snapshotTime, heartbeatAt: snapshotTime } });
    if (validating.state !== "applied") throw new Error("failure pattern fixture did not validate");
    const { run } = validating;
    database.terminalizeFailure(descriptor, {
      failure: { failureId, fingerprint: HASH_A, runId, traceId: run.envelope.traceId, workflowId: descriptor.id, attempt: 1,
        code: "UNEXPECTED_PAGE_STATE", summary: "Private fixture failure", transient: false, writeState: "not-attempted",
        occurredAt: snapshotTime, causeChain: [{ code: "UNEXPECTED_PAGE_STATE", summary: "Private fixture cause", role: "primary", transient: false }],
        remediation: [{ kind: "operator-action", message: "Correct the input" }] },
      authorization: { kind: "failed", runId, workflowId: descriptor.id, attempt: 1, descriptorVersion: descriptor.version,
        contractFingerprint: descriptor.contractFingerprint, expectedVersion: run.version, claim, authorizedAt: snapshotTime, failureId },
    });
    assert.equal(database.rebuildRunSearchIndex({ restart: true, limit: 1 }).state, "published");
    const lanes = createDashboardReadHost({ admission: profile.admission, database, clock, entry: COMPOSED_LANE_ENTRY });
    try {
      const before = database.changeKey();
      const result = await readAssistantFailurePatterns(lanes, { workflow: descriptor.id, range: "today" }, new AbortController().signal);
      assert.deepEqual(result, { groups: [{ workflow: descriptor.id, workflowLabel: descriptor.label, step: "Step unavailable",
        code: "UNEXPECTED_PAGE_STATE", count: 1, dryRun: false, runs: [{ runId, day: "2026-08-03", number: 21, version: run.version + 1 }] }],
      live: 1, dry: 0, more: false });
      assert.deepEqual(database.changeKey(), before);
    } finally { await lanes.close(); }
  } finally { await world.dispose(); }
});
