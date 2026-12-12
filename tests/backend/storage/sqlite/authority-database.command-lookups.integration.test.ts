import { recordHistoricalRecover } from "../../../support/helpers/backend/record-historical-recover.js";
import assert from "node:assert/strict";
import { deriveEvidenceReceiptId } from "../../../../src/models/trust/evidence-identity.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { observeHydration, observeReceiptReads } from "../../../support/helpers/backend/sqlite-read-audit.js";
import { constants, DatabaseSync, StatementSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { sourceBoundHarness } from "../../../support/fixtures/integration/source-bound-fixtures.js";
import { failedSourceReadDescriptor, sourceBoundReadDescriptor, sourceBoundReadStores } from "../../../support/fixtures/source-bound-read-fixtures.js";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { childPolicyModules, childSettledObservationModules } from "../../../support/fixtures/child-execution-workflows.js";
import { plan1ControlledFailureStores, plan1Stores } from "../../../support/fixtures/plan1-operation-workflows.js";
import { createDelegationExecutionWorld } from "../../../support/helpers/backend/delegation-execution-world.js";
import { mappedReadDescriptor } from "../../../support/fixtures/rerun-values-fixtures.js";
import { ConfigSnapshotIdSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import { join } from "node:path";
import { RunRecordService } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { importIsolatedProfileData } from "../../../../src/backend/storage/maintenance/isolated-library-import.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { cleanReceiptOf, runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanups.splice(0).reverse()) await close();
});

it("reads continuation issuance for several runs without rescanning the journal for each run", async () => {
  const h = await sourceBoundHarness(sourceBoundReadDescriptor, sourceBoundReadStores);
  cleanups.push(h.dispose);
  const cases: { runId: string; commandId: string; version: number }[] = [];
  for (const eid of ["10800001", "10800002", "10800003"]) {
    let run = h.start(h.proposal(undefined, undefined, false, eid));
    for (let index = 0; index < 3; index++) {
      run = requireLifecycleApplied(h.lifecycle.pause({ commandId: h.ids.uuid(), runId: run.envelope.runId, expectedVersion: run.version }));
      const commandId = h.ids.uuid();
      run = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId, runId: run.envelope.runId, expectedVersion: run.version }));
      cases.push({ runId: run.envelope.runId, commandId, version: run.version });
    }
  }
  h.database.dashboard.summaryWorkflows();
  const observed = observeLookups();
  try {
    h.database.withAuthorityReadSnapshot(() => {
      h.database.dashboard.summaryWorkflows();
      for (const entry of cases) {
        const audit = h.database.authority.lifecycleJournal.findContinuationIssue(entry.runId, entry.version);
        assert.equal(audit?.request.commandId, entry.commandId);
        assert.ok(audit?.result.kind === "run");
        assert.equal(audit.result.runId, entry.runId);
        assert.equal(audit.result.appliedVersion, entry.version);
      }
    });
    observed.checkBudget();
    assert.deepEqual(observed.reads, new Map(cases.map(entry => [entry.runId, 1])));
    assert.deepEqual(observed.scans, [], "projection lookups use indexes for commands and run references");
    using raw = new DatabaseSync(h.authorityPath, { readOnly: true });
    assert.ok(raw.prepare("SELECT run_id FROM run_references WHERE run_id = ?").get(cases[0].runId));
    assert.throws(() => observed.checkBudget(), /unprojected journal read/u);
    assert.equal(observed.scans.length, 0);
    assert.ok(raw.prepare("SELECT run_id FROM main.run_references").all().length > 0);
    assert.equal(observed.scans.length, 1);
  } finally { observed.restore(); }
  const [first] = cases;
  for (const column of ["request_json", "unlisted_json"] as const) {
    const control = observeLookups(1, column);
    try {
      h.database.withAuthorityReadSnapshot(() => {
        h.database.dashboard.summaryWorkflows();
        assert.throws(() => control.read(() => h.database.authority.lifecycleJournal.findContinuationIssue(first.runId, first.version),
          { commands: [first.commandId], audits: [first.commandId] }), new RegExp(column, "u"));
      });
    } finally { control.restore(); }
  }
});

async function settledRetriedDelegation() {
  const world = createDelegationExecutionWorld(childSettledObservationModules);
  cleanups.push(world.cleanup);
  let fail = true;
  const f = await world.fixture(plan1ControlledFailureStores(() => fail), "fail");
  await f.execution.execute(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  const children = f.database.authority.runs.listChildren(f.run.envelope.runId);
  assert.equal(children.length, 2);
  assert.ok(children.every(run => run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed"));
  fail = false;
  const retryIds: string[] = [];
  for (const child of children) {
    const commandId = randomUUID();
    retryIds.push(commandId);
    assert.equal(f.execution.kernel.execute({ commandId, family: "run", type: "retry", source: "dashboard",
      requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
      target: { runId: child.envelope.runId, expectedVersion: child.version } }).state, "applied");
  }
  for (let index = 0; index < 3; index++) await f.execution.step(f.run, world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent);
  const runs = [parent, ...f.database.authority.runs.listChildren(parent.envelope.runId)];
  const manifests = f.database.authority.delegationManifests.listByParentRun(parent.envelope.runId);
  assert.ok(manifests.length > 0);
  assert.ok(f.database.authority.lifecycleJournal.listDelegationRefreshes(parent.envelope.runId).length >= 3);
  return { f, runs, manifests, retryIds };
}

type LookupRun = Readonly<{ envelope: { runId: string }; version: number; claimGeneration: number }>;

function lookupRead(journal: AuthorityDatabase["authority"]["lifecycleJournal"], runs: readonly LookupRun[], manifests: readonly { manifestId: string }[], retryIds: readonly string[]) {
  return {
    runs: runs.map(run => {
      const id = run.envelope.runId;
      return {
        resume: journal.findRunResume(id, run.version), continuation: journal.findContinuationIssue(id),
        origin: journal.findRunOrigin(id), gate: journal.findGatePark(id, "unmatched-gate", run.version),
        cancellation: journal.findCancellation(id), refreshes: journal.listDelegationRefreshes(id),
        invocations: journal.listDelegationInvocations(id), admissions: journal.listDelegationAdmissions(id, run.claimGeneration),
        owner: journal.findDelegationOwner(id, run.claimGeneration, run.version),
        parentHolds: retryIds.map(commandId => journal.findDelegationParentHold(id, commandId, run.version)),
      };
    }),
    invocations: manifests.map(manifest => journal.findDelegationInvocation(manifest.manifestId)),
  };
}

function unseekedTableReads(plan: readonly string[]): string[] {
  return plan.filter(line => {
    const table = /^(?:SCAN|SEARCH) (?:(?:main|history)\.)?(commands|run_references)\b/u.exec(line)?.[1];
    if (!table) return false;
    const readsResult = line === `SCAN ${table}` || line.startsWith(`SEARCH ${table} USING AUTOMATIC `);
    if (readsResult && plan.includes(`CO-ROUTINE ${table}`) &&
      ["main", "history"].every(schema => plan.some(step => step.startsWith(`SEARCH ${schema}.${table} `)))) return false;
    return !/^SEARCH .*\([^)]*(?:\bid|run_id|row_key|<expr>)=\?/u.test(line);
  });
}

function observeLookups(passes = 1) {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = DatabaseSync.prototype.prepare;
  const hydration = observeHydration({ DatabaseSync, StatementSync, constants }, passes);
  let prepareProjection: typeof prepare | undefined;
  const projectedStatements = new Map<string, StatementSync>();
  const parse = JSON.parse.bind(JSON);
  const decoded = vi.spyOn(JSON, "parse");
  const reads = new Map<string, number>(), projections: string[] = [], statements: string[] = [], scans: string[] = [];
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    const { statement, tables } = hydration.prepare(this, sql);
    if (tables.has("commands") || tables.has("run_references")) {
      const plan = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all().map(row => typeof row.detail === "string" ? row.detail : "");
      if (unseekedTableReads(plan).length > 0) {
        scans.push(`${sql}\n${plan.join("\n")}`);
      }
    }
    if (/\bAS lookup_json\b/u.test(sql)) {
      prepareProjection = prepare.bind(this);
      statements.push(sql);
      const all = statement.all.bind(statement);
      statement.all = (...args) => {
        const [key, ...parameters] = args;
        assert.ok(typeof key === "string");
        projectedStatements.set(key, statement);
        reads.set(key, (reads.get(key) ?? 0) + 1);
        const rows = all(key, ...parameters);
        const unique = new Set<string>();
        for (const row of rows) {
          assert.ok(typeof row.lookup_json === "string" && typeof row.id === "string");
          assert.ok(!unique.has(row.id), "each candidate is decoded once per key");
          unique.add(row.id);
          hydration.auditIds.add(row.id);
          projections.push(row.lookup_json);
          const fields = sql.includes("json_array(id)") ? ["manifestId"] : ["targetId", "requestRunId", "resultRunId", "continuationOwnerRunId"];
          const lookup: unknown = parse(row.lookup_json);
          assert.ok(lookup && typeof lookup === "object" && fields.some(field => Reflect.get(lookup, field) === key),
            "a nested reference alone must not reach the lifecycle decoder");
          if (Reflect.get(lookup, "operation") === "delegation-retry") {
            const pause = lifecycleCommandId("delegation-manual-pause", row.id);
            hydration.pauseIds.add(pause);
            hydration.auditIds.add(pause);
          }
        }
        return rows;
      };
    }
    return statement;
  });
  return { reads, statements, scans, projections, projectedStatements, checkArchiveScan() {
    assert.ok(prepareProjection);
    const rows = prepareProjection("EXPLAIN QUERY PLAN SELECT run_id FROM history.run_references NOT INDEXED").all();
    const plan = rows.map(row => typeof row.detail === "string" ? row.detail : "");
    assert.ok(unseekedTableReads(plan).some(line => /^SCAN (?:history\.)?run_references\b/u.test(line)));
  }, checkBudget() {
    hydration.check(reads);
    assert.equal(statements.length, reads.size, "one prepare per distinct key in the snapshot");
    const projected = new Set(projections);
    const parses = decoded.mock.calls.flatMap(([text]) => projected.has(text) ? [text] : []);
    assert.deepEqual(parses.sort(), projections.sort(), "one production decode per row");
  }, restore: () => { spy.mockRestore(); decoded.mockRestore(); hydration.restore(); } };
}

it("loads no candidates for a missing run and one origin per requested run across snapshot pages", async () => {
  const h = await sourceBoundHarness(sourceBoundReadDescriptor, sourceBoundReadStores);
  cleanups.push(h.dispose);
  const ids = ["10800001", "10800002", "10800003"].map(eid => h.start(h.proposal(undefined, undefined, false, eid)).envelope.runId);
  const journal = h.database.authority.lifecycleJournal;
  const origins = ids.map(id => journal.findRunOrigin(id));
  assert.ok(origins.every(origin => origin !== undefined));
  h.database.dashboard.summaryWorkflows();
  const missing = randomUUID(), observed = observeLookups();
  try {
    h.database.withAuthorityReadSnapshot(() => {
      h.database.dashboard.summaryWorkflows();
      assert.equal(journal.findRunOrigin(missing), undefined);
      assert.equal(journal.findRunOrigin(missing), undefined);
      assert.equal(observed.projections.length, 0);
      for (const [index, id] of ids.entries()) {
        assert.deepEqual(journal.findRunOrigin(id), origins[index]);
        assert.deepEqual(journal.findRunOrigin(id), origins[index]);
        assert.equal(observed.projections.length, index + 1);
      }
    });
    assert.deepEqual(observed.reads, new Map([missing, ...ids].map(key => [key, 1])));
    observed.checkBudget();
    const projection = observed.projectedStatements.get(missing);
    assert.ok(projection);
    assert.equal(projection.get(missing, missing), undefined);
    assert.throws(() => observed.checkBudget(), /projection executions/u);
  } finally { observed.restore(); }
  using raw = new DatabaseSync(h.authorityPath, { readOnly: true });
  for (const scan of [
    () => raw.prepare("SELECT run_id FROM run_references").all(),
    () => raw.createTagStore().all`SELECT run_id FROM run_references`,
  ]) {
    const control = observeLookups();
    try {
      assert.ok(scan().length > 1);
      assert.throws(() => control.checkBudget(), /unprojected journal read/u);
    } finally { control.restore(); }
  }
  for (const sql of ["SELECT request_json FROM commands AS journal ORDER BY journal.id",
    "SELECT request_json FROM (commands)",
    "SELECT c.request_json FROM database_states AS s, commands AS c"]) {
    const control = observeLookups();
    try {
      const unrelated = raw.prepare(sql).all();
      assert.ok(unrelated.length > 1);
      for (const row of unrelated) { assert.ok(typeof row.request_json === "string"); JSON.parse(row.request_json); }
      assert.throws(() => control.checkBudget(), /unprojected journal read/u);
    } finally { control.restore(); }
  }
});

function checkRefreshedReceipt(f: Awaited<ReturnType<typeof settledRetriedDelegation>>["f"]) {
  const runId = f.run.envelope.runId;
  const { runResults, evidenceReceipts } = f.database.authority;
  const version = runResults.refreshedSettlementVersion(runId);
  assert.ok(version !== undefined);
  const run = runResults.getSettlement(runId, version)?.run;
  assert.ok(run?.lifecycle.state === "terminal" && run.lifecycle.outcome === "done");
  const { attempt, workflow, traceId, contractFingerprint, configFingerprint } = run.envelope;
  const { record: receipt } = evidenceReceipts.insert({
    ...cleanReceiptOf({ seed: 1, workflow }), runId, traceId, attempt, generatedAt: run.lifecycle.endedAt,
    receiptId: deriveEvidenceReceiptId(runId, attempt, version), descriptorFingerprint: contractFingerprint, configFingerprint,
  });
  const batch = () => evidenceReceipts.findByRuns([runId]).get(runId);
  const observed = observeReceiptReads({ DatabaseSync, StatementSync, constants });
  let receiptQuery: StatementSync;
  try {
    assert.deepEqual(batch(), receipt);
    receiptQuery = observed.check(runId, version);
    using raw = new DatabaseSync(f.path, { readOnly: true });
    assert.equal(raw.prepare("SELECT id FROM run_receipts WHERE run_id = ?").get(runId)?.id, receipt.receiptId);
    assert.throws(() => observed.check(runId, version), /receipt executions/u);
    const duplicate = raw.createTagStore().get`SELECT terminal_run_json FROM run_results WHERE run_id = ${runId} AND settlement_version = ${version}`;
    assert.equal(typeof duplicate?.terminal_run_json, "string");
    assert.throws(() => observed.check(runId, version), /tagged settlement read/u);
  } finally { observed.restore(); }
  const different = receipt.configFingerprint === "0".repeat(64) ? "1".repeat(64) : "0".repeat(64);
  const all = receiptQuery.all.bind(receiptQuery);
  const fault = vi.spyOn(receiptQuery, "all").mockImplementation((...args) => {
    const rows = all(...args);
    for (const row of rows) {
      assert.ok(typeof row.payload_json === "string");
      row.payload_json = row.payload_json.replace(receipt.configFingerprint, different);
    }
    return rows;
  });
  try { assert.throws(batch, /receipt-settlement-binding-mismatch/u); }
  finally { fault.mockRestore(); }
  assert.deepEqual(batch(), receipt);
}

it("reads each run or manifest once per snapshot while preserving retry and delegation lookup rows and order", async () => {
  const { f, runs, manifests, retryIds } = await settledRetriedDelegation();
  const journal = f.database.authority.lifecycleJournal;
  const expected = lookupRead(journal, runs, manifests, retryIds);
  f.database.dashboard.summaryWorkflows();
  const observed = observeLookups(2);
  try {
    f.database.withAuthorityReadSnapshot(() => {
      f.database.dashboard.summaryWorkflows();
      const actual = lookupRead(journal, runs, manifests, retryIds);
      assert.deepEqual(actual, expected);
      const command = actual.invocations[0]; assert.ok(command);
      assert.equal(Reflect.set(command, "recordedAt", "2000-01-01T00:00:00.000Z"), true);
      assert.deepEqual(lookupRead(journal, runs, manifests, retryIds), expected);
    });
    const keys = [...runs.map(run => run.envelope.runId), ...manifests.map(manifest => manifest.manifestId)];
    observed.checkBudget();
    assert.deepEqual(observed.reads, new Map(keys.map(key => [key, 1])));
    assert.deepEqual(observed.scans, []);
  } finally { observed.restore(); }
  checkRefreshedReceipt(f);
});

it("reads archived and current lifecycle commands through the attached history in archive-then-native order", async () => {
  const { f, runs: archivedRuns, manifests, retryIds } = await settledRetriedDelegation();
  const backups = new AuthorityBackupService(f.profile.admission, f.database.backup, { directory: join(f.stateRoot, "backups", "authority") }, f.clock);
  const report = await backups.request({ trigger: "schema-migration", requiredGeneration: f.database.getMeta().authorityGeneration });
  const manifest = report.manifests[0]; assert.ok(manifest);
  const { openCurrentWorld } = createBackupFixtures(cleanups, f.clock);
  const copy = await openCurrentWorld();
  const configSnapshotId = ConfigSnapshotIdSchema.parse(randomUUID());
  copy.database.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, configSnapshotId });
  await importIsolatedProfileData(copy.admission, copy.database, { source: { manifestPath: join(f.stateRoot, "backups", "authority", `${manifest.backupFileName}.manifest.json`),
    binding: f.profile.admission.profileBinding }, destination: copy.admission.profileBinding }, f.clock);
  const native = runRecordOf({ seed: 886, enqueuedAt: f.clock.now().toISOString() });
  native.envelope.configSnapshotId = configSnapshotId;
  copy.database.authority.runs.enqueue(native);
  const lifecycle = new RunRecordService({ database: copy.database, clock: f.clock, ids: { uuid: randomUUID }, publishQueued: () => {} });
  let current = requireLifecycleApplied(lifecycle.pause({ commandId: randomUUID(), runId: native.envelope.runId, expectedVersion: native.version }));
  current = requireLifecycleApplied(lifecycle.resumePaused({ commandId: randomUUID(), runId: native.envelope.runId, expectedVersion: current.version }));
  const history = copy.database.history.dashboardHistory();
  const runs = [...archivedRuns, current];
  const journal = history.authority.lifecycleJournal;
  const expected = lookupRead(journal, runs, manifests, retryIds);
  assert.ok(expected.runs.some(run => run.refreshes.length > 0) && expected.invocations.every(command => command !== undefined));
  assert.ok(expected.runs.at(-1)?.resume !== undefined);
  history.dashboard.summaryWorkflows();
  const observed = observeLookups();
  try {
    history.withAuthorityReadSnapshot(() => {
      history.dashboard.summaryWorkflows();
      assert.deepEqual(lookupRead(journal, runs, manifests, retryIds), expected);
      observed.checkArchiveScan();
    });
    assert.ok(observed.statements.length > 0 && observed.statements.every(sql => sql.trim().startsWith("WITH candidates")));
    const keys = [...runs.map(run => run.envelope.runId), ...manifests.map(entry => entry.manifestId)];
    observed.checkBudget();
    assert.deepEqual(observed.reads, new Map(keys.map(key => [key, 1])));
    assert.deepEqual(observed.scans, [], "archive lookups seek commands and run references by index");
  } finally { observed.restore(); }
});

it("keeps recovery issuance on the new run and respects exact resume versions", async () => {
  const h = await sourceBoundHarness(failedSourceReadDescriptor, world => sourceBoundReadStores(world, 2));
  cleanups.push(h.dispose);
  const source = h.start(h.proposal());
  assert.equal((await h.execute(source)).state, "failed");
  const failed = h.fresh(source);
  const recovered = recordHistoricalRecover(h, h.descriptor, { commandId: h.ids.uuid(), family: "run", type: "recover-run", source: "dashboard",
    requestedBy: "local-operator", requestedAt: h.clock.now().toISOString(),
    target: { runId: failed.envelope.runId, expectedVersion: failed.version } });
  assert.ok(recovered.state === "applied");
  const target = recovered.affectedTargets[0]; assert.ok(target?.family === "run");
  const initial = h.database.authority.runs.get(target.runId); assert.ok(initial);
  let run = initial;
  const id = run.envelope.runId, journal = h.database.authority.lifecycleJournal;
  assert.notEqual(id, source.envelope.runId);
  const creation = journal.findContinuationIssue(id, 1); assert.ok(creation?.result.kind === "run");
  assert.equal(creation.request.operation, "recover");
  assert.equal(creation.result.runId, id);
  assert.equal(creation.result.continuation?.sources[0]?.runId, source.envelope.runId);
  const originalIssue = journal.findContinuationIssue(source.envelope.runId);
  run = requireLifecycleApplied(h.lifecycle.pause({ commandId: h.ids.uuid(), runId: id, expectedVersion: run.version }));
  const resumeId = h.ids.uuid();
  run = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId: resumeId, runId: id, expectedVersion: run.version }));
  h.database.withAuthorityReadSnapshot(() => {
    h.database.dashboard.summaryWorkflows();
    const retained = journal.findContinuationIssue(id, 1); assert.deepEqual(retained, creation); assert.ok(retained);
    assert.deepEqual(journal.findRunOrigin(id), creation.request);
    assert.equal(journal.findRunOrigin(source.envelope.runId)?.operation, "create");
    assert.deepEqual(journal.findContinuationIssue(source.envelope.runId), originalIssue);
    assert.equal(journal.findContinuationIssue(id, 2), undefined);
    assert.equal(journal.findContinuationIssue(id, run.version)?.request.commandId, resumeId);
    assert.equal(journal.findContinuationIssue(id)?.request.commandId, resumeId);
    assert.equal(journal.findRunResume(id, 2), undefined);
    assert.equal(journal.findRunResume(id, run.version)?.request.commandId, resumeId);
    assert.equal(journal.findContinuationIssue(randomUUID(), 1), undefined);
    assert.equal(Reflect.set(retained.request, "operation", "pause"), true);
    assert.deepEqual(journal.findContinuationIssue(id, 1), creation);
  });
});

it("retains a command snapshot and refuses a peer's changed physical command in the next read", async () => {
  const h = await sourceBoundHarness(sourceBoundReadDescriptor, sourceBoundReadStores);
  cleanups.push(h.dispose);
  let run = h.start(h.proposal());
  run = requireLifecycleApplied(h.lifecycle.pause({ commandId: h.ids.uuid(), runId: run.envelope.runId, expectedVersion: run.version }));
  const commandId = h.ids.uuid();
  run = requireLifecycleApplied(h.lifecycle.resumePaused({ commandId, runId: run.envelope.runId, expectedVersion: run.version }));
  const journal = h.database.authority.lifecycleJournal, expected = journal.findContinuationIssue(run.envelope.runId, run.version);
  assert.ok(expected);
  h.database.dashboard.summaryWorkflows();
  const peer = new DatabaseSync(h.authorityPath);
  const row = peer.prepare("SELECT actor_id FROM commands WHERE id=?").get(commandId);
  assert.ok(typeof row?.actor_id === "string");
  const actorId = row.actor_id;
  try {
    h.database.withAuthorityReadSnapshot(() => {
      h.database.dashboard.summaryWorkflows();
      assert.deepEqual(journal.findContinuationIssue(run.envelope.runId, run.version), expected);
      peer.prepare("UPDATE commands SET actor_id=? WHERE id=?").run("changed-physical-actor", commandId);
      assert.deepEqual(journal.findContinuationIssue(run.envelope.runId, run.version), expected);
    });
    assert.throws(() => h.database.dashboard.summaryWorkflows(), /run-search-index-rebuild-required/u);
    assert.throws(() => journal.findContinuationIssue(run.envelope.runId, run.version), /command-row-identity-mismatch/u);
  } finally {
    peer.prepare("UPDATE commands SET actor_id=? WHERE id=?").run(actorId, commandId);
    peer.close();
  }
});

it("preserves parked gate rows, version bounds and invalid input refusals", async () => {
  const h = await sourceBoundHarness(mappedReadDescriptor(undefined, { gate: true }), sourceBoundReadStores);
  cleanups.push(h.dispose);
  const started = h.start(h.proposal());
  assert.equal((await h.execute(started)).state, "parked-gate");
  const run = h.fresh(started), journal = h.database.authority.lifecycleJournal;
  const expected = journal.findGatePark(run.envelope.runId, "approval", run.version);
  assert.ok(expected);
  assert.equal(expected.operation, "worker-transition");
  h.database.withAuthorityReadSnapshot(() => {
    h.database.dashboard.summaryWorkflows();
    assert.deepEqual(journal.findGatePark(run.envelope.runId, "approval", run.version), expected);
    assert.equal(journal.findGatePark(run.envelope.runId, "approval", run.version - 1), undefined);
    assert.equal(journal.findGatePark(run.envelope.runId, "other-gate", run.version), undefined);
    assert.throws(() => journal.findGatePark(run.envelope.runId, "approval", 0));
    assert.throws(() => journal.findContinuationIssue(run.envelope.runId, 0));
    assert.throws(() => journal.findRunOrigin("invalid-run-id"));
  });
});

it("preserves the propagated child cancellation source", async () => {
  const world = createDelegationExecutionWorld(childPolicyModules("cascade"));
  cleanups.push(world.cleanup);
  const f = await world.fixture(plan1Stores);
  await f.execution.step(f.run, world.SIGNAL);
  const parent = f.database.authority.runs.get(f.run.envelope.runId); assert.ok(parent);
  const children = f.database.authority.runs.listChildren(parent.envelope.runId);
  assert.equal(children.length, 1);
  assert.equal(f.execution.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: parent.envelope.runId, expectedVersion: parent.version } }).state, "applied");
  const child = children[0]; assert.ok(child);
  const journal = f.database.authority.lifecycleJournal, expected = journal.findCancellation(child.envelope.runId);
  assert.ok(expected);
  assert.equal(expected.operation, "transition");
  f.database.withAuthorityReadSnapshot(() => {
    f.database.dashboard.summaryWorkflows();
    assert.deepEqual(journal.findCancellation(child.envelope.runId), expected);
    assert.equal(journal.findCancellation(randomUUID()), undefined);
  });
});

it("reuses validated projection records within one snapshot without sharing caller mutations", async () => {
  const h = await sourceBoundHarness(failedSourceReadDescriptor, world => sourceBoundReadStores(world, 2));
  cleanups.push(h.dispose);
  const source = h.start(h.proposal());
  assert.equal((await h.execute(source)).state, "failed");
  const failed = h.fresh(source);
  const recovery = recordHistoricalRecover(h, h.descriptor, { commandId: h.ids.uuid(), family: "run", type: "recover-run", source: "dashboard",
    requestedBy: "local-operator", requestedAt: h.clock.now().toISOString(),
    target: { runId: failed.envelope.runId, expectedVersion: failed.version } });
  assert.ok(recovery.state === "applied");
  const target = recovery.affectedTargets[0]; assert.ok(target?.family === "run");
  const journal = h.database.authority.lifecycleJournal;
  const issue = journal.findContinuationIssue(target.runId, 1); assert.ok(issue);
  const initial = h.database.authority.runResults.getInitialSettlement(failed.envelope.runId); assert.ok(initial);
  const read = () => ({
    run: h.database.authority.runs.get(failed.envelope.runId), command: journal.getCommand(issue.request.commandId),
    audit: journal.findAuditByCommand(issue.request.commandId),
    settlement: h.database.authority.runResults.getSettlement(failed.envelope.runId, initial.run.version),
  });
  const expected = read();
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = DatabaseSync.prototype.prepare;
  let reads = 0;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    if (/^SELECT/u.test(sql.trim()) && /\b(commands|command_audits|runs|run_results)\b/u.test(sql)) reads++;
    return prepare.call(this, sql);
  });
  try {
    h.database.withAuthorityReadSnapshot(() => {
      const first = read(), firstReads = reads;
      assert.deepEqual(first, expected);
      assert.ok(first.run && first.command && first.audit && first.settlement);
      assert.ok(firstReads > 0);
      assert.equal(Reflect.set(first.run.envelope, "itemId", "changed"), true);
      assert.equal(Reflect.set(first.command, "recordedAt", "2000-01-01T00:00:00.000Z"), true);
      assert.equal(Reflect.set(first.audit.request, "operation", "pause"), true);
      assert.equal(Reflect.set(first.settlement.run.envelope, "itemId", "changed"), true);
      assert.equal(Reflect.set(first.settlement.result, "createdAt", "2000-01-01T00:00:00.000Z"), true);
      assert.deepEqual(read(), expected);
      assert.equal(reads, firstReads, "one projection does not reread and decode the same records");
    });
  } finally { spy.mockRestore(); }
});

it("shares complete authenticated parent facts only within one read snapshot", async () => {
  const world = createDelegationExecutionWorld(childSettledObservationModules);
  cleanups.push(world.cleanup);
  const f = await world.fixture(plan1ControlledFailureStores(() => true), "fail");
  await f.execution.execute(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  await f.execution.step(f.run, world.SIGNAL);
  const children = f.database.authority.runs.listChildren(f.run.envelope.runId);
  assert.equal(children.length, 2);
  const child = children[0]; assert.ok(child);
  const parent = child.envelope.parent; assert.ok(parent);
  const envelopes = children.map(run => run.envelope);
  const expected = f.database.authority.dependencies.parents(envelopes);
  assert.equal(expected.size, 2);
  // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
  const prepare = DatabaseSync.prototype.prepare;
  let siblingReads = 0;
  const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
    if (/SELECT\s+\*\s+FROM\s+runs\s+WHERE\s+parent_id\s*=/u.test(sql)) siblingReads++;
    return prepare.call(this, sql);
  });
  try {
    f.database.withAuthorityReadSnapshot(() => {
      const first = f.database.authority.dependencies.parents(envelopes);
      assert.deepEqual(first, expected);
      const reads = siblingReads; assert.ok(reads > 0);
      const fact = first.get(child.envelope.runId); assert.ok(fact);
      assert.equal(Reflect.set(fact, "visibility", "changed"), true);
      assert.deepEqual(f.database.authority.dependencies.parents([child.envelope]), expected);
      assert.equal(siblingReads, reads, "one physical sibling read serves every projected child");
      assert.throws(() => f.database.authority.dependencies.parents([{ ...child.envelope,
        parent: { ...parent, runId: RunIdSchema.parse(randomUUID()) } }]), /delegation-parent-unavailable/);
      assert.throws(() => f.database.authority.dependencies.parents([{ ...child.envelope,
        runId: RunIdSchema.parse(randomUUID()) }]), /queue-parent-source-unavailable/);
    });
    const reads = siblingReads;
    assert.deepEqual(f.database.authority.dependencies.parents(envelopes), expected);
    assert.ok(siblingReads > reads, "the next operation authenticates physical siblings again");
  } finally { spy.mockRestore(); }
});

it("reads admission once without journal scans and preserves quit release and later holds", async () => {
  const h = await sourceBoundHarness(sourceBoundReadDescriptor, sourceBoundReadStores);
  cleanups.push(h.dispose);
  const runtime = h.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const runs = h.database.authority.runs;
  const counts: { reads: number; scans: number }[] = [];
  const check = () => {
    const expected = runs.admission();
    h.database.dashboard.summaryWorkflows();
    // eslint-disable-next-line @typescript-eslint/unbound-method -- forwards the native receiver.
    const prepare = DatabaseSync.prototype.prepare;
    let reads = 0;
    const scans: string[] = [];
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function(this: DatabaseSync, sql: string) {
      if (sql.includes("AS hold FROM commands held")) {
        reads++;
        const plan = prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(runtime.generation, runtime.generation, runtime.generation);
        if (/SCAN (?:commands|held|release)\b/u.test(JSON.stringify(plan))) scans.push(sql);
      }
      return prepare.call(this, sql);
    });
    try {
      h.database.withAuthorityReadSnapshot(() => {
        h.database.dashboard.summaryWorkflows();
        const first = runs.admission();
        assert.deepEqual(first, expected);
        if (first.state === "draining") assert.equal(Reflect.set(first, "hold", "shutdown"), true);
        assert.deepEqual(runs.admission(), expected);
      });
      counts.push({ reads, scans: scans.length });
    } finally { spy.mockRestore(); }
  };
  assert.deepEqual(runs.admission(), { state: "open" });
  check();
  const commandId = h.ids.uuid();
  const request = { commandId, family: "application", type: "pause-all-and-quit", requestedBy: "local-operator", source: "dashboard",
    requestedAt: h.clock.now().toISOString(), target: { runtimeGeneration: runtime.generation }, payload: { confirmed: true, targets: [] } };
  h.database.withAuthorityTransaction(repositories => {
    repositories.commands.insert(request);
    repositories.commandAudits.insert({ auditId: h.ids.uuid(), request,
      result: { state: "applied", commandId, affectedTargets: [{ family: "application", runtimeGeneration: runtime.generation }] },
      completedAt: h.clock.now().toISOString(), versionChanges: [], affectedDependencyIds: [] });
  });
  assert.deepEqual(runs.admission(), { state: "draining", commandId, hold: "quit" });
  check();
  runs.releaseQuitAdmission({ commandId: h.ids.uuid(), runtimeGeneration: runtime.generation, releases: commandId });
  assert.deepEqual(runs.admission(), { state: "open" });
  check();
  const logoutId = h.ids.uuid();
  runs.holdAdmission({ commandId: logoutId, runtimeGeneration: runtime.generation, reason: "logout" });
  assert.deepEqual(runs.admission(), { state: "draining", commandId: logoutId, hold: "logout" });
  assert.throws(() => runs.releaseQuitAdmission({ commandId: h.ids.uuid(), runtimeGeneration: runtime.generation, releases: commandId }), /application-quit-admission-not-held/u);
  check();
  assert.deepEqual(counts.map(count => count.reads), [1, 1, 1, 1], "each projection reads admission once");
  assert.ok(counts.every(count => count.scans === 0), "admission uses indexed hold and release candidates");
});
