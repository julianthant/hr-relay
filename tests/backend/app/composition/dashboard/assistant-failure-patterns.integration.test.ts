import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { it, vi } from "vitest";
import { z } from "zod";
import { readAssistantFailurePatterns } from "../../../../../src/backend/app/composition/dashboard/assistant-failure-patterns.js";
import { createDashboardReadHost } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import type { Fingerprint } from "../../../../../src/rules/identity/ids.js";
import { testWorkerPorts } from "../../../../support/fixtures/run-lifecycle-fixtures.js";
import { HASH_A } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { instantOffsetOf, makeWorld, runRecordOf, uuidOf, type DashboardWorld } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";
import { scaledMs } from "../../../../support/time-scale.js";

const descriptor = personLookupDescriptor;
const laneEntry = new URL("../../../../support/helpers/backend/failure-pattern-lane-observer.js", import.meta.url);
const runsInMonth = 3_000;
const runNumberOf = (seed: number) => runsInMonth - seed + 21;
const samplesSchema = z.strictObject({ outcome: z.enum(["completed", "failed"]), durations: z.array(z.number().nonnegative()).nonempty() });

function seedFailure(database: DashboardWorld["database"], workerId: string, seed: number, at: string, schemaHash: Fingerprint) {
  const runId = uuidOf(seed), failureId = uuidOf(seed + runsInMonth);
  const seeded = runRecordOf({ seed, runNumber: runNumberOf(seed), descriptor, enqueuedAt: at });
  const record = { ...seeded, input: { ...seeded.input, parsed: { ...seeded.input.parsed, schemaHash } } };
  database.authority.runs.enqueue(record);
  const claimed = database.authority.runs.claimNext({ workflow: descriptor.id, workerId, now: at });
  assert.ok(claimed.state === "claimed");
  const claim = { workerId, claimGeneration: claimed.run.claimGeneration };
  const validating = database.authority.runs.transition({ runId, expectedVersion: claimed.run.version, claim, now: at,
    lifecycle: { state: "validating", workerId, claimedAt: at, heartbeatAt: at } });
  assert.ok(validating.state === "applied");
  const { run } = validating;
  return database.terminalizeFailure(descriptor, {
    failure: { failureId, fingerprint: HASH_A, runId, traceId: run.envelope.traceId, workflowId: descriptor.id, attempt: 1,
      code: "UNEXPECTED_PAGE_STATE", summary: "Private fixture failure", transient: false, writeState: "not-attempted",
      occurredAt: at, causeChain: [{ code: "UNEXPECTED_PAGE_STATE", summary: "Private fixture cause", role: "primary", transient: false }],
      remediation: [{ kind: "operator-action", message: "Correct the input" }] },
    authorization: { kind: "failed", runId, workflowId: descriptor.id, attempt: 1, descriptorVersion: descriptor.version,
      contractFingerprint: descriptor.contractFingerprint, expectedVersion: run.version, claim, authorizedAt: at, failureId },
  }).run;
}

it("reads 30 days of indexed terminal failures within the served read-lane slice bound", async () => {
  const profile = await createBoundProfileFixture();
  const world = await makeWorld({ profileFixture: async () => profile });
  try {
    const { database, clock } = world;
    testWorkerPorts(database, clock, { path: profile.path, descriptor, poolIndex: 1 });
    const slot = database.authority.workerSlots.list(descriptor.id).find(row => row.poolIndex === 1);
    assert.ok(slot);
    assert.equal(database.rebuildRunSearchIndex({ restart: true, limit: 1 }).state, "published");
    const schemaHash = deriveSchemaHash(descriptor.canonicalInput, "output");
    const latest = database.withAuthorityTransaction(() => {
      for (let seed = runsInMonth; seed >= 2; seed--) {
        seedFailure(database, slot.workerId, seed, instantOffsetOf(-Math.ceil((seed - 1) / 104)), schemaHash);
      }
      return seedFailure(database, slot.workerId, 1, instantOffsetOf(0), schemaHash);
    });
    const lanes = createDashboardReadHost({ admission: profile.admission, database, clock, entry: laneEntry });
    try {
      await lanes.ready;
      // The seeded WAL must finish its startup checkpoint before comparing SQLite data versions.
      await vi.waitFor(() => assert.equal(lanes.status().checkpoints.at(-1)?.walBytesAfter, 0), { timeout: scaledMs(2_000) });
      const before = database.changeKey();
      const signal = new AbortController().signal;
      const example = { runId: latest.envelope.runId, day: "2026-08-03", number: runNumberOf(1), version: latest.version };
      const group = { workflow: descriptor.id, workflowLabel: descriptor.label, step: "Step unavailable",
        code: "UNEXPECTED_PAGE_STATE", count: 1, dryRun: false, runs: [example] };
      for (let trial = 0; trial < 5; trial++) {
        const month = await readAssistantFailurePatterns(lanes, { workflow: null, range: 30 }, signal);
        assert.deepEqual(month, { groups: [{ ...group, count: runsInMonth,
          runs: [example, ...[2, 3].map(seed => ({ runId: uuidOf(seed), day: "2026-08-02", number: runNumberOf(seed), version: latest.version }))] }],
        live: runsInMonth, dry: 0, more: false });
      }
      const today = await readAssistantFailurePatterns(lanes, { workflow: descriptor.id, range: "today" }, signal);
      assert.deepEqual(today, { groups: [group], live: 1, dry: 0, more: false });
      assert.deepEqual(database.changeKey(), before);
    } finally { await lanes.close(); }
    const observations = readFileSync(`${profile.path}.failure-pattern-slices`, "utf8").trim().split("\n")
      .map(line => samplesSchema.parse(JSON.parse(line)));
    assert.equal(observations.length, 6);
    const samples = observations.slice(0, 5);
    assert.ok(samples.every(({ outcome, durations }) => outcome === "completed" && durations.length > 1));
    const peaks = samples.map(({ durations }) => Math.max(...durations));
    console.info(`assistant failure patterns | ${String(runsInMonth)} runs in 30 days | served slice counts ${samples.map(({ durations }) => durations.length).join(", ")} | peak slice ms ${peaks.map(ms => ms.toFixed(2)).join(", ")}`);
    assert.ok(Math.max(...peaks) < 20, "peak full served read slice remains under 20 ms");
  } finally { await world.dispose(); }
});
