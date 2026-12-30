import { randomUUID } from "node:crypto";
import { RunLifecycleRefusedError } from "../../../src/backend/runs/lifecycle/run-record-service.js";
import { readAttemptOrContinuationCheckpoint } from "../../../src/backend/storage/sqlite/run-continuation.js";
import { recordHistoricalRecover } from "../../support/helpers/backend/record-historical-recover.js";
import { createCommandKernel } from "../../../src/backend/runs/commands/command-kernel.js";
import { createWriteResolutionExecutor } from "../../../src/backend/runtime/writes/write-recovery.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../src/rules/identity/ids.js";
import { testRunService, testRunContinuation } from "../../support/fixtures/run-lifecycle-fixtures.js";
import { UNSTORED_CONFIG_IDENTITY } from "../../support/fixtures/intake-kernel-seams.js";
import { unusedWorkerPool } from "../../support/helpers/backend/unused-worker-pool.js";
import assert from "node:assert/strict";
import { createReceiptService } from "../../../src/backend/runs/trust/receipt-service.js";
import { afterEach, it } from "vitest";
import { createReferenceCheckWriteWorld } from "../../support/helpers/backend/reference-check-write-world.js";
import { sessionFactoryHarness } from "../../support/helpers/phase1f-executor-harness.js";
import { ELECTION_FIELDS, ELECTION_ROSTER_ID, PayRulePlanSchema } from "../../../src/models/workflows/kronos-pay-rule/election.js";
import { PayRuleResultSchema } from "../../../src/models/workflows/kronos-pay-rule/result.js";
import { RunRecordSchema } from "../../../src/models/run/record.js";
import { RunTerminalEvidenceResultSchema } from "../../../src/models/run/result.js";
import { TransactionOutcomeSchema } from "../../../src/rules/write-safety/write-safety.js";
import { payRuleHistoryDigest } from "../../../src/rules/kronos/pay-rule-verdict.js";
import { PayRuleReadSchema, PEOPLE_DISPLAYED_EID, type PayRuleTarget } from "../../../src/models/ui/new-kronos-pay-rule.js";
import { NewKronosTimecardDriverSchema } from "../../../src/models/ui/new-kronos-timecard.js";
import { assertMintedMutationCapability } from "../../../src/workflow-kit/mutation-capability.js";
import { payRuleDescriptor as descriptor, payRuleStores } from "../../support/fixtures/integration/pay-rule-executor.js";

const world = createReferenceCheckWriteWorld(payRuleStores);
afterEach(world.cleanup);
const input = { emplId: "10000001" };
const before = { code: "SX-8-CT-30", effectiveDate: "2025-07-01" };
const older = { code: "SX-8-OT-30", effectiveDate: "2024-07-01" };
const saved = { code: "SX-8-OT-30", effectiveDate: "2026-07-01" };

type Outcome = "ended" | "change" | "already-set" | "wrong-person" | "conflict" | "lost" | "absent" | "unverified";
type Recovery = { visible: boolean; history?: typeof before[]; rows?: typeof before[]; onSave?: () => Promise<void>; wrongProbe?: boolean; probeRows?: typeof before[]; unavailable?: boolean };

function requirePeople(recovery: Recovery) {
  if (recovery.unavailable === true) throw new Error("People page unavailable");
}

function people(outcome: Outcome, events: string[], recovery: Recovery, reverse: boolean) {
  const current = reverse ? { ...before, code: saved.code } : before;
  const proposed = reverse ? { ...saved, code: before.code } : saved;
  const readHistory = () => recovery.history ?? [older, current];
  const assignmentEnd = (bound: boolean) => outcome === "ended" && !bound ? "2026-06-30" : "2026-12-31";
  return NewKronosTimecardDriverSchema.parse({
    system: "new-kronos",
    readCompensationWorkHistory: async () => assert.fail("Unexpected compensation history"),
    searchEmployee: async () => assert.fail("unexpected timecard search"),
    readSeparationTimecard: async () => assert.fail("unexpected timecard read"),
    read: async (id: string) => {
      assert.equal(id, PEOPLE_DISPLAYED_EID);
      events.push("identity");
      return outcome === "wrong-person" ? "10000002" : input.emplId;
    },
    readPayRules: async (target: PayRuleTarget) => {
      const bound = "historyDigest" in target;
      events.push(bound ? "probe" : "history");
      requirePeople(recovery);
      const reads = events.filter(event => event === "probe").length;
      assert.equal(target.emplId, input.emplId);
      const confirmed = outcome === "already-set" || (events.includes("save") && outcome !== "absent" && recovery.visible && !(outcome === "unverified" && reads >= 3));
      const history = readHistory();
      const rows = outcome === "conflict" ? [{ ...saved, code: "SX-8-CT-30" }] : confirmed ? recovery.rows ?? [...history, proposed] : history;
      return PayRuleReadSchema.parse({ emplId: bound && recovery.wrongProbe ? "10000002" : input.emplId, observedAt: "2026-08-01T12:00:00.000Z",
        assignment: { start: "2024-01-01", end: assignmentEnd(bound) },
        rows: bound ? recovery.probeRows ?? rows : rows });
    },
    stagePayRule: async (target: PayRuleTarget) => {
      assert.deepEqual(target, { ...input, currentPayRule: current.code, newPayRule: proposed.code,
        effectiveDate: saved.effectiveDate, historyDigest: payRuleHistoryDigest(target, readHistory()) });
      events.push("prepare");
      return target;
    },
    savePayRule: async (target: PayRuleTarget, mutation: unknown) => {
      assertMintedMutationCapability(mutation);
      assert.equal(target.newPayRule, proposed.code);
      assert.equal(events.includes("save"), false);
      events.push("save");
      await recovery.onSave?.();
      if (outcome === "lost") throw new Error("lost after dispatch");
    },
  });
}

async function fixture(outcome: Outcome = "change", election = "CASH", reverse = false) {
  const events: string[] = [];
  const recovery: Recovery = { visible: outcome !== "lost" };
  const sessions = sessionFactoryHarness({ "new-kronos": () => people(outcome, events, recovery, reverse) });
  const f = await world.fixture(descriptor, sessions);
  const roster = (ct: boolean) => f.spreadsheet(ct ? "Comp time" : "Elections", "Represented", ELECTION_FIELDS, [
    [input.emplId, "Example, Alex", "SX", ct ? saved.code : before.code, ct ? "OT" : "CT", ct ? "CT" : election, ""],
  ]);
  const original = roster(reverse);
  let alternate: typeof original | undefined;
  const run = async (dryRun = false, changed = false) => {
    const sheet = changed ? alternate ??= roster(!reverse) : original;
    const started = f.start(input, [{ ...sheet, typeId: ELECTION_ROSTER_ID }], dryRun);
    const settled = await f.execute(started);
    const { runId } = started.envelope;
    const authority = f.database.authority;
    return { runId, started, lifecycle: settled.lifecycle.state, failures: authority.failures.listByRun(runId).map(failure => failure.summary),
      result: authority.runResults.get(runId)?.result.value, intents: authority.writeIntents.listByRun(runId).map(intent => intent.status) };
  };
  return { ...f, diagnostics: f.events, events, run, sessions, recovery, resume: f.execute };
}

it.each(["cancelled", "invalid"])("keeps the first election when the next employee is %s", async outcome => {
  const f = await fixture();
  const sheet = f.spreadsheet("Two elections", "Represented", ELECTION_FIELDS, [
    [input.emplId, "Example, Alex", "SX", before.code, "CT", "CASH", ""],
    ["10000002", "Example, Robin", "SX", before.code, "CT", outcome === "invalid" ? 42 : "CASH", ""],
  ]);
  const picks = [{ ...sheet, typeId: ELECTION_ROSTER_ID }];
  const first = f.start(input, picks);
  await f.execute(first);
  const next = f.start({ emplId: "10000002" }, picks);
  if (outcome === "cancelled") assert.equal(f.cancel(next).state, "applied");
  else await f.execute(next);
  const state = f.current(next).lifecycle;
  assert.ok(state.state === "terminal" && state.outcome === (outcome === "cancelled" ? "cancelled" : "failed"));
  if (outcome === "invalid") assert.equal(f.database.authority.failures.listByRun(next.envelope.runId)[0]?.nodeId, "election-plan");
  assert.equal(PayRuleResultSchema.parse(f.database.authority.runResults.get(first.envelope.runId)?.result.value).state, "updated");
  assert.deepEqual(f.database.authority.writeIntents.listByRun(next.envelope.runId), []);
  assert.deepEqual(f.events, ["history", "probe", "prepare", "identity", "save", "probe", "probe"]);
});

it.each(["NONE", "CASH"])("keeps personal fields out of election observations for %s", async election => {
  const f = await fixture("change", election);
  const result = await f.run();
  assert.deepEqual(result.failures, []);
  const observations = f.diagnostics(result.started).flatMap(({ payload }) =>
    payload.kind === "span" && payload.event.t === "data.observed" ? payload.event.points : []);
  assert.ok(observations.some(point => point.field === "reason"));
  assert.doesNotMatch(JSON.stringify(observations), /Example, Alex|10000001|SX-8-(?:CT|OT)-30/u);
});

it.each(["NONE", "CACH", "CT"])("kronos-pay-rule/election skips %s before any Kronos operation", async election => {
  const f = await fixture("change", election);
  const result = await f.run();
  assert.deepEqual(result.failures, []);
  assert.equal(PayRuleResultSchema.parse(result.result).state, "skipped");
  assert.deepEqual(f.events, []);
  assert.deepEqual(result.intents, []);
  const runId = randomUUID();
  assert.ok(result.started.runNumber !== undefined);
  const resumed = RunRecordSchema.parse({
    ...result.started, runNumber: result.started.runNumber + 1, envelope: { ...result.started.envelope, runId, attempt: 2, retryOf: result.runId,
      traceId: `${descriptor.code}-090000-${runId.slice(0, 4)}`, startAt: "election-route" },
  });
  assert.equal(f.database.authority.runs.enqueue(resumed).state, "inserted");
  const settled = await f.resume(resumed);
  assert.ok(settled.lifecycle.state === "terminal" && settled.lifecycle.outcome === "done");
  assert.equal(PayRuleResultSchema.parse(f.database.authority.runResults.get(resumed.envelope.runId)?.result.value).state, "skipped");
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.database.authority.writeIntents.listByRun(resumed.envelope.runId), []);
});

it("kronos-pay-rule/transaction previews the staged date and code without crossing the write fence", async () => {
  const f = await fixture();
  const result = await f.run(true);
  assert.deepEqual(result.failures, []);
  assert.deepEqual(f.events, ["history", "probe", "prepare", "identity"]);
  assert.deepEqual(f.database.authority.writeIntents.countDryRunEvidenceByRun(result.runId),
    { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
});

it("kronos-pay-rule/transaction saves once and requires two fresh readbacks", async () => {
  const f = await fixture();
  const result = await f.run();
  assert.deepEqual(result.failures, []);
  assert.deepEqual(f.events, ["history", "probe", "prepare", "identity", "save", "probe", "probe"]);
  assert.deepEqual(result.intents, ["committed"]);
  const value = PayRuleResultSchema.parse(result.result);
  assert.equal(value.state, "updated");
  assert.equal(value.receipt?.payRule, saved.code);
  const receipts = createReceiptService({ database: f.database, runReader: f.lifecycle, descriptors: [descriptor] });
  assert.equal(receipts.ensureReceipt(result.runId).result, "verified-done");
  const replay = await f.run();
  assert.deepEqual(replay.failures, []);
  assert.equal(f.events.filter(event => event === "save").length, 1);
  assert.equal(PayRuleResultSchema.parse(replay.result).state, "already-set");
  assert.deepEqual(PayRuleResultSchema.parse(replay.result).receipt, value.receipt);
  assert.deepEqual(replay.intents, []);
  const { runCheckpoints, runResults, writeIntents } = f.database.authority;
  const [intent] = writeIntents.listByRun(result.runId);
  assert.ok(intent?.status === "committed");
  const publication = writeIntents.getPublication(intent.writeIntentId);
  assert.ok(publication);
  const { workflow, itemId, attempt } = replay.started.envelope;
  const checkpoint = runCheckpoints.listByAttempt(workflow, itemId, "save-rule", attempt).find(row => row.runId === replay.runId);
  assert.equal(checkpoint, undefined);
  assert.deepEqual(runCheckpoints.latest(workflow, itemId, "save-rule"), publication.checkpoint);
  assert.deepEqual(writeIntents.getPublication(intent.writeIntentId), publication);
  assert.equal(PayRuleResultSchema.parse(runResults.get(result.runId)?.result.value).state, "updated");
});

it("kronos-pay-rule/already-set reuses a single matching entry without a second save", async () => {
  const f = await fixture("already-set");
  const result = await f.run();
  assert.deepEqual(result.failures, []);
  assert.equal(PayRuleResultSchema.parse(result.result).state, "already-set");
  assert.deepEqual(f.events, ["history", "probe"]);
  assert.deepEqual(result.intents, []);
  const intent = f.database.authority.writeIntents.findByPermanentKey("new-kronos", "new-kronos:pay-rule|10000001|2026-07-01");
  assert.equal(intent?.status, "observed-present");
});

it.each([
  ["change", false], ["change", true], ["already-set", false], ["already-set", true],
] as const)("checks the %s receipt against the requested election (CT first %s)", async (outcome, reverse) => {
  const f = await fixture(outcome, "CASH", reverse);
  const first = await f.run();
  assert.deepEqual(first.failures, []);
  const history = readAttemptOrContinuationCheckpoint(f.database.authority, first.started.envelope, "rule-history");
  assert.ok(history?.provenance.some(fact => fact.source === "live" && fact.path === (outcome === "change" ? "existing" : "existing.kind")));
  const events = [...f.events];
  const { writeIntents, runCheckpoints } = f.database.authority;
  const retained = () => writeIntents.findByPermanentKey("new-kronos", "new-kronos:pay-rule|10000001|2026-07-01");
  const receipt = retained();
  assert.equal(receipt?.status, outcome === "change" ? "committed" : "observed-present");
  assert.deepEqual((await f.run(true)).failures, []);
  const reused = await f.run();
  assert.deepEqual(reused.failures, []);
  assert.deepEqual(PayRuleResultSchema.parse(reused.result).receipt, PayRuleResultSchema.parse(first.result).receipt);
  assert.equal(PayRuleResultSchema.parse(reused.result).state, "already-set");
  const run = reused.started.envelope;
  assert.equal(runCheckpoints.listByAttempt(run.workflow, run.itemId, "save-rule", run.attempt).find(row => row.runId === reused.runId), undefined);
  assert.deepEqual(retained(), receipt);
  for (const dryRun of [true, false]) {
    const changed = await f.run(dryRun, true);
    const { workflow, itemId, attempt } = changed.started.envelope;
    const checkpoints = (node: string) => runCheckpoints.listByAttempt(workflow, itemId, node, attempt).filter(row => row.runId === changed.runId);
    const plan = PayRulePlanSchema.parse(checkpoints("election-plan")[0]?.output.value);
    assert.ok(plan.state === "change");
    assert.equal(plan.target.newPayRule, reverse ? saved.code : before.code);
    assert.deepEqual(checkpoints("save-rule"), []);
    assert.ok(changed.failures.length);
    assert.equal(RunTerminalEvidenceResultSchema.parse(changed.result).kind, "failed-evidence");
    assert.deepEqual(changed.intents, []);
    assert.deepEqual(retained(), receipt);
  }
  assert.deepEqual(f.events, [...events, "history", "probe", "history", "probe", "history", "history"]);
});

it("refuses ended history even if a later probe would cover the election with identical rows", async () => {
  const f = await fixture("ended");
  const result = await f.run();
  assert.equal(f.database.authority.failures.listByRun(result.runId)[0]?.nodeId, "rule-history");
  assert.deepEqual(f.events, ["history"]);
  assert.deepEqual(f.database.authority.writeIntents.countDryRunEvidenceByRun(result.runId),
    { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
});

it.each(["conflict", "wrong-person"] as const)("kronos-pay-rule/transaction refuses %s before the fence", async outcome => {
  const f = await fixture(outcome);
  const result = await f.run();
  assert.ok(result.failures.length);
  assert.ok(!f.events.includes("save"));
  assert.deepEqual(result.intents, []);
  assert.equal(RunTerminalEvidenceResultSchema.parse(result.result).kind, "failed-evidence");
  assert.equal(PayRuleResultSchema.safeParse(result.result).success, false);
});

it.each(["lost", "absent", "unverified"] as const)("kronos-pay-rule/uncertain parks a %s save without retry", async outcome => {
  const f = await fixture(outcome);
  const result = await f.run();
  assert.equal(result.lifecycle, "parked-write");
  assert.deepEqual(result.intents, ["parked"]);
  assert.equal(result.result, undefined);
  await assert.rejects(f.run(), /active-run-exists/u);
  assert.equal(f.events.filter(event => event === "save").length, 1);
});

it.each([
  { rows: [older, { ...before, effectiveDate: "2025-07-02" }, saved] },
  { rows: [before, saved] },
  { rows: [{ ...older, code: before.code }, before, saved] },
  { rows: [{ ...older, effectiveDate: "2023-07-01" }, older, before, saved] },
  { rows: [older, older, before, saved] },
  { rows: [older, saved] },
  { rows: [saved] },
  { rows: [older, { ...before, code: "SX-8-CT-60" }, saved] },
  { rows: [older, before, before, saved] },
  { rows: [older, before, saved, saved] },
])("rejects absence resolution after a lost Save and settles on a positive recheck (%o)", async ({ rows }) => {
  const f = await fixture("lost");
  const result = await f.run();
  const opens = f.sessions.opens();
  const { workflow, itemId, attempt } = result.started.envelope;
  const snapshots = f.database.authority.runCheckpoints.listByAttempt(workflow, itemId, "rule-history", attempt);
  assert.equal(snapshots.length, 1);
  const reviewed = PayRulePlanSchema.parse(f.database.authority.runCheckpoints.listByAttempt(workflow, itemId, "election-plan", attempt)[0]?.output.value);
  assert.ok(reviewed.state === "change");
  assert.deepEqual(snapshots[0]?.output.value, { historyDigest: payRuleHistoryDigest(reviewed.target, [older, before]), existing: null });
  const parked = f.database.authority.runs.get(result.runId);
  assert.ok(parked?.lifecycle.state === "parked-write");
  const intent = f.database.authority.writeIntents.get(parked.lifecycle.writeIntentId);
  assert.ok(intent?.status === "parked");
  const descriptors = { resolve: (id: string) => id === descriptor.id ? descriptor : undefined };
  const ids = { uuid: randomUUID };
  const kernel = createCommandKernel({
    authority: f.database, lifecycle: testRunService(f.database, f.clock), clock: f.clock, ids, appVersion: "0.1.0",
    descriptors, configIdentity: UNSTORED_CONFIG_IDENTITY, workerRuntime: { pool: unusedWorkerPool() },
    writeResolution: createWriteResolutionExecutor({ ids, descriptors, continuation: testRunContinuation(f.database, f.clock) }),
  });
  const command = (type: "resolve-write-absent" | "recheck-write", current: typeof parked) => kernel.execute({
    commandId: randomUUID(), requestedAt: f.clock.now().toISOString(), requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    source: "dashboard", family: "run", type,
    target: { runId: parked.envelope.runId, expectedVersion: current.version, writeIntentId: intent.writeIntentId,
      intentGeneration: intent.generation, writeAttemptId: intent.currentAttemptId, bindingProofDigest: intent.bindingProofDigest },
    payload: { occurrenceKeyDigest: intent.idempotencyKeyDigest, ...(type === "recheck-write" ? { operatorConfirmedSaved: true } : {}) },
  });
  const resolution = command("resolve-write-absent", parked);
  assert.ok(resolution.state === "rejected" && resolution.code === "policy-refused");
  assert.equal(f.events.filter(event => event === "save").length, 1);
  assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), intent);
  assert.deepEqual(f.database.authority.runs.get(result.runId), parked);
  assert.equal(command("recheck-write", parked).state, "applied");
  const queued = f.database.authority.runs.get(result.runId);
  assert.ok(queued);
  const held = await f.resume(queued);
  assert.equal(held.lifecycle.state, "parked-write");
  const stillParked = f.database.authority.writeIntents.get(intent.writeIntentId);
  assert.ok(stillParked?.status === "parked");
  assert.equal(stillParked.generation, intent.generation);
  assert.equal(stillParked.currentAttemptId, intent.currentAttemptId);
  assert.equal(f.events.filter(event => event === "save").length, 1);
  f.recovery.visible = true;
  f.recovery.rows = rows;
  assert.equal(command("recheck-write", held).state, "applied");
  const corrupt = f.database.authority.runs.get(result.runId);
  assert.ok(corrupt);
  const refused = await f.resume(corrupt);
  assert.equal(refused.lifecycle.state, "parked-write");
  assert.equal(f.database.authority.writeIntents.get(intent.writeIntentId)?.status, "parked");
  assert.equal(f.events.filter(event => event === "save").length, 1);
  assert.equal(f.database.authority.runResults.get(result.runId), undefined);
  f.recovery.rows = [saved, before, older];
  assert.equal(command("recheck-write", refused).state, "applied");
  const ready = f.database.authority.runs.get(result.runId);
  assert.ok(ready);
  const settled = await f.resume(ready);
  assert.equal(settled.lifecycle.state, "terminal");
  assert.ok(f.sessions.opens() >= opens + 3);
  assert.deepEqual(f.events, ["history", "probe", "prepare", "identity", "save", "probe", "probe", "probe"]);
  assert.equal(PayRuleResultSchema.parse(f.database.authority.runResults.get(result.runId)?.result.value).state, "updated");
  assert.equal(f.database.authority.writeIntents.get(intent.writeIntentId)?.status, "committed");
  assert.equal(f.events.filter(event => event === "save").length, 1);
  assert.deepEqual(f.database.authority.runCheckpoints.listByAttempt(workflow, itemId, "rule-history", attempt), snapshots);
  const committed = f.database.authority.writeIntents.get(intent.writeIntentId);
  const publication = f.database.authority.writeIntents.getPublication(intent.writeIntentId);
  assert.ok(committed?.status === "committed" && publication);
  assert.equal(TransactionOutcomeSchema.parse(publication.checkpoint.output.value).proofSource, "operator-attestation");
  const receipts = createReceiptService({ database: f.database, runReader: f.lifecycle, descriptors: [descriptor] });
  assert.equal(receipts.ensureReceipt(result.runId).result, "operator-confirmed");
  const replay = await f.run();
  assert.deepEqual(replay.failures, []);
  assert.equal(PayRuleResultSchema.parse(replay.result).state, "already-set");
  assert.deepEqual(PayRuleResultSchema.parse(replay.result).receipt,
    PayRuleResultSchema.parse(f.database.authority.runResults.get(result.runId)?.result.value).receipt);
  assert.deepEqual(replay.intents, []);
  assert.deepEqual(f.database.authority.writeIntents.get(intent.writeIntentId), committed);
  assert.deepEqual(f.database.authority.writeIntents.getPublication(intent.writeIntentId), publication);
  assert.equal(f.events.filter(event => event === "save").length, 1);
});

it.each([
  { reason: "deleted", rows: [older, before] },
  { reason: "missing then restored", rows: [older, before], probeRows: [older, before, saved] },
  { reason: "elected then changed", rows: [older, before, saved], probeRows: [older, before, { ...saved, code: before.code }] },
  { reason: "opposite", rows: [older, before, { ...saved, code: before.code }] },
  { reason: "duplicate", rows: [older, before, saved, saved] },
  { reason: "wrong employee", rows: [older, before, saved] },
  { reason: "previously observed then deleted", rows: [older, before] },
])("refuses retained pay rule reuse with a $reason row in People", async ({ reason, rows, probeRows }) => {
  const observed = reason === "previously observed then deleted";
  const f = await fixture(observed ? "already-set" : "change");
  const original = await f.run();
  assert.equal(PayRuleResultSchema.parse(original.result).state, observed ? "already-set" : "updated");
  const { writeIntents, runCheckpoints } = f.database.authority;
  const retained = () => writeIntents.findByPermanentKey("new-kronos", "new-kronos:pay-rule|10000001|2026-07-01");
  const intent = retained();
  assert.ok(intent);
  const publication = writeIntents.getPublication(intent.writeIntentId);
  const events = [...f.events];
  f.recovery.rows = rows;
  f.recovery.wrongProbe = reason === "wrong employee";
  if (probeRows !== undefined) f.recovery.probeRows = probeRows;
  for (const dryRun of [false, true]) {
    const next = await f.run(dryRun);
    assert.ok(next.failures.length);
    assert.equal(RunTerminalEvidenceResultSchema.parse(next.result).kind, "failed-evidence");
    assert.equal(PayRuleResultSchema.safeParse(next.result).success, false);
    const { workflow, itemId, attempt } = next.started.envelope;
    assert.deepEqual(runCheckpoints.listByAttempt(workflow, itemId, "save-rule", attempt).filter(row => row.runId === next.runId), []);
    assert.deepEqual(writeIntents.countDryRunEvidenceByRun(next.runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
    assert.deepEqual(retained(), intent);
    assert.deepEqual(writeIntents.getPublication(intent.writeIntentId), publication);
  }
  const reads = reason === "opposite" || reason === "duplicate" ? ["history"] : ["history", "probe"];
  assert.deepEqual(f.events, [...events, ...reads, ...reads]);
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type TransactionContext = Parameters<Fixture["writeSequencer"]["executeTransaction"]>[0];

async function stopAfterSettlement(f: Fixture, lostClaim: boolean) {
  const execute = f.writeSequencer.executeTransaction.bind(f.writeSequencer);
  let stopped: TransactionContext | undefined;
  f.writeSequencer.executeTransaction = async context => {
    await execute(context);
    stopped = context;
    if (lostClaim) throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
    throw new Error("Result unavailable after settlement");
  };
  const first = await f.run();
  f.writeSequencer.executeTransaction = execute;
  assert.ok(stopped);
  const { writeIntents, runCheckpoints } = f.database.authority;
  const [intent] = writeIntents.listByRun(first.runId);
  assert.ok(intent?.status === "committed");
  const publication = writeIntents.getPublication(intent.writeIntentId);
  assert.ok(publication);
  const { workflow, itemId, attempt } = first.started.envelope;
  const checkpoints = () => runCheckpoints.listByAttempt(workflow, itemId, "save-rule", attempt);
  const unchanged = () => {
    assert.deepEqual(checkpoints(), [publication.checkpoint]);
    assert.deepEqual(writeIntents.get(intent.writeIntentId), intent);
    assert.deepEqual(writeIntents.getPublication(intent.writeIntentId), publication);
    assert.equal(f.events.filter(event => event === "save").length, 1);
  };
  unchanged();
  return { first, claim: stopped.claim, intent, publication, unchanged, events: [...f.events] };
}

it("retains the confirmed Save when a restarted claim cannot reopen People", async () => {
  const f = await fixture();
  const { first, claim, intent, unchanged, events } = await stopAfterSettlement(f, true);
  assert.equal(f.database.authority.runResults.get(first.runId), undefined);
  assert.equal(f.lifecycle.requeue({ commandId: randomUUID(), runId: first.runId, expectedVersion: f.current(first.started).version,
    claim, cause: "recovery" }).state, "applied");
  f.clock.advanceWall(1_000);
  f.recovery.unavailable = true;
  const resumed = await f.resume(f.current(first.started));
  assert.ok(resumed.claimGeneration > claim.claimGeneration);
  assert.ok(resumed.lifecycle.state === "terminal" && resumed.lifecycle.outcome === "failed");
  assert.deepEqual(f.database.authority.writeIntents.listByRun(first.runId), [intent]);
  assert.deepEqual(f.events, [...events, "history"]);
  unchanged();
});

it("refuses a substituted history digest on a requeued committed Save before publishing a checkpoint", async () => {
  const f = await fixture();
  const { first, claim, unchanged, events } = await stopAfterSettlement(f, true);
  const { runId, workflow, itemId, attempt } = first.started.envelope;
  const { runs, runCheckpoints, failures } = f.database.authority;
  const checkpoints = () => runCheckpoints.listByRunAttempt(workflow, itemId, runId, attempt);
  const original = checkpoints();
  assert.equal(f.lifecycle.requeue({ commandId: randomUUID(), runId, expectedVersion: f.current(first.started).version,
    claim, cause: "recovery" }).state, "applied");
  const now = f.clock.now().toISOString();
  assert.equal(runs.injectCheckpointPatches({ runId, expectedVersion: f.current(first.started).version, now,
    patches: [{ nodeId: "rule-history", fieldPath: "historyDigest", value: "0".repeat(64), correctedAt: now, reason: "Synthetic correction" }] }).state, "applied");
  const resumed = await f.resume(f.current(first.started));
  assert.deepEqual(checkpoints(), original);
  assert.ok(resumed.lifecycle.state === "terminal" && resumed.lifecycle.outcome === "failed");
  assert.match(failures.listByRun(runId)[0]?.summary ?? "", /injected correction names node "rule-history"/u);
  assert.deepEqual(f.events, events);
  unchanged();
});

it.each(["another run", "an unsettled claim"] as const)("never claims a pay rule from %s while People is unavailable", async source => {
  const f = await fixture();
  const execute = f.writeSequencer.executeTransaction.bind(f.writeSequencer);
  let claim: TransactionContext["claim"] | undefined;
  if (source === "an unsettled claim") f.writeSequencer.executeTransaction = async context => {
    claim = context.claim;
    throw new RunLifecycleRefusedError({ state: "refused", refusal: { reason: "lost" } });
  };
  const first = await f.run();
  f.writeSequencer.executeTransaction = execute;
  assert.equal(claim === undefined, source === "another run");
  const retained = f.database.authority.writeIntents.findByPermanentKey("new-kronos", "new-kronos:pay-rule|10000001|2026-07-01");
  const events = [...f.events];
  f.recovery.unavailable = true;
  let runId = first.runId;
  if (claim === undefined) runId = (await f.run()).runId;
  else {
    assert.equal(f.lifecycle.requeue({ commandId: randomUUID(), runId, expectedVersion: f.current(first.started).version,
      claim, cause: "recovery" }).state, "applied");
    await f.resume(f.current(first.started));
  }
  const settled = f.database.authority.runs.get(runId);
  assert.ok(settled?.lifecycle.state === "terminal" && settled.lifecycle.outcome === "failed");
  assert.equal(PayRuleResultSchema.safeParse(f.database.authority.runResults.get(runId)?.result.value).success, false);
  assert.deepEqual(f.database.authority.writeIntents.countDryRunEvidenceByRun(runId), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
  assert.deepEqual(f.database.authority.writeIntents.findByPermanentKey("new-kronos", "new-kronos:pay-rule|10000001|2026-07-01"), retained);
  assert.equal(f.events.filter(event => event === "save").length, source === "another run" ? 1 : 0);
  assert.deepEqual(f.events, [...events, "history"]);
});

function successorOf(f: Fixture, source: ReturnType<Fixture["current"]>, mode: "recover" | "retry") {
  const { runId } = source.envelope;
  assert.ok(source.lifecycle.state === "terminal" && source.lifecycle.outcome === "failed");
  const result = mode === "retry" ? f.retry(source) : recordHistoricalRecover(f, descriptor, {
    commandId: randomUUID(), family: "run", type: "recover-run", source: "dashboard", requestedBy: LOCAL_OPERATOR_ACTOR_ID,
    requestedAt: f.clock.now().toISOString(), target: { runId, expectedVersion: source.version },
  });
  assert.ok(result.state === "applied");
  const [id] = result.affectedTargets.flatMap(target => target.family === "run" && target.runId !== runId ? [target.runId] : []);
  assert.ok(id);
  const next = f.database.authority.runs.get(id);
  assert.ok(next && next.envelope.retryOf === runId);
  return { next, id };
}

async function successor(f: Fixture, mode: "recover" | "retry") {
  const { first, intent, publication, unchanged, events } = await stopAfterSettlement(f, false);
  const { next, id } = successorOf(f, f.current(first.started), mode);
  const authority = f.database.authority;
  if (mode === "recover") {
    assert.deepEqual(readAttemptOrContinuationCheckpoint(authority, next.envelope, "save-rule"), publication.checkpoint);
  } else assert.equal(next.envelope.continuation, undefined);
  return { next, id, authority, intent, publication, unchanged, events };
}

it("refuses a changed history digest before replaying a continued pay rule transaction", async () => {
  const f = await fixture();
  const { next, id, authority, unchanged, events } = await successor(f, "recover");
  const { envelope } = next;
  const history = readAttemptOrContinuationCheckpoint(authority, envelope, "rule-history");
  assert.ok(history && history.runId === envelope.retryOf);
  const { operationSources: _sources, observationOrigins: _origins, ...record } = history;
  authority.runCheckpoints.insert({ ...record, runId: id, attempt: envelope.attempt, claimGeneration: 1,
    output: { ...history.output, value: { historyDigest: "0".repeat(64), existing: null } } });
  const settled = await f.resume(next);
  assert.ok(settled.lifecycle.state === "terminal" && settled.lifecycle.outcome === "failed");
  const [failure] = authority.failures.listByRun(id);
  assert.ok(failure?.code === "RUN_CONTINUATION_REFUSED");
  assert.match(failure.summary, /run-continuation-transaction-input-mismatch/u);
  assert.deepEqual(authority.runCheckpoints.listByAttempt(envelope.workflow, envelope.itemId, "save-rule", envelope.attempt), []);
  assert.deepEqual(authority.writeIntents.countDryRunEvidenceByRun(id), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
  assert.deepEqual(f.events, events);
  unchanged();
});

it.each(["recover", "retry"] as const)("preserves the original pay rule publication on %s after settlement", async mode => {
  const f = await fixture();
  const { next, id, authority, intent, publication, unchanged, events } = await successor(f, mode);
  const { envelope } = next;
  const settled = await f.resume(next);
  assert.ok(settled.lifecycle.state === "terminal" && settled.lifecycle.outcome === "done");
  const value = PayRuleResultSchema.parse(authority.runResults.get(id)?.result.value);
  assert.equal(value.state, mode === "recover" ? "updated" : "already-set");
  assert.deepEqual(value.receipt, intent.completionProof.value);
  assert.deepEqual(authority.writeIntents.countDryRunEvidenceByRun(id), { writeIntents: 0, writeAttempts: 0, confirmedOperations: 0 });
  const own = authority.runCheckpoints.listByAttempt(envelope.workflow, envelope.itemId, "save-rule", envelope.attempt);
  if (mode === "recover") {
    assert.deepEqual(own, []);
    assert.deepEqual(f.events, events);
  } else {
    assert.deepEqual(own, []);
    assert.deepEqual(authority.runCheckpoints.latest(envelope.workflow, envelope.itemId, "save-rule"), publication.checkpoint);
    assert.deepEqual(f.events, [...events, "history", "probe"]);
  }
  unchanged();
});

it("refuses independent transaction admission during an attempted and parked pay rule Save", async () => {
  const f = await fixture("lost");
  const execute = f.writeSequencer.executeTransaction.bind(f.writeSequencer);
  let other: TransactionContext | undefined;
  f.writeSequencer.executeTransaction = async context => {
    other = context;
    throw new Error("Stop before admission");
  };
  const independent = await f.run();
  assert.ok(other);
  const context = other;
  f.writeSequencer.executeTransaction = execute;
  const { writeIntents } = f.database.authority;
  const refused: string[] = [];
  const refuse = async (status: "attempting" | "parked") => {
    const intent = writeIntents.findByPermanentKey("new-kronos", "new-kronos:pay-rule|10000001|2026-07-01");
    assert.ok(intent && intent.status === status);
    const events = [...f.events];
    await assert.rejects(execute(context), status === "attempting" ? /mid-submit/u : /is parked/u);
    assert.deepEqual(f.events, events);
    assert.deepEqual(writeIntents.get(intent.writeIntentId), intent);
    assert.deepEqual(writeIntents.listByRun(independent.runId), []);
    refused.push(status);
  };
  f.recovery.onSave = () => refuse("attempting");
  const owner = await f.run();
  assert.equal(owner.lifecycle, "parked-write");
  await refuse("parked");
  assert.deepEqual(refused, ["attempting", "parked"]);
  assert.equal(f.events.filter(event => event === "save").length, 1);
});
