import { applyCheckpointPatches } from "../../../src/backend/runtime/checkpoints/checkpoint-patch.js";
import assert from "node:assert/strict";
import { describe,it } from "vitest";
import { z } from "zod";
import type { FreshnessPolicy } from "../../../src/models/task/task-contract.js";
import { ContractFieldPathSchema } from "../../../src/models/task/task-contract.js";
import type { FactProvenance,RunCheckpointRecord } from "../../../src/models/workflow/checkpoint.js";
import {
CheckpointExpectationSchema, CheckpointPatchSchema, reachableCommits,
FactProvenanceSchema,
FreshnessOverrideSchema,
RunCheckpointRecordSchema,
assertCheckpointFreshness,
auditCheckpointFreshness,
checkpointRecordKey,
loadCheckpoint,
} from "../../../src/models/workflow/checkpoint.js";
import { NodeIdSchema } from "../../../src/rules/identity/ids.js";
import { descriptorRuntimeNodes } from "../../../src/workflow-kit/workflow.js";
import { fixtureDescriptor } from "../../support/fixtures/descriptor-fixtures.js";
import { separationsDescriptor } from "../../support/helpers/registered-workflows.js";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);
const HASH_C = "c".repeat(64);
const NOW = new Date("2026-08-01T18:00:00.000Z");
const OUTPUT = z.strictObject({ eid: z.string().min(1), present: z.boolean() });

const EXPECTATION = CheckpointExpectationSchema.parse({
  descriptorVersion: 1,
  contractFingerprint: HASH_A,
  implFingerprint: HASH_B,
  outputSchemaHash: HASH_C,
});

function checkpoint(overrides: Readonly<Record<string, unknown>> = {}): RunCheckpointRecord {
  return RunCheckpointRecordSchema.parse({
    workflowId: "fixture-graph",
    itemId: "33333333-3333-4333-8333-333333333333",
    nodeId: "probe",
    attempt: 1,
    claimGeneration: 1,
    runId: "22222222-2222-4222-8222-222222222222",
    output: { schemaHash: HASH_C, value: { eid: "10800000", present: true } },
    descriptorVersion: 1,
    contractFingerprint: HASH_A,
    implFingerprint: HASH_B,
    provenance: [],
    writtenAt: "2026-08-01T17:00:00.000Z",
    ...overrides,
  });
}

function provenance(observedAt: string, source = "live"): FactProvenance {
  return FactProvenanceSchema.parse({
    path: ContractFieldPathSchema.parse("eid"),
    source,
    observedAt,
    originalObservedAt: observedAt,
  });
}

const FRESHNESS: FreshnessPolicy = { defaultMaxAgeMs: 60 * 60 * 1000, defaultOverride: "forbidden" };

function walkInput(overrides: Partial<Parameters<typeof auditCheckpointFreshness>[0]> = {}) {
  const nodes = descriptorRuntimeNodes(fixtureDescriptor);
  return {
    workflowId: "fixture-graph",
    runId: "fx-180000-9f3e",
    startAt: NodeIdSchema.parse("recheck"),
    nodes,
    replayed: [{
      nodeId: NodeIdSchema.parse("probe"),
      taskId: "ucpath/read-termination-receipt",
      freshness: FRESHNESS,
      provenance: [provenance("2026-08-01T17:55:00.000Z")],
    }],
    scheduled: [NodeIdSchema.parse("submit")],
    now: NOW,
    attempt: 2,
    ...overrides,
  };
}

describe("run checkpoints", () => {
  it("returns a discriminated miss rather than an empty checkpoint", () => {
    const missing = loadCheckpoint(undefined, EXPECTATION, OUTPUT);
    assert.equal(missing.found, false);
    assert.equal(missing.found === false && missing.reason, "no-checkpoint");
    assert.equal(Object.hasOwn(missing, "output"), false);
  });

  it("replays a compatible checkpoint with its provenance", () => {
    const loaded = loadCheckpoint(
      checkpoint({ provenance: [provenance("2026-08-01T17:55:00.000Z")] }),
      EXPECTATION,
      OUTPUT,
    );
    assert.equal(loaded.found, true);
    if (!loaded.found) return;
    assert.deepEqual(loaded.output, { eid: "10800000", present: true });
    assert.equal(loaded.provenance.length, 1);
    assert.equal(loaded.attempt, 1);
  });

  it("refuses a version, contract, impl, or schema mismatch", () => {
    const cases = [
      [checkpoint({ descriptorVersion: 2 }), "descriptor-version-mismatch"],
      [checkpoint({ contractFingerprint: HASH_B }), "contract-fingerprint-mismatch"],
      [checkpoint({ implFingerprint: HASH_A }), "impl-fingerprint-mismatch"],
      [checkpoint({ output: { schemaHash: HASH_A, value: { eid: "10800000", present: true } } }), "output-schema-mismatch"],
    ] as const;
    for (const [record, reason] of cases) {
      const loaded = loadCheckpoint(record, EXPECTATION, OUTPUT);
      assert.equal(loaded.found, false, reason);
      assert.equal(loaded.found === false && loaded.reason, reason);
    }
  });

  it("reports a payload that no longer parses instead of returning it", () => {
    const loaded = loadCheckpoint(
      checkpoint({ output: { schemaHash: HASH_C, value: { eid: "10800000" } } }),
      EXPECTATION,
      OUTPUT,
    );
    assert.equal(loaded.found, false);
    assert.equal(loaded.found === false && loaded.reason, "payload-invalid");
    assert.match(loaded.found === false ? loaded.detail : "", /present/);
  });

  it("passes a fresh replay and refuses a stale one that reaches a scheduled commit", () => {
    assert.deepEqual(auditCheckpointFreshness(walkInput()), []);

    const stale = auditCheckpointFreshness(walkInput({
      replayed: [{
        nodeId: NodeIdSchema.parse("probe"),
        taskId: "ucpath/read-termination-receipt",
        freshness: FRESHNESS,
        provenance: [provenance("2026-07-31T17:00:00.000Z")],
      }],
    }));
    assert.equal(stale.length, 1);
    assert.match(stale[0], /CheckpointFreshnessError/);
    assert.match(stale[0], /feeds commit node "submit"/);
    assert.match(stale[0], /age 25h00m/);
    assert.match(stale[0], /via probe → /);
    assert.throws(() => assertCheckpointFreshness(walkInput({
      replayed: [{
        nodeId: NodeIdSchema.parse("probe"),
        taskId: "ucpath/read-termination-receipt",
        freshness: FRESHNESS,
        provenance: [provenance("2026-07-31T17:00:00.000Z")],
      }],
    })), /CheckpointFreshnessError/);
  });

  it("passes trivially when no commit is scheduled in this run", () => {
    const stale = walkInput({ scheduled: [] });
    assert.doesNotThrow(() => assertCheckpointFreshness({ ...stale, now: new Date("2026-08-10T17:59:00.000Z") }));
    assert.deepEqual(auditCheckpointFreshness(walkInput({
      scheduled: [],
      replayed: [{
        nodeId: NodeIdSchema.parse("probe"),
        taskId: "ucpath/read-termination-receipt",
        freshness: FRESHNESS,
        provenance: [provenance("2026-07-01T17:00:00.000Z")],
      }],
    })), []);
  });

  it("ages a derived fact from its oldest contributing live capture", () => {
    const derived = FactProvenanceSchema.parse({
      path: ContractFieldPathSchema.parse("eid"),
      source: "derived",
      observedAt: "2026-08-01T17:59:00.000Z",
      originalObservedAt: "2026-07-31T17:00:00.000Z",
    });
    const violations = auditCheckpointFreshness(walkInput({
      replayed: [{
        nodeId: NodeIdSchema.parse("probe"),
        taskId: "ucpath/read-termination-receipt",
        freshness: FRESHNESS,
        provenance: [derived],
      }],
    }));
    assert.equal(violations.length, 1, "a pure transform cannot refresh its own inputs");
    assert.match(violations[0], /age 25h00m/u);
    assert.ok(violations[0].includes(derived.originalObservedAt));
  });

  it("honours an audited override for this attempt and refuses a forbidden one", () => {
    const audited: FreshnessPolicy = { defaultMaxAgeMs: 1_000, defaultOverride: "audited" };
    const replayed = [{
      nodeId: NodeIdSchema.parse("probe"),
      taskId: "ucpath/read-termination-receipt",
      freshness: audited,
      provenance: [provenance("2026-07-31T17:00:00.000Z")],
    }];
    const override = FreshnessOverrideSchema.parse({
      nodeId: "probe",
      fieldPaths: ["eid"],
      confirmedAt: "2026-08-01T17:59:00.000Z",
      reason: "confirmed with the operator",
      validForAttempt: 2,
    });
    assert.deepEqual(auditCheckpointFreshness(walkInput({ replayed, overrides: [override] })), []);
    assert.equal(
      auditCheckpointFreshness(walkInput({ replayed, overrides: [override], attempt: 3 })).length,
      1,
    );
    const otherField = FreshnessOverrideSchema.parse({ ...override, fieldPaths: ["present"] });
    assert.equal(auditCheckpointFreshness(walkInput({ replayed, overrides: [otherField] })).length, 1);
    const forbidden = auditCheckpointFreshness(walkInput({
      replayed: [{ ...replayed[0], freshness: FRESHNESS }],
      overrides: [override],
    }));
    assert.match(forbidden.join("\n"), /override:"forbidden" and must be re-read/);
    assert.match(forbidden.join("\n"), /eid/u);
  });

  it("keys a checkpoint row by the logical item, node, attempt, and execution", () => {
    assert.equal(
      checkpointRecordKey(checkpoint()),
      ["fixture-graph", "33333333-3333-4333-8333-333333333333", "probe", "1", "1"].join("\u0000"),
    );
    assert.notEqual(checkpointRecordKey(checkpoint()), checkpointRecordKey(checkpoint({ attempt: 2 })));

    assert.notEqual(
      checkpointRecordKey(checkpoint()),
      checkpointRecordKey(checkpoint({ claimGeneration: 2 })),
    );
  });

  it("accepts nested operation sources and reports observation errors before source errors", () => {
    const record = checkpoint({ output: { schemaHash: HASH_C, value: { result: { present: false, count: 1 } } } });
    const identity = {
      runId: record.runId,
      definitionFingerprint: record.contractFingerprint,
      nodeId: record.nodeId,
      taskId: "workflow:fixture/read",
      attempt: record.attempt,
      claimGeneration: record.claimGeneration,
      taskAttempt: 1,
      invocationId: "probe",
      occurrencePath: ["probe"],
      logicalActionId: "read",
      occurrence: 1,
      logicalSessionId: "session",
      state: "completed",
    };
    const source = { path: "result.present", identity };
    const valid = RunCheckpointRecordSchema.parse({ ...record, operationSources: [source] });
    assert.deepEqual(valid.operationSources, [source]);

    const origin = {
      runId: record.runId, attempt: record.attempt, nodeId: record.nodeId,
      taskId: identity.taskId, spanPath: "probe", field: "result", path: ["present"],
    };
    const invalid = RunCheckpointRecordSchema.safeParse({
      ...record,
      observationOrigins: [{ path: ["missing"], origin }],
      operationSources: [
        source,
        { path: "result.missing", identity },
        { path: "result.count", identity: { ...identity, claimGeneration: 2 } },
        { path: source.path, identity: { ...identity, occurrence: 2 } },
      ],
    });
    assert.equal(invalid.success, false);
    assert.deepEqual(invalid.error.issues.map(issue => issue.path), [
      ["observationOrigins"],
      ["operationSources", 1, "path"],
      ["operationSources", 2],
      ["operationSources", 3],
    ]);
  });
});

it("rejects duplicate, out-of-output and mistyped observation addresses while preserving original-run replay origins", () => {
  const origin={runId:"aaaaaaaa-0001-4000-8000-000100000000",attempt:1,spanPath:"original/probe#2.3",nodeId:"probe",taskId:"workflow:fixture/read",field:"results",path:[0,"name"]};
  const output={schemaHash:HASH_C,value:{results:[{name:"Retained"}]}};
  const valid=checkpoint({output,observationOrigins:[{path:["results",0,"name"],origin}]});
  assert.deepEqual(valid.observationOrigins?.[0].origin,origin);
  for(const origins of [[{path:["results",0,"name"],origin},{path:["results",0,"name"],origin}], [{path:["missing"],origin}], [{path:["results","0","name"],origin}], []]) {
    assert.throws(()=>checkpoint({output,observationOrigins:origins}));
  }
  assert.equal(checkpoint({output}).observationOrigins,undefined);
});

it("keeps original capture time through replay", () => {
  const fact = { ...provenance("2026-07-31T17:00:00.000Z", "derived"), observedAt: NOW.toISOString() };
  const replay = loadCheckpoint(checkpoint({ provenance: [fact] }), EXPECTATION, OUTPUT);
  assert.ok(replay.found);
  assert.deepEqual(replay.provenance, [fact]);
  assert.notEqual(replay.provenance[0].originalObservedAt, replay.provenance[0].observedAt);
});

it("marks only the corrected field with correction time", () => {
  const live = provenance("2026-08-01T17:00:00.000Z");
  const untouched = FactProvenanceSchema.parse({ ...live, path: "present" });
  const replayed = checkpoint({ provenance: [live, untouched] });
  const correctedAt = NOW.toISOString();
  const patches = [CheckpointPatchSchema.parse({ nodeId: "probe", fieldPath: "eid", value: "10800001", correctedAt, reason: "verified" })];
  const { record } = applyCheckpointPatches({ replayed, patches, outputSchema: OUTPUT, attempt: 2, claimGeneration: 2,
    runId: replayed.runId, writtenAt: correctedAt });
  assert.deepEqual(record.provenance, [{ ...live, source: "operator", correctedAt, observedAt: correctedAt, supersedes: live.observedAt }, untouched]);
  assert.equal("correctedAt" in replayed.provenance[0], false);
});

it("keeps the run id for audit outside the logical key", () => {
  const row = checkpoint({ runId: "44444444-4444-4444-8444-444444444444" });
  assert.equal(checkpointRecordKey(row), checkpointRecordKey(checkpoint()));
  const replay = loadCheckpoint(row, EXPECTATION, OUTPUT);
  assert.ok(replay.found);
  assert.equal(replay.runId, row.runId);
  assert.notEqual(checkpointRecordKey(row), checkpointRecordKey(checkpoint({ itemId: row.runId })));
});

it("walks every static path to scheduled commits", () => {
  const { nodes } = walkInput();
  const start = NodeIdSchema.parse("probe");
  const commits = reachableCommits(nodes, start, new Set(["submit"]));
  assert.deepEqual(commits.map(commit => commit.nodeId), ["submit"]);
  assert.equal(commits[0].path[0], start);
  assert.equal(commits[0].path.at(-1), "submit");
  assert.deepEqual(reachableCommits(nodes, start, new Set()), []);
});

it("reports each expired field at a scheduled sink", () => {
  const stale = provenance("2026-07-31T17:00:00.000Z");
  const replayed = [{ ...walkInput().replayed[0], provenance: [stale, FactProvenanceSchema.parse({ ...stale, path: "present" })] }];
  const messages = auditCheckpointFreshness(walkInput({ replayed }));
  assert.equal(messages.length, 2);
  assert.match(messages[0], /field "eid"/u);
  assert.match(messages[1], /field "present"/u);
  assert.deepEqual(auditCheckpointFreshness(walkInput({ replayed, scheduled: [] })), []);
});

it.each([
  { read: "pending-set", settled: ["clear-pending", "file-termination"], blocked: false, why: "every route passes a settled write" },
  { read: "pending-set", settled: ["file-termination"], blocked: false, why: "the only route passes a later settled write" },
  { read: "pending-set", settled: [], blocked: true, why: "no write on the route is settled" },
  { read: "employment", settled: ["clear-pending", "file-termination"], blocked: true, why: "the next save uses the read directly" },
])("$read blocks the Kuali save: $blocked, because $why", ({ read, settled, blocked }) => {
  const violations = auditCheckpointFreshness(walkInput({
    nodes: descriptorRuntimeNodes(separationsDescriptor),
    replayed: [{ ...walkInput().replayed[0], nodeId: NodeIdSchema.parse(read), provenance: [provenance("2026-07-31T17:00:00.000Z")] }],
    scheduled: [NodeIdSchema.parse("finalize-kuali")],
    settled: settled.map(id => NodeIdSchema.parse(id)),
  }));
  assert.equal(violations.length > 0, blocked, violations.join("\n"));
});

it("separates attempt and generation in checkpoint keys", () => {
  const a = checkpointRecordKey(checkpoint({ attempt: 1, claimGeneration: 23 }));
  const b = checkpointRecordKey(checkpoint({ attempt: 12, claimGeneration: 3 }));
  assert.notEqual(a, b);
  assert.deepEqual(a.split("\u0000").slice(-2), ["1", "23"]);
  assert.deepEqual(b.split("\u0000").slice(-2), ["12", "3"]);
});
