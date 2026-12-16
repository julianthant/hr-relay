import assert from "node:assert/strict";
import { afterEach, describe, it } from "vitest";
import { createAuthorityAccountingTestWorld } from "../../../support/helpers/backend/authority-accounting-world.js";
import { COMMAND_FIXTURES } from "../../../support/fixtures/phase1c-command-fixtures.js";
import { CONFIG_SNAPSHOT, GATE_RESULT, HASH_B, LATER, NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN, RUN_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";

const world = createAuthorityAccountingTestWorld();
const { cleanup, openDatabase, prepareRunning, claimedWorkerId, terminalizeForTrust, terminalSuccessRequest,
  FAILURE_RECORD, DRY_RUN_SCENARIO_RESULT } = world;

const OTHER_RUN_ID = DRY_RUN_SCENARIO_RESULT.resultId;

afterEach(cleanup);

type Database = Awaited<ReturnType<typeof openDatabase>>;
type ImmutableCase = Readonly<{
  name: "dryRunScenarioResults" | "gateResults" | "configSnapshots";
  record: Readonly<Record<string, unknown>>;
  changed: Readonly<Record<string, unknown>>;
  key: string;
  prepare: (database: Database) => void;
}>;

const IMMUTABLE_CASES: readonly ImmutableCase[] = [
  { name: "dryRunScenarioResults", record: DRY_RUN_SCENARIO_RESULT, changed: { ...DRY_RUN_SCENARIO_RESULT, wallTimeMs: 1 },
    key: DRY_RUN_SCENARIO_RESULT.resultId, prepare: () => undefined },
  { name: "gateResults", record: GATE_RESULT, changed: { ...GATE_RESULT, checkpointFingerprint: HASH_B.replace(/.$/u, "0") },
    key: `${GATE_RESULT.runId}:${GATE_RESULT.gateId}`, prepare: database => {
      database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
      database.authority.runs.enqueue({ ...QUEUED_RUN, envelope: { ...QUEUED_RUN.envelope, runId: GATE_RESULT.runId } });
      database.authority.commands.insert(COMMAND_FIXTURES[0]);
    } },
  { name: "configSnapshots", record: CONFIG_SNAPSHOT, changed: { ...CONFIG_SNAPSHOT, capturedAt: LATER },
    key: CONFIG_SNAPSHOT.configSnapshotId, prepare: () => undefined },
];

describe("run evidence records reached through authority and withAuthorityTransaction", () => {
  it.each(IMMUTABLE_CASES)("$name: insert reads back, replays as existing and refuses different content", async ({ name, record, changed, key, prepare }) => {
    const database = await openDatabase();
    prepare(database);
    const inserted = database.withAuthorityTransaction(repositories => repositories[name].insert(record));
    assert.equal(inserted.state, "inserted");
    assert.deepEqual(database.authority[name].get(key), inserted.record);
    const replayed = database.authority[name].insert(record);
    assert.equal(replayed.state, "existing");
    assert.deepEqual(replayed.record, inserted.record);
    assert.throws(() => database.authority[name].insert(changed), /already exists with different content/u);
    assert.deepEqual(database.authority[name].get(key), inserted.record);
  });

  it("dryRunScenarioResults and gateResults list what was inserted", async () => {
    const database = await openDatabase();
    assert.deepEqual(database.authority.dryRunScenarioResults.list(), []);
    const scenario = database.authority.dryRunScenarioResults.insert(DRY_RUN_SCENARIO_RESULT);
    assert.deepEqual(database.authority.dryRunScenarioResults.list(), [scenario.record]);
    IMMUTABLE_CASES[1]?.prepare(database);
    assert.deepEqual(database.authority.gateResults.listByRun(GATE_RESULT.runId), []);
    const gate = database.authority.gateResults.insert(GATE_RESULT);
    assert.deepEqual(database.authority.gateResults.listByRun(GATE_RESULT.runId), [gate.record]);
    assert.deepEqual(database.authority.gateResults.listByRun(OTHER_RUN_ID), []);
  });

  it("dryRunScenarioResults: a started result must match its run", async () => {
    const database = await openDatabase();
    assert.throws(() => database.authority.dryRunScenarioResults.insert({ ...DRY_RUN_SCENARIO_RESULT,
      execution: { state: "started", arm: "dry-run-preview", runId: RUN_ID, traceId: QUEUED_RUN.envelope.traceId } }),
    /does not match its dry-run execution/u);
    assert.equal(database.authority.dryRunScenarioResults.get(DRY_RUN_SCENARIO_RESULT.resultId), undefined);
  });

  it("failures: a terminal failure reads back by id, run and fingerprint", async () => {
    const database = await openDatabase();
    assert.equal(database.authority.failures.get(FAILURE_RECORD.failureId), undefined);
    assert.equal(database.authority.failures.countByFingerprint(FAILURE_RECORD.fingerprint), 0);
    terminalizeForTrust(database);
    const failure = database.authority.failures.get(FAILURE_RECORD.failureId);
    assert.ok(failure);
    assert.equal(failure.runId, RUN_ID);
    assert.deepEqual(database.authority.failures.listByRun(RUN_ID), [failure]);
    assert.deepEqual(database.authority.failures.listByRuns([RUN_ID, OTHER_RUN_ID]), new Map([[RUN_ID, [failure]]]));
    assert.deepEqual(database.authority.failures.listByFingerprint(FAILURE_RECORD.fingerprint), [failure]);
    assert.equal(database.authority.failures.countByFingerprint(FAILURE_RECORD.fingerprint), 1);
    assert.deepEqual(database.withAuthorityTransaction(repositories => repositories.failures.listByRun(OTHER_RUN_ID)), []);
  });

  it("runResults: the current settlement is the initial one after a first terminal success", async () => {
    const database = await openDatabase();
    const run = prepareRunning(database);
    assert.equal(database.authority.runResults.get(RUN_ID), undefined);
    assert.equal(database.authority.runResults.getInitialSettlement(RUN_ID), undefined);
    assert.throws(() => database.authority.runResults.refreshedSettlementVersion(OTHER_RUN_ID), /receipt-current-settlement-unavailable/u);
    const terminal = terminalSuccessRequest(database, run);
    const report = database.runLifecycle.terminalizeSuccess(terminal.request, terminal.factoryAuthorization);
    const version = report.authorization.expectedVersion + 1;
    const result = database.authority.runResults.get(RUN_ID);
    assert.ok(result);
    assert.equal(result.resultDigest, terminal.request.result.resultDigest);
    const settlement = database.authority.runResults.getSettlement(RUN_ID, version);
    assert.ok(settlement);
    assert.deepEqual(settlement.result, result);
    assert.equal(settlement.run.version, version);
    assert.deepEqual(database.authority.runResults.getInitialSettlement(RUN_ID), settlement);
    assert.equal(database.authority.runResults.getSettlement(RUN_ID, version + 1), undefined);
    assert.equal(database.authority.runResults.refreshedSettlementVersion(RUN_ID), undefined);
    assert.deepEqual(database.withAuthorityTransaction(repositories => repositories.runResults.get(RUN_ID)), result);
  });

  it("runStateFacts: admission and claim facts read back, and a step from a lost claim is refused", async () => {
    const database = await openDatabase();
    const unknown = database.authority.runStateFacts.changes(undefined);
    assert.equal(unknown.runIds, null);
    const run = prepareRunning(database);
    const workerId = claimedWorkerId(run);
    const facts = database.authority.runStateFacts.list(RUN_ID);
    assert.ok(facts.length > 0);
    assert.deepEqual(database.authority.runStateFacts.admission(RUN_ID), facts.find(entry => entry.fact.kind === "admitted")?.fact);
    assert.ok(database.authority.runStateFacts.lastClaim(workerId));
    assert.equal(database.authority.runStateFacts.lastClaim("worker-never-claimed"), undefined);
    const changed = database.authority.runStateFacts.changes(unknown.position);
    assert.ok(changed.position > unknown.position);
    assert.deepEqual(changed.runIds, [RUN_ID]);
    assert.deepEqual(changed.evidenceRunIds, [RUN_ID]);
    assert.deepEqual(database.authority.runStateFacts.changes(changed.position), { position: changed.position, runIds: [], evidenceRunIds: [] });
    assert.deepEqual(database.withAuthorityTransaction(repositories => repositories.runStateFacts.list(RUN_ID)), facts);
    assert.throws(() => database.authority.runStateFacts.admit(OTHER_RUN_ID, { kind: "admitted", at: NOW } as never),
      /run-state-fact-owner-missing/u);
    assert.deepEqual(database.authority.runStateFacts.list(RUN_ID), facts);
  });

  it("deletedRuns: no receipt exists for a run that was never deleted", async () => {
    const database = await openDatabase();
    terminalizeForTrust(database);
    assert.equal(database.authority.deletedRuns.get(RUN_ID), undefined);
    assert.deepEqual(database.authority.deletedRuns.list(), []);
    assert.deepEqual(database.withAuthorityTransaction(repositories => repositories.deletedRuns.list()), []);
  });

  it("confirmedTransactionSources: nothing is confirmed before a write commits", async () => {
    const database = await openDatabase();
    terminalizeForTrust(database);
    assert.deepEqual(database.authority.confirmedTransactionSources.countActivityConfirmations("2026-07-31", "2026-08-01"), []);
    assert.deepEqual(database.authority.confirmedTransactionSources.countActivityConfirmations("0001-01-01", "9999-12-31"), []);
  });
});
