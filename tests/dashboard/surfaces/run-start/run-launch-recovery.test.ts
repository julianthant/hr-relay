import assert from "node:assert/strict";
import { it } from "vitest";
import { readLaunchRecovery, readLaunchVerificationPlan, retainLaunchFinal } from "../../../../src/dashboard/surfaces/run-start/run-launch-recovery.js";
import { StartPlanWireSchema } from "../../../../src/models/dashboard/start-plan.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";

const actor = "synthetic-operator";
const otherActor = "other-operator";
const recoveryKey = "hrauto:run-launch:v1:synthetic-operator";
const otherActorKey = "hrauto:run-launch:v1:other-operator";
const expectedCommand = {
  commandId: "10000000-0000-4000-8000-000000000001",
  family: "start",
  type: "start-run",
  source: "dashboard",
  requestedBy: actor,
  requestedAt: "2026-09-21T00:00:00.000Z",
  target: {
    workflowId: "synthetic-workflow",
    startPlanId: "10000000-0000-4000-8000-000000000002",
    expectedVersion: 3,
  },
  payload: {
    descriptorFingerprint: "a".repeat(64),
    configFingerprint: "b".repeat(64),
    ingressSchemaHash: "c".repeat(64),
    canonicalInputSchemaHash: "d".repeat(64),
    inputFingerprint: "e".repeat(64),
  },
};
const supersedeTargets = [{
  runId: "10000000-0000-4000-8000-000000000003",
  traceId: "sw-000000-0003",
  version: 4,
  attempt: 2,
  claimGeneration: 1,
}];
const session = { profileId: "10000000-0000-4000-8000-000000000004", epoch: 7 };
const expectedPlan = {
  startPlanId: expectedCommand.target.startPlanId,
  workflowId: expectedCommand.target.workflowId,
  expectedVersion: 3,
  plannedBy: actor,
  fingerprints: expectedCommand.payload,
  dryRun: true,
  planned: [{ supersedeTargets }, { supersedeTargets: [] }, {}],
};

const command = StartCommandRequestSchema.parse(expectedCommand);
const reviewedPlan = StartPlanWireSchema.parse({
  wireVersion: 1,
  ...expectedCommand.target,
  expiresAt: "2026-09-21T00:05:00.000Z",
  dryRun: true,
  priority: "interactive",
  plannedBy: actor,
  configSnapshotId: "10000000-0000-4000-8000-000000000005",
  fingerprints: expectedCommand.payload,
  refused: [],
  planned: [{
    logicalKey: "synthetic-logical-key",
    title: "synthetic-subject-title",
    subtitle: "synthetic-subject-detail",
    matchKey: "synthetic-match-key",
    supersedeTargets,
    outputs: [{ kind: "workbook", name: "synthetic-source-output.xlsx", rowSubject: "record", rows: { state: "known", count: 2 } }],
  }, {
    logicalKey: "synthetic-second-entry",
    title: "Synthetic second entry",
    matchKey: "synthetic-second-match",
    supersedeTargets: [],
  }, {
    logicalKey: "synthetic-third-entry",
    title: "Synthetic third entry",
    matchKey: "synthetic-third-match",
  }],
});

function storage(records: Map<string, string>) {
  return {
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => { records.set(key, value); },
  };
}

it("persists only command identity and reviewed plan bindings across recovery", () => {
  const records = new Map<string, string>();
  const preview = { ...reviewedPlan, rawInput: { memo: "synthetic-private-memo" } };
  retainLaunchFinal(storage(records), command, preview, { session });

  assert.deepEqual([...records.keys()], [recoveryKey]);
  const saved = records.get(recoveryKey);
  assert.ok(saved);
  const expected = { version: 1, command: expectedCommand, plan: { ...expectedPlan, rehire: { session } } };
  const parsed: unknown = JSON.parse(saved);
  assert.deepEqual(parsed, expected);
  assert.doesNotMatch(saved, /synthetic-private-memo|synthetic-source-output\.xlsx|synthetic-subject-detail/u);

  const reopened = storage(new Map(records));
  assert.deepEqual(readLaunchRecovery(reopened, actor), expected.command);
  assert.deepEqual(readLaunchVerificationPlan(reopened, actor), expected.plan);
  assert.equal(readLaunchRecovery(reopened, otherActor), null);
  assert.equal(readLaunchVerificationPlan(reopened, otherActor), undefined);
});

it.each([
  ["actor", { plannedBy: otherActor }],
  ["workflow", { workflowId: "other-workflow" }],
  ["plan ID", { startPlanId: "10000000-0000-4000-8000-000000000006" }],
  ["version", { expectedVersion: 4 }],
  ["fingerprint", { fingerprints: { ...expectedCommand.payload, inputFingerprint: "f".repeat(64) } }],
] as const)("refuses recovery when the reviewed %s is substituted", (_binding, replacement) => {
  const records = new Map<string, string>();
  const persisted = storage(records);
  const alteredPlan = StartPlanWireSchema.parse({ ...reviewedPlan, ...replacement });
  assert.throws(() => retainLaunchFinal(persisted, command, alteredPlan), /RUN_LAUNCH_RECOVERY_INVALID/u);
  assert.equal(records.size, 0);

  const altered = JSON.stringify({ version: 1, command: expectedCommand, plan: { ...expectedPlan, ...replacement } });
  persisted.setItem(recoveryKey, altered);
  assert.throws(() => readLaunchRecovery(persisted, actor), /RUN_LAUNCH_RECOVERY_INVALID/u);
  assert.throws(() => readLaunchVerificationPlan(persisted, actor), /RUN_LAUNCH_RECOVERY_INVALID/u);
  assert.equal(persisted.getItem(recoveryKey), altered);
});

it("refuses a saved submission copied to another actor's recovery key", () => {
  const records = new Map<string, string>();
  const persisted = storage(records);
  retainLaunchFinal(persisted, command, reviewedPlan);
  const saved = persisted.getItem(recoveryKey);
  assert.ok(saved);
  persisted.setItem(otherActorKey, saved);

  assert.throws(() => readLaunchRecovery(persisted, otherActor), /RUN_LAUNCH_RECOVERY_INVALID/u);
  assert.throws(() => readLaunchVerificationPlan(persisted, otherActor), /RUN_LAUNCH_RECOVERY_INVALID/u);
  assert.equal(persisted.getItem(otherActorKey), saved);
  assert.deepEqual(readLaunchRecovery(persisted, actor), expectedCommand);
});
