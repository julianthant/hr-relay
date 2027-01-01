import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { buildBackend } from "../../../../../scripts/build/backend.js";
import { createWriteIntentRows } from "../../../../../src/backend/storage/sqlite/authority-repositories/write-intent-rows.js";
import { RunRecordSchema, type RunRecord } from "../../../../../src/models/run/record.js";
import { WorkerControlRefusal } from "../../../../../src/models/run/worker-control.js";
import { WorkerSlotRecordSchema, type WorkerSlotRecord } from "../../../../../src/models/run/worker-slot.js";
import { RunClaimTokenSchema, type RunClaimToken } from "../../../../../src/models/run/worker.js";
import { WriteIntentRecordSchema } from "../../../../../src/rules/write-safety/write-safety.js";
import { NOW, UUID_1, WRITE_INTENT_ATTEMPTING } from "../../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../../support/fixtures/phase1f-run-fixtures.js";

function attemptingIntent() {
  const intent = WriteIntentRecordSchema.parse(WRITE_INTENT_ATTEMPTING);
  if (intent.status !== "attempting") throw new Error("the fence fixture needs an attempting intent");
  return intent;
}

const intent = attemptingIntent();
const home = intent.workflowId;
const owner = `${home}-worker-1`;
const currentClaim = RunClaimTokenSchema.parse({ workerId: owner, claimGeneration: 2 });
const liveSlot = WorkerSlotRecordSchema.parse({
  workerId: owner, workflow: home, ordinal: 1, poolIndex: 1,
  paused: false, retiredAt: null, createdAt: NOW, updatedAt: NOW,
});
const retiredSlot = WorkerSlotRecordSchema.parse({ ...liveSlot, retiredAt: NOW });
const executionLost = new WorkerControlRefusal("worker-execution-lost");
const executionFailure = new Error("delegation-parent-unavailable");

const claimCases = ["same", "different"].flatMap(worker =>
  [2, 1, 3].flatMap(generation =>
    ["running", "claimed", "validating", "queued"].map(lifecycle => ({ worker, generation, lifecycle }))));
const runCases = [false, true].flatMap(cancelRequested =>
  [false, true].flatMap(pauseRequested =>
    [true, false].map(attemptMatches => ({ cancelRequested, pauseRequested, attemptMatches }))));
const lineageCases = [
  { lineage: "root", slot: liveSlot, authenticHome: false, eligible: true },
  { lineage: "child at its live home", slot: liveSlot, authenticHome: true, eligible: true },
  { lineage: "child without a slot", slot: undefined, authenticHome: true, eligible: false },
  { lineage: "child with a retired slot", slot: retiredSlot, authenticHome: true, eligible: false },
  { lineage: "child in the wrong home", slot: liveSlot, authenticHome: false, eligible: false },
] as const;
const authorityCases = [
  { execution: "current", error: undefined },
  { execution: "lost", error: executionLost },
  { execution: "failed", error: executionFailure },
] as const;

const authorityAndLineage = lineageCases.flatMap(lineage => authorityCases.map(authority => ({ ...lineage, ...authority })));
const scenarios = claimCases.flatMap(claim =>
  runCases.flatMap(run => authorityAndLineage.map(authority => ({ ...claim, ...run, ...authority }))));
type Scenario = (typeof scenarios)[number];

function distanceFromAdmission(scenario: Scenario): number {
  return [
    scenario.worker !== "same", scenario.generation !== 2, scenario.lifecycle !== "running",
    scenario.cancelRequested, scenario.pauseRequested, !scenario.attemptMatches, !scenario.eligible,
    scenario.execution !== "current",
  ].filter(Boolean).length;
}

function expectedOutcome(scenario: Scenario) {
  const eligibleClaims = ["claimed", "validating", "running"];
  if (!eligibleClaims.includes(scenario.lifecycle) || !scenario.eligible
    || scenario.worker !== "same" || scenario.generation !== 2) return "lost";
  const readyToFence = scenario.lifecycle === "running" && !scenario.cancelRequested
    && !scenario.pauseRequested && scenario.attemptMatches;
  if (!readyToFence) return "invalid-state";
  return ({ current: "admitted", lost: "lost", failed: "threw" } as const)[scenario.execution];
}

function runFor(scenario: Pick<Scenario, "lifecycle" | "lineage" | "attemptMatches" | "cancelRequested" | "pauseRequested">): RunRecord {
  const { lifecycle, lineage, attemptMatches, cancelRequested, pauseRequested } = scenario;
  return RunRecordSchema.parse({
    ...QUEUED_RUN,
    envelope: {
      ...QUEUED_RUN.envelope, workflow: intent.workflowId, traceId: "se-120000-2222",
      attempt: attemptMatches ? intent.runAttempt : intent.runAttempt + 1,
      ...(lineage === "root" ? {} : { parent: { runId: UUID_1, tracePrefix: "se-120000-1111", edgeId: "fixture-child" } }),
    },
    lifecycle: lifecycle === "queued" ? { state: lifecycle } : {
      state: lifecycle, workerId: owner, claimedAt: NOW, heartbeatAt: NOW,
    },
    claimGeneration: currentClaim.claimGeneration,
    version: 5,
    ...(cancelRequested ? { cancelRequested: true } : {}),
    ...(pauseRequested ? { pause: { state: "requested", commandId: UUID_1, requestedAt: NOW, origin: "operator" } } : {}),
  });
}

type FenceConnection = Parameters<typeof createWriteIntentRows>[0];
type FenceReads = FenceConnection["writeReads"];
type FenceFactory = (connection: FenceConnection) => {
  fenceRefusal: (writeIntent: typeof intent, claim: RunClaimToken) => unknown;
};

function observeFence(factory: FenceFactory, writeReads: FenceReads, claim: RunClaimToken) {
  const unexpectedStorageCall = (): never => { throw new Error("fence admission accessed a write row"); };
  const rows = factory({
    writeReads,
    authorityWrite: unexpectedStorageCall,
    prepare: unexpectedStorageCall,
    parseNativeRow: unexpectedStorageCall,
    readRecord: unexpectedStorageCall,
    withAuthorityTransaction: unexpectedStorageCall,
    markAuthorityDirty: unexpectedStorageCall,
  });
  try {
    return { returned: rows.fenceRefusal(intent, claim) } as const;
  } catch (error) {
    return { threw: error } as const;
  }
}

function readPorts(input: Readonly<{
  run: RunRecord | undefined; slot: WorkerSlotRecord | undefined;
  authenticHome: boolean; error: Error | undefined;
}>): FenceReads {
  return {
    readRun: runId => runId === input.run?.envelope.runId ? input.run : undefined,
    workerSlot: workerId => workerId === input.slot?.workerId ? input.slot : undefined,
    authenticDescendantHome: (run, homeWorkflow) => input.authenticHome && run === input.run && homeWorkflow === home,
    assertCurrentExecution: () => {
      if (input.error !== undefined) throw input.error;
    },
  };
}

function diagnosticFor(scenario: Scenario) {
  const { worker, generation, lifecycle, cancelRequested, pauseRequested, attemptMatches, lineage, execution } = scenario;
  return {
    worker, presentedGeneration: generation, storedGeneration: currentClaim.claimGeneration, lifecycle,
    lineage, cancelRequested, pauseRequested, attemptMatches, execution,
    differingFactors: distanceFromAdmission(scenario),
  };
}

function checkOutcome(scenario: Scenario, observed: ReturnType<typeof observeFence>, expected: ReturnType<typeof expectedOutcome>) {
  const factors = diagnosticFor(scenario);
  const message = JSON.stringify(factors);
  if (expected === "threw") {
    expect("threw" in observed ? observed.threw : observed, message).toBe(executionFailure);
    return;
  }
  const expectedResult = { returned: expected === "admitted" ? undefined : { reason: expected } };
  try {
    expect(observed, message).toStrictEqual(expectedResult);
  } catch (error) {
    throw new FenceMismatch({ factors, expected: expectedResult, observed }, error);
  }
}

class FenceMismatch extends Error {
  constructor(readonly counterexample: {
    factors: ReturnType<typeof diagnosticFor>;
    expected: { returned: { reason: string } | undefined };
    observed: ReturnType<typeof observeFence>;
  }, cause: unknown) {
    super(`write fence admission mismatch: ${JSON.stringify(counterexample.factors)}`, { cause });
  }
}

function check(factory: FenceFactory) {
  const counts = { admitted: 0, lost: 0, "invalid-state": 0, threw: 0 };
  expect(scenarios).toHaveLength(2_880);
  const byDistance = [...scenarios].sort((left, right) => distanceFromAdmission(left) - distanceFromAdmission(right)
    || Number(left.execution !== "current") - Number(right.execution !== "current"));
  for (const scenario of byDistance) {
    const { worker, generation } = scenario;
    const claim = RunClaimTokenSchema.parse({
      workerId: worker === "same" ? owner : `${home}-worker-2`, claimGeneration: generation,
    });
    const observed = observeFence(factory, readPorts({ ...scenario, run: runFor(scenario) }), claim);
    const expected = expectedOutcome(scenario);
    checkOutcome(scenario, observed, expected);
    counts[expected]++;
  }
  expect(counts).toStrictEqual({ admitted: 2, lost: 2_738, "invalid-state": 138, threw: 2 });
}

const sourcePath = "src/backend/storage/sqlite/authority-repositories/write-intent-rows.ts";
const generationCheck = " || held.claimGeneration !== claim.claimGeneration";

function callableExport(value: unknown, name: string) {
  if (typeof value !== "object" || value === null) throw new Error(`missing fence mutation object for ${name}`);
  const method: unknown = Reflect.get(value, name);
  if (typeof method !== "function") throw new Error(`missing fence mutation method ${name}`);
  return method;
}

async function buildMutant(root: string): Promise<FenceFactory> {
  const sourceUrl = pathToFileURL(realpathSync(fileURLToPath(new URL(`../../../../../${sourcePath}`, import.meta.url)))).href;
  let patches = 0;
  const generation = await buildBackend(root, {
    entries: { fence: sourcePath },
    patch: (url, source) => {
      if (url !== sourceUrl) return source;
      expect(source.split(generationCheck)).toHaveLength(2);
      patches++;
      return source.replace(generationCheck, "");
    },
  });
  expect(patches).toBe(1);
  const bundle: unknown = await import(pathToFileURL(join(root, generation, "app", "fence.js")).href);
  const createRows = callableExport(bundle, "createWriteIntentRows");
  return connection => {
    const rows: unknown = Reflect.apply(createRows, undefined, [connection]);
    const fenceRefusal = callableExport(rows, "fenceRefusal");
    return { fenceRefusal: (writeIntent, claim): unknown => Reflect.apply(fenceRefusal, rows, [writeIntent, claim]) };
  };
}

it("checks every bounded write fence admission case", async () => {
  check(createWriteIntentRows);
  const cache = fileURLToPath(new URL("../../../../../node_modules/.cache/relay/", import.meta.url));
  mkdirSync(cache, { recursive: true });
  const root = mkdtempSync(join(cache, "fence-check-"));
  try {
    const mutant = await buildMutant(root);
    assert.throws(() => check(mutant), error => {
      if (!(error instanceof FenceMismatch)) return false;
      expect(error.counterexample).toStrictEqual({
        factors: {
          worker: "same", presentedGeneration: 1, storedGeneration: 2, lifecycle: "running",
          lineage: "root", cancelRequested: false, pauseRequested: false, attemptMatches: true,
          execution: "current", differingFactors: 1,
        },
        expected: { returned: { reason: "lost" } },
        observed: { returned: undefined },
      });
      return true;
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  check(createWriteIntentRows);
});

it("refuses a fence when the intent's run is missing", () => {
  const reads = readPorts({ run: undefined, slot: liveSlot, authenticHome: false, error: executionFailure });
  expect(observeFence(createWriteIntentRows, reads, currentClaim)).toStrictEqual({ returned: { reason: "lost" } });
});

it.each([
  { name: "an execution-loss cause", error: new Error("execution refused", { cause: executionLost }), lost: true },
  { name: "an aggregate failure", error: new AggregateError([executionLost], "execution check failed", { cause: executionLost }), lost: false },
  { name: "an untyped loss message", error: new Error("worker-execution-lost"), lost: false },
  { name: "an unrelated worker refusal", error: new WorkerControlRefusal("worker-start-failed"), lost: false },
])("classifies execution authority reporting $name", ({ error, lost }) => {
  const run = runFor({
    lifecycle: "running", lineage: "root", attemptMatches: true, cancelRequested: false, pauseRequested: false,
  });
  const observed = observeFence(createWriteIntentRows, readPorts({ run, slot: liveSlot, authenticHome: false, error }), currentClaim);
  if (lost) expect(observed).toStrictEqual({ returned: { reason: "lost" } });
  else expect("threw" in observed ? observed.threw : observed).toBe(error);
});
