import { recordHistoricalRecover } from "../../../support/helpers/backend/record-historical-recover.js";
import assert from "node:assert/strict";
import { deriveEvidenceReceiptId } from "../../../../src/models/trust/evidence-identity.js";
import type { ZodType } from "zod";
import { fixtureCommands, fixtureOrigins, lookupBudget, lookupRead, observeJournalLookups } from "../../../support/helpers/backend/sqlite-journal-lookups.js";
import { observeReceiptReads } from "../../../support/helpers/backend/sqlite-read-audit.js";
import { constants, DatabaseSync, StatementSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, it, vi } from "vitest";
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
import { commandFromRow } from "../../../../src/backend/storage/sqlite/command-record-row.js";
import { AuthorityBackupService } from "../../../../src/backend/storage/sqlite/backup-service.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { cleanReceiptOf, runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";
const validations = await vi.hoisted(async () => {
  vi.resetModules();
  const { z } = await vi.importActual<typeof import("zod")>("zod");
  const { installRowValidations } = await import("../../../support/helpers/backend/sqlite-row-validations.js");
  return installRowValidations(z);
});
afterAll(() => validations.restore());
const projectionSchemas = vi.hoisted(() => new Map<string, Pick<ZodType, "parse">>());
vi.mock("zod", async importOriginal => {
  const actual = await importOriginal<typeof import("zod")>();
  const { z } = actual;
  return { ...actual, z: { ...z,
    strictObject(...args: Parameters<typeof z.strictObject>) {
      const schema = z.strictObject(...args);
      if (Object.keys(args[0]).join(",") === "id,family,actor_id,parent_id,target_id,request_digest,request_json,state,outcome_json,created_at,updated_at")
        projectionSchemas.set("command", schema);
      if ("continuationOwnerRunId" in args[0]) projectionSchemas.set("lookup", schema);
      return schema;
    },
    looseObject(...args: Parameters<typeof z.looseObject>) {
      const schema = z.looseObject(...args);
      if ("lookup_json" in args[0]) projectionSchemas.set("row", schema);
      return schema;
    },
  } };
});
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
    let run = h.start(h.proposal(undefined, undefined, false, { eid }));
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
      for (const [index, entry] of cases.entries()) {
        const runs = Number(index % 3 === 0);
        const audit = observed.read(() => h.database.authority.lifecycleJournal.findContinuationIssue(entry.runId, entry.version),
          { commands: [entry.commandId], audits: [entry.commandId], runs, resumeValidations: 1, candidates: 4 * runs });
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
          { commands: [first.commandId], audits: [first.commandId], runs: 1, candidates: 4 }), new RegExp(column, "u"));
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
  using raw = new DatabaseSync(f.path, { readOnly: true });
  return { f, runs, manifests, retryIds, fixture: fixtureCommands(raw, runs, retryIds, manifests) };
}
function observeLookups(passes = 1, fault?: "request_json" | "unlisted_json") {
  return observeJournalLookups({ DatabaseSync, StatementSync, constants }, { projectionSchemas, validations }, passes, fault);
}
it("loads no candidates for a missing run and one origin per requested run across snapshot pages", async () => {
  const h = await sourceBoundHarness(sourceBoundReadDescriptor, sourceBoundReadStores);
  cleanups.push(h.dispose);
  const ids = ["10800001", "10800002", "10800003"].map(eid => h.start(h.proposal(undefined, undefined, false, { eid })).envelope.runId);
  const journal = h.database.authority.lifecycleJournal;
  using raw = new DatabaseSync(h.authorityPath, { readOnly: true });
  const keys = fixtureOrigins(raw, ids);
  const origins = ids.map(id => journal.findRunOrigin(id));
  assert.ok(origins.every(origin => origin !== undefined));
  assert.deepEqual(origins.map(origin => origin.commandId), keys);
  h.database.dashboard.summaryWorkflows();
  const missing = randomUUID(), observed = observeLookups();
  try {
    h.database.withAuthorityReadSnapshot(() => {
      h.database.dashboard.summaryWorkflows();
      assert.equal(observed.read(() => journal.findRunOrigin(missing), { commands: [], audits: [], runs: 1, candidates: 0 }), undefined);
      assert.equal(observed.read(() => journal.findRunOrigin(missing), { commands: [], audits: [], runs: 0, candidates: 0 }), undefined);
      assert.equal(observed.projections.length, 0);
      for (const [index, id] of ids.entries()) {
        const origin: ReturnType<typeof journal.findRunOrigin> = origins[index];
        assert.ok(origin);
        const selection: Parameters<typeof observed.read>[1] = { commands: [keys[index]], audits: [], runs: 1, candidates: 1 };
        assert.deepEqual(observed.read(() => journal.findRunOrigin(id), selection), origin);
        assert.deepEqual(observed.read(() => journal.findRunOrigin(id), { ...selection, runs: 0, candidates: 0 }), origin);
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
  const origin = origins[0];
  assert.ok(origin);
  for (const fault of ["discard audit", "repeat validation", "unused prepare", "row validation", "cache decode"] as const) {
    const control = observeLookups();
    try {
      if (fault === "cache decode") control.decodeCacheEntry();
      h.database.withAuthorityReadSnapshot(() => {
        h.database.dashboard.summaryWorkflows();
        const read = () => control.read(() => {
          const value = journal.findRunOrigin(ids[0]);
          if (fault === "unused prepare") raw.prepare("SELECT * FROM command_audits WHERE command_id = ? ORDER BY id");
          if (fault === "row validation") {
            const schema = projectionSchemas.get("command");
            assert.ok(schema);
            schema.parse(control.commandRow());
          }
          return value;
        }, { commands: [keys[0]], audits: [], runs: 1, candidates: 1 });
        if (fault === "cache decode") assert.throws(read, /selected command decoders/u);
        else if (fault === "unused prepare" || fault === "row validation") assert.throws(read, /journal counters/u);
        else {
          assert.deepEqual(read(), origin);
          if (fault === "discard audit") raw.prepare("SELECT * FROM command_audits WHERE command_id = ? ORDER BY id").all(origin.commandId);
          else control.repeatValidation();
          assert.throws(() => control.checkBudget(), fault === "discard audit" ? /audit executions/u : /projection validations/u);
        }
      });
    } finally { control.restore(); }
  }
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
  const observed = observeReceiptReads({ DatabaseSync, StatementSync, constants }, validations);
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
  const { f, runs, manifests, retryIds, fixture } = await settledRetriedDelegation();
  const journal = f.database.authority.lifecycleJournal;
  const expected = lookupRead(journal, runs, manifests, retryIds);
  const reference = lookupBudget(fixture);
  assert.deepEqual(expected.invocations.map(command => command?.commandId), fixture.invocations);
  f.database.dashboard.summaryWorkflows();
  const observed = observeLookups(2);
  try {
    f.database.withAuthorityReadSnapshot(() => {
      f.database.dashboard.summaryWorkflows();
      const actual = observed.read(() => lookupRead(journal, runs, manifests, retryIds), reference.first);
      assert.deepEqual(actual, expected);
      const command = actual.invocations[0]; assert.ok(command);
      assert.equal(Reflect.set(command, "recordedAt", "2000-01-01T00:00:00.000Z"), true);
      assert.deepEqual(observed.read(() => lookupRead(journal, runs, manifests, retryIds), reference.second), expected);
    });
    const keys = [...runs.map(run => run.envelope.runId), ...manifests.map(manifest => manifest.manifestId)];
    observed.checkBudget();
    assert.deepEqual(observed.reads, new Map(keys.map(key => [key, 1])));
    assert.deepEqual(observed.scans, []);
  } finally { observed.restore(); }
  checkRefreshedReceipt(f);
  using raw = new DatabaseSync(f.path, { readOnly: true });
  for (const refresh of [false, true]) {
    const command: typeof expected.invocations[number] = refresh ? expected.runs[0].refreshes[0] : expected.invocations[0];
    assert.ok(command);
    const row = raw.prepare("SELECT * FROM commands WHERE id=?").get(command.commandId);
    assert.ok(row);
    const repeated = () => {
      const result = lookupRead(journal, runs, manifests, retryIds);
      assert.deepEqual(commandFromRow(row), command);
      if (refresh) result.runs[0].refreshes = [...result.runs[0].refreshes, command];
      return result;
    };
    const duplicate = repeated();
    if (refresh) assert.equal(duplicate.runs[0].refreshes.length, expected.runs[0].refreshes.length + 1);
    else assert.deepEqual(duplicate, expected);
    const control = observeLookups();
    try {
      f.database.withAuthorityReadSnapshot(() => {
        f.database.dashboard.summaryWorkflows();
        assert.throws(() => control.read(() => assert.deepEqual(repeated(), duplicate), reference.first), /selected command decoders/u);
      });
    } finally { control.restore(); }
  }
});
it("reads archived and current lifecycle commands through the attached history in archive-then-native order", async () => {
  const { f, runs: archivedRuns, manifests, retryIds, fixture } = await settledRetriedDelegation();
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
  const resumeId = randomUUID();
  current = requireLifecycleApplied(lifecycle.resumePaused({ commandId: resumeId, runId: native.envelope.runId, expectedVersion: current.version }));
  const history = copy.database.history.dashboardHistory();
  const runs = [...archivedRuns, current];
  const journal = history.authority.lifecycleJournal;
  const expected = lookupRead(journal, runs, manifests, retryIds);
  const reference = lookupBudget(fixture, resumeId);
  assert.deepEqual(expected.invocations.map(command => command?.commandId), fixture.invocations);
  assert.ok(expected.runs.some(run => run.refreshes.length > 0) && expected.invocations.every(command => command !== undefined));
  assert.ok(expected.runs.at(-1)?.resume !== undefined);
  history.dashboard.summaryWorkflows();
  const observed = observeLookups();
  try {
    history.withAuthorityReadSnapshot(() => {
      history.dashboard.summaryWorkflows();
      assert.deepEqual(observed.read(() => lookupRead(journal, runs, manifests, retryIds), reference.first), expected);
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
