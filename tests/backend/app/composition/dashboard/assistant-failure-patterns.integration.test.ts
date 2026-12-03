import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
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
const runNumberOf = (seed: number) => runsInMonth - seed + 21;
const cpuUsage = z.strictObject({ user: z.number().nonnegative(), system: z.number().nonnegative() });
const sampleSchema = z.strictObject({
  outcome: z.enum(["yielded", "completed", "failed"]), wallMs: z.number().nonnegative(), cpu: cpuUsage, queryCpu: cpuUsage,
});
const cpuMs = ({ user, system }: z.infer<typeof cpuUsage>) => (user + system) / 1_000;
const unloadedTrials = 5;
const trials = 25;

function reportSamples(path: string) {
  const observations = readFileSync(`${path}.failure-pattern-slices`, "utf8").trim().split("\n")
    .map(line => sampleSchema.parse(JSON.parse(line)));
  const reads: (typeof observations)[] = [];
  let slices: typeof observations = [];
  for (const sample of observations) {
    slices.push(sample);
    if (sample.outcome === "yielded") continue;
    reads.push(slices);
    slices = [];
    assert.equal(sample.outcome, "completed");
  }
  assert.equal(slices.length, 0);
  assert.equal(reads.length, trials + 1);
  const monthReads = reads.slice(0, trials);
  assert.ok(monthReads.every(read => read.length > 1));
  const summaries = monthReads.map((read, trial) => {
    const peakWall = read.reduce((peak, next) => next.wallMs > peak.wallMs ? next : peak);
    const peakCpu = read.reduce((peak, next) => cpuMs(next.cpu) > cpuMs(peak.cpu) ? next : peak);
    const describe = (sample: z.infer<typeof sampleSchema>) => [
      read.indexOf(sample) + 1, ...[sample.wallMs, cpuMs(sample.cpu), cpuMs(sample.queryCpu)].map(value => Number(value.toFixed(2))),
    ].join(",");
    return [trial + 1, read.length, describe(read[0]), describe(peakWall), describe(peakCpu)].join("/");
  }).join(" ");
  const summary = `failure-patterns probe | trials 1–5 unloaded | trial/slices/first/peak wall/peak CPU | slice,wall,CPU,query CPU (ms) | ${summaries}`;
  console.info(summary);
  assert.ok(monthReads.every(read => read.every(sample => sample.wallMs < 20)), `peak full served read slice remains under 20 ms | ${summary}`);
}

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

it("reads 30 days of indexed terminal failures within the served read-lane slice bound", async () => {
  const profile = await createBoundProfileFixture();
  const world = await makeWorld({ profileFixture: async () => profile });
  try {
    const { database, clock } = world;
    const latest = seedFailures(profile.path, database.getMeta().authorityGeneration, clock.now().toISOString());
    const lanes = createDashboardReadHost({ admission: profile.admission, database, clock, entry: laneEntry });
    const burners: Worker[] = [];
    try {
      await lanes.ready;
      const before = database.changeKey();
      const signal = new AbortController().signal;
      const example = { runId: latest.id, day: "2026-08-03", number: runNumberOf(1), version: latest.version };
      const group = { workflow: descriptor.id, workflowLabel: descriptor.label, step: "Step unavailable",
        code: "UNEXPECTED_PAGE_STATE", count: 1, dryRun: false, runs: [example] };
      for (let trial = 0; trial < trials; trial++) {
        if (trial === unloadedTrials) {
          for (let index = 0; index < Math.min(availableParallelism(), 8); index++) {
            burners.push(new Worker(`require("node:worker_threads").parentPort.postMessage(true); while (true) {}`, { eval: true, execArgv: [] }));
          }
          await Promise.all(burners.map(worker => once(worker, "message")));
        }
        const month = await readAssistantFailurePatterns(lanes, { workflow: null, range: 30 }, signal);
        assert.deepEqual(month, { groups: [{ ...group, count: runsInMonth,
          runs: [example, ...[2, 3].map(seed => ({ runId: uuidOf(seed), day: "2026-08-02", number: runNumberOf(seed), version: latest.version }))] }],
        live: runsInMonth, dry: 0, more: false });
      }
      const today = await readAssistantFailurePatterns(lanes, { workflow: descriptor.id, range: "today" }, signal);
      assert.deepEqual(today, { groups: [group], live: 1, dry: 0, more: false });
      assert.deepEqual(database.changeKey(), before);
    } finally {
      try { await Promise.all(burners.map(worker => worker.terminate())); }
      finally { await lanes.close(); }
    }
    reportSamples(profile.path);
  } finally { await world.dispose(); }
});
