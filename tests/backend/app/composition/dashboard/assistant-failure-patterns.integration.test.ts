import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { z } from "zod";
import { readAssistantFailurePatterns } from "../../../../../src/backend/app/composition/dashboard/assistant-failure-patterns.js";
import { createDashboardReadHost } from "../../../../../src/backend/storage/sqlite/dashboard-read-host.js";
import { runRecordColumns } from "../../../../../src/backend/storage/sqlite/run-record-row.js";
import { runSettlementColumns } from "../../../../../src/backend/storage/sqlite/run-settlement-row.js";
import { createRunSearchIndex } from "../../../../../src/backend/storage/sqlite/run-search-index.js";
import { createRunTerminalEvidenceResult, deriveTerminalFailureDigest } from "../../../../../src/models/run/result.js";
import { FailureRecordSchema } from "../../../../../src/models/trust/failure.js";
import { deriveSchemaHash } from "../../../../../src/models/validation/schema-bound-value.js";
import type { Fingerprint } from "../../../../../src/rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../../src/rules/validation/canonical-json.js";
import { HASH_A } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { createBoundProfileFixture } from "../../../../support/helpers/admission-fixture.js";
import { instantOffsetOf, makeWorld, runRecordOf, traceOf, uuidOf } from "../../../../support/helpers/backend/dashboard-harness.js";
import { personLookupDescriptor } from "../../../../support/helpers/registered-workflows.js";

const descriptor = personLookupDescriptor;
const laneEntry = new URL("../../../../support/helpers/backend/failure-pattern-lane-observer.js", import.meta.url);
const runsInMonth = 3_000;
const maxRowsPerSlice = 48;
const runNumberOf = (seed: number) => runsInMonth - seed + 21;
const samplesSchema = z.strictObject({
  outcome: z.enum(["completed", "failed"]),
  slices: z.array(z.strictObject({
    elapsedMs: z.number().nonnegative(), pages: z.int().nonnegative(), rows: z.int().nonnegative(),
  })).nonempty(),
});

function failureRows(seed: number, schemaHash: Fingerprint) {
  const at = instantOffsetOf(-Math.ceil((seed - 1) / 104));
  const failure = FailureRecordSchema.parse({ failureId: uuidOf(seed + runsInMonth), fingerprint: HASH_A,
    runId: uuidOf(seed), traceId: traceOf(seed), workflowId: descriptor.id, attempt: 1,
    code: "UNEXPECTED_PAGE_STATE", summary: "Private fixture failure", transient: false, writeState: "not-attempted",
    occurredAt: at, causeChain: [{ code: "UNEXPECTED_PAGE_STATE", summary: "Private fixture cause", role: "primary", transient: false }],
    remediation: [{ kind: "operator-action", message: "Correct the input" }] });
  const seeded = runRecordOf({ seed, runNumber: runNumberOf(seed), descriptor, enqueuedAt: at, version: 4,
    lifecycle: { state: "terminal", outcome: "failed", endedAt: at, failureId: failure.failureId, errorSummary: failure.summary } });
  const run = { ...seeded, input: { ...seeded.input, parsed: { ...seeded.input.parsed, schemaHash } } };
  const { completion, envelope } = run;
  assert.ok(completion?.kind === "failed");
  const result = createRunTerminalEvidenceResult(run, { kind: "failed-evidence", failureDigest: deriveTerminalFailureDigest(failure),
    authorization: { kind: "failed", runId: envelope.runId, workflowId: envelope.workflow, attempt: envelope.attempt, descriptorVersion: envelope.descriptorVersion,
      contractFingerprint: envelope.contractFingerprint, expectedVersion: completion.expectedVersion, claim: completion.claim,
      authorizedAt: completion.authorizedAt, failureId: failure.failureId } });
  return { failure, run: runRecordColumns(run), result: runSettlementColumns(run, result) };
}

function seedFailures(path: string, generation: number, now: string) {
  const raw = new DatabaseSync(path);
  try {
    const schemaHash = deriveSchemaHash(descriptor.canonicalInput, "output");
    const latest = failureRows(1, schemaHash);
    const runColumns = Object.keys(latest.run), resultColumns = Object.keys(latest.result);
    const insertRun = raw.prepare(`INSERT INTO runs(${runColumns.join(",")}) VALUES(${runColumns.map(() => "?").join(",")})`);
    const insertResult = raw.prepare(`INSERT INTO run_results(${resultColumns.join(",")}) VALUES(${resultColumns.map(() => "?").join(",")})`);
    const insertFailure = raw.prepare("INSERT INTO run_failures(id,run_id,fingerprint,code,payload_json,resolution_json,resolution_version,created_at) VALUES(?,?,?,?,?,?,1,?)");
    const insert = ({ run, result, failure }: ReturnType<typeof failureRows>) => {
      insertRun.run(...Object.values(run));
      insertFailure.run(failure.failureId, failure.runId, failure.fingerprint, failure.code, canonicalJsonStringify(failure),
        '{"status":"unresolved","version":1}', failure.occurredAt);
      insertResult.run(...Object.values(result));
    };
    const search = createRunSearchIndex(raw);
    search.installTracking();
    raw.exec("BEGIN IMMEDIATE");
    insert(latest);
    for (let seed = 2; seed <= runsInMonth; seed++) insert(failureRows(seed, schemaHash));
    let publication = search.rebuild({ restart: true, limit: 500 }, generation, now);
    while (publication.state === "building") publication = search.rebuild({ restart: false, limit: 500 }, generation, now);
    assert.equal(publication.state, "published");
    raw.exec("COMMIT");
    // Settle fixture writes before measuring the read-only lane.
    const checkpoint = raw.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    assert.deepEqual({ ...checkpoint }, { busy: 0, log: 0, checkpointed: 0 });
    return latest.run;
  } catch (error) {
    if (raw.isTransaction) raw.exec("ROLLBACK");
    throw error;
  } finally {
    raw.close();
  }
}

it("reads 30 days of indexed terminal failures with at most one bounded page per served slice", async () => {
  const profile = await createBoundProfileFixture();
  const world = await makeWorld({ profileFixture: async () => profile });
  try {
    const { database, clock } = world;
    const latest = seedFailures(profile.path, database.getMeta().authorityGeneration, clock.now().toISOString());
    const lanes = createDashboardReadHost({ admission: profile.admission, database, clock, entry: laneEntry });
    try {
      await lanes.ready;
      const before = database.changeKey();
      const signal = new AbortController().signal;
      const example = { runId: latest.id, day: "2026-08-03", number: runNumberOf(1), version: latest.version };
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
    assert.equal(observations.at(-1)?.outcome, "completed");
    assert.ok(samples.every(({ outcome, slices }) => outcome === "completed" && slices.length > 1));
    for (const { slices } of observations) {
      for (const { pages, rows } of slices) {
        assert.ok(pages <= 1, `served slice read ${pages} query pages`);
        assert.ok(rows <= maxRowsPerSlice, `served slice read ${rows} rows`);
      }
    }
    for (const { slices } of samples) {
      assert.equal(slices.reduce((total, { rows }) => total + rows, 0), runsInMonth);
    }
    const peaks = samples.map(({ slices }) => Math.max(...slices.map(({ elapsedMs }) => elapsedMs)));
    console.info(`assistant failure patterns | ${String(runsInMonth)} runs in 30 days | served slice counts ${samples.map(({ slices }) => slices.length).join(", ")} | peak slice ms ${peaks.map(ms => ms.toFixed(2)).join(", ")} | wall-clock target <20 ms`);
  } finally { await world.dispose(); }
});
