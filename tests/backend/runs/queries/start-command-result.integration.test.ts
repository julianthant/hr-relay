import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { afterAll, afterEach, describe, it, vi } from "vitest";
import { createStartCommandResultQuery } from "../../../../src/backend/runs/queries/start-command-result.js";
import { CommandAuditRecordSchema, CommandRequestSchema, StartCommandRequestSchema, type CommandAuditRecord } from "../../../../src/rules/commands/commands.js";
import { importIsolatedProfileData } from "../../../../src/backend/storage/maintenance/isolated-library-import.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { historyArchivePath } from "../../../../src/backend/storage/sqlite/isolated-history-store.js";
import type { DashboardApp } from "../../../../src/backend/transports/http/routes/api-types.js";
import { registerCommandResultReads } from "../../../../src/backend/transports/http/routes/commands.js";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { singleAppliedRunId } from "../../../support/fixtures/operator-command-fixtures.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createCommandKernelTestWorld } from "../../../support/helpers/backend/command-kernel-harness.js";
import { createBackupFixtures } from "../../../support/helpers/storage/backup-fixtures.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());
const world = createCommandKernelTestWorld(profileFixtures.create);
const { createHarness, createPlan, startCommand, rejectActiveDescriptor, supersedeDescriptor, runCommand } = world;
const REGISTERED = { resolve: () => true };
const NOT_HELD = () => undefined;

afterEach(async () => {
  for (const database of world.openDatabases.splice(0)) database.close();
  for (const profile of world.profiles.splice(0)) await profile.close();
  for (const root of world.roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("the recorded answer of a Start", () => {
  it("serves an applied start with its run and a refused start with its refusal, and writes nothing", async () => {
    const harness = await createHarness();
    const query = createStartCommandResultQuery(harness.database, REGISTERED, NOT_HELD);
    const accepted = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800000"])));
    const applied = harness.kernel.execute(accepted);
    assert.equal(applied.state, "applied");
    const late = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800001"])));
    harness.clock.advanceWall(3_600_000);
    const refused = harness.kernel.execute(late);
    assert.equal(refused.state, "rejected");

    const before = harness.database.getMeta().authorityGeneration;
    const recorded = query(accepted.commandId);
    assert.deepEqual(recorded, { state: "recorded", request: accepted, result: applied });
    assert.ok(recorded.state === "recorded");
    assert.ok(harness.database.authority.runs.get(singleAppliedRunId(recorded.result)));
    assert.deepEqual(query(late.commandId), { state: "recorded", request: late, result: refused });
    assert.equal(harness.database.getMeta().authorityGeneration, before);
  });

  it("tells a start that never arrived from one that is still being decided", async () => {
    const harness = await createHarness();
    const query = createStartCommandResultQuery(harness.database, REGISTERED, NOT_HELD);
    const journaled = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800000"])));
    assert.deepEqual(query(journaled.commandId), { state: "unavailable" });
    harness.database.authority.commands.insert(journaled);
    assert.deepEqual(query(journaled.commandId), { state: "pending" });
  });

  it("serves no command of another family, another operator or a workflow this build does not have", async () => {
    const harness = await createHarness();
    const query = createStartCommandResultQuery(harness.database, REGISTERED, NOT_HELD);
    const accepted = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800000"])));
    assert.equal(harness.kernel.execute(accepted).state, "applied");
    assert.deepEqual(createStartCommandResultQuery(harness.database, { resolve: () => undefined }, NOT_HELD)(accepted.commandId), { state: "unavailable" });

    const foreign = StartCommandRequestSchema.parse({ ...accepted, commandId: randomUUID(), requestedBy: "other-actor" });
    harness.database.authority.commands.insert(foreign);
    assert.deepEqual(query(foreign.commandId), { state: "unavailable" });

    const other = CommandRequestSchema.parse({ commandId: randomUUID(), requestedAt: NOW, requestedBy: "local-operator", source: "dashboard",
      family: "intake", type: "validate-intake", target: { intakeSessionId: randomUUID(), expectedVersion: 1 } });
    harness.database.authority.commands.insert(other);
    assert.deepEqual(query(other.commandId), { state: "unavailable" });
  });
});

function queryWith(database: AuthorityDatabase, patch: Partial<AuthorityDatabase["authority"]>) {
  return createStartCommandResultQuery({
    authority: { ...database.authority, ...patch },
    withAuthorityReadSnapshot: read => database.withAuthorityReadSnapshot(read),
  }, REGISTERED, NOT_HELD);
}

function pairedAuditQuery(database: AuthorityDatabase, audit: CommandAuditRecord) {
  const commandAudits = { ...database.authority.commandAudits, findByCommand: () => audit };
  const commands = { ...database.authority.commands, getWithSettlement: () => ({ request: audit.request, outcome: canonicalJsonStringify(audit) }) };
  return queryWith(database, { commandAudits, commands });
}

it("requires refused Start audits to match the settled command outcome", async () => {
  const { database, harness, kernel, request, audit } = await recordedStart();
  const late = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800003"])));
  harness.clock.advanceWall(3_600_000);
  const refused = kernel.execute(late);
  assert.ok(refused.state === "rejected");
  const query = createStartCommandResultQuery(database, REGISTERED, NOT_HELD);
  assert.deepEqual(query(late.commandId), { state: "recorded", request: late, result: refused });

  const forged = CommandAuditRecordSchema.parse({ ...audit, result: { ...refused, commandId: request.commandId }, versionChanges: [] });
  const commandAudits = { ...database.authority.commandAudits, findByCommand: () => forged };
  assert.throws(() => queryWith(database, { commandAudits })(request.commandId), /start-command-result-settlement-mismatch/u);

  const refusalAudit = database.authority.commandAudits.findByCommand(late.commandId);
  assert.ok(refusalAudit?.result.state === "rejected");
  const altered = CommandAuditRecordSchema.parse({ ...refusalAudit, result: { ...refusalAudit.result, message: "Synthetic contradictory result" } });
  const changedRefusal = { ...database.authority.commandAudits, findByCommand: () => altered };
  assert.throws(() => queryWith(database, { commandAudits: changedRefusal })(late.commandId), /start-command-result-settlement-mismatch/u);

  const absentAudit = { ...database.authority.commandAudits, findByCommand: () => undefined };
  assert.throws(() => queryWith(database, { commandAudits: absentAudit })(late.commandId), /start-command-result-settlement-mismatch/u);
});

async function recordedStart() {
  const harness = await createHarness();
  const { database, kernel } = harness;
  const request = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800002"])));
  const result = kernel.execute(request);
  const runId = singleAppliedRunId(result);
  const audit = database.authority.commandAudits.findByCommand(request.commandId);
  assert.ok(audit?.result.state === "applied");
  return { database, kernel, harness, request, audit, runId };
}

const TARGET_MUTATIONS = [
  { case: "another Start's root", change: (_root: string, other: string) => [other] },
  { case: "a missing root", change: () => [] },
  { case: "a duplicate root", change: (root: string) => [root, root] },
  { case: "an unrelated extra root", change: (root: string, other: string) => [root, other] },
];

function substituteRunTargets(audit: CommandAuditRecord, ids: readonly string[]) {
  assert.ok(audit.result.state === "applied");
  const targets = ids.map(runId => ({ family: "run", runId }));
  return CommandAuditRecordSchema.parse({ ...audit, result: { ...audit.result,
    affectedTargets: [...audit.result.affectedTargets.filter(target => target.family !== "run"), ...targets] },
    versionChanges: [...audit.versionChanges.filter(change => change.target.family !== "run"),
      ...targets.map(target => ({ target, before: 0, after: 1 }))],
  });
}

it.each(TARGET_MUTATIONS)("refuses an applied Start audit naming $case", async ({ change }) => {
  const { database, harness, kernel, request, audit, runId } = await recordedStart();
  const unrelated = singleAppliedRunId(kernel.execute(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800003"]))));
  const altered = substituteRunTargets(audit, change(runId, unrelated));
  const before = database.getMeta().authorityGeneration;
  assert.throws(() => pairedAuditQuery(database, altered)(request.commandId), /start-command-result-/u);
  assert.equal(database.getMeta().authorityGeneration, before);
});

it("refuses a fabricated version for a newly created Start run", async () => {
  const { database, request, audit, runId } = await recordedStart();
  const altered = CommandAuditRecordSchema.parse({ ...audit, versionChanges: audit.versionChanges.map(change =>
    change.target.family === "run" && change.target.runId === runId ? { ...change, after: 99 } : change) });
  assert.throws(() => pairedAuditQuery(database, altered)(request.commandId), /start-command-result-/u);
});

it("keeps native receipt statements constant across a multi-entry Start", async () => {
  const harness = await createHarness();
  const { database, kernel } = harness;
  const start = (entries: readonly string[]) => {
    const request = StartCommandRequestSchema.parse(startCommand(createPlan(harness, rejectActiveDescriptor, entries)));
    const result = kernel.execute(request);
    assert.ok(result.state === "applied");
    assert.equal(result.affectedTargets.filter(target => target.family === "run").length, entries.length);
    return { request, result };
  };
  const single = start(["10800000"]);
  const multiple = start(["10800001", "10800002", "10800003", "10800004"]);
  const query = createStartCommandResultQuery(database, REGISTERED, NOT_HELD);
  using all = vi.spyOn(StatementSync.prototype, "all");
  using get = vi.spyOn(StatementSync.prototype, "get");
  const queryStatements = ({ request, result }: typeof single) => {
    all.mockClear();
    get.mockClear();
    assert.deepEqual(query(request.commandId), { state: "recorded", request, result });
    const executed = [...all.mock.contexts, ...get.mock.contexts]
      .flatMap(statement => statement instanceof StatementSync ? [statement.sourceSQL] : [])
      .filter(sql => /FROM (?:command_audits|commands)\b/u.test(sql));
    return {
      executed: executed.length,
      batched: executed.filter(sql => /WHERE (?:id|command_id) IN \(SELECT value FROM json_each/u.test(sql)).length,
    };
  };
  const singleStatements = queryStatements(single);
  assert.equal(singleStatements.batched, 2);
  assert.deepEqual(queryStatements(multiple), singleStatements);
});

it("executes three indexed journal statements for a scoped receipt batch", async () => {
  const { database, request } = await recordedStart();
  const id = lifecycleCommandId("operator-create", { commandId: request.commandId, entry: 0 });
  using prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  using all = vi.spyOn(StatementSync.prototype, "all");
  const receipts = database.withAuthorityReadSnapshot(() => database.authority.lifecycleJournal.readRunReceipts([id], request.commandId));
  assert.equal(receipts.get(id)?.request.operation, "create");
  const executed = all.mock.contexts.filter(statement => statement instanceof StatementSync)
    .filter(statement => /SELECT \* FROM (?:commands|command_audits)\b/u.test(statement.sourceSQL));
  assert.equal(executed.length, 3);
  for (const statement of executed) {
    const sql = statement.sourceSQL.trim(), found = prepare.mock.calls.findIndex(([input]) => input === sql);
    const connection = prepare.mock.contexts[found];
    assert.ok(connection instanceof DatabaseSync);
    const values = sql.includes("sourceCommandId") ? [request.commandId] : [JSON.stringify([id])];
    const plan = connection.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values).map(row => String(row.detail));
    const key = sql.includes("sourceCommandId") ? /SEARCH commands USING INDEX commands_source_command_idx/u
      : sql.includes("command_audits") ? /SEARCH command_audits USING INDEX command_audits_command_idx/u
      : /SEARCH commands USING INDEX .*\(id=\?\)/u;
    assert.ok(plan.some(detail => key.test(detail)), plan.join("\n"));
    assert.ok(plan.every(detail => !/^SCAN (?:commands|command_audits)\b/u.test(detail)), plan.join("\n"));
  }
});

it("refuses an unrelated older run presented as a Start supersession", async () => {
  const { database, harness, kernel, request, audit } = await recordedStart();
  const unrelated = singleAppliedRunId(kernel.execute(startCommand(createPlan(harness, rejectActiveDescriptor, ["10800003"]))));
  assert.ok(audit.result.state === "applied");
  const target = { family: "run", runId: unrelated };
  const altered = CommandAuditRecordSchema.parse({ ...audit, result: { ...audit.result,
    affectedTargets: [...audit.result.affectedTargets, target] },
    versionChanges: [...audit.versionChanges, { target, before: 1, after: 2 }],
  });
  assert.throws(() => pairedAuditQuery(database, altered)(request.commandId), /start-command-result-/u);
});

it("refuses an applied Start missing its consumed plan from the execution store", async () => {
  const { database, request } = await recordedStart();
  const startPlans = { ...database.authority.startPlans, get: () => undefined };
  assert.throws(() => queryWith(database, { startPlans })(request.commandId), /start-command-result-plan-mismatch/u);
});

it("refuses an applied Start whose consumed plan mode contradicts its creation journal", async () => {
  const { database, request } = await recordedStart();
  const plan = database.authority.startPlans.get(request.target.startPlanId);
  assert.ok(plan);
  const startPlans = { ...database.authority.startPlans, get: () => ({ ...plan, dryRun: !plan.dryRun }) };
  const before = database.getMeta().authorityGeneration;
  assert.throws(() => queryWith(database, { startPlans })(request.commandId), /start-command-result-/u);
  assert.equal(database.getMeta().authorityGeneration, before);
});

it("refuses an applied Start missing its native creation receipt", async () => {
  const { database, request } = await recordedStart();
  const missing = lifecycleCommandId("operator-create", { commandId: request.commandId, entry: 0 });
  const lifecycleJournal = { ...database.authority.lifecycleJournal,
    readRunReceipts: (ids: readonly string[], source?: string) =>
      database.authority.lifecycleJournal.readRunReceipts(ids.filter(id => id !== missing), source) };
  assert.throws(() => queryWith(database, { lifecycleJournal })(request.commandId), /start-command-result-/u);
});

it("refuses a native Start creation receipt reporting terminal evidence", async () => {
  const { database, request } = await recordedStart();
  const lifecycleJournal = { ...database.authority.lifecycleJournal,
    readRunReceipts: (ids: readonly string[], source?: string) => {
      const receipts = new Map(database.authority.lifecycleJournal.readRunReceipts(ids, source));
      const id = ids[0];
      assert.ok(id);
      const audit = receipts.get(id);
      assert.ok(audit?.result.kind === "run");
      receipts.set(id, { ...audit, result: { ...audit.result, terminal: { outcome: "superseded", endedAt: audit.completedAt } } });
      return receipts;
    } };
  assert.throws(() => queryWith(database, { lifecycleJournal })(request.commandId), /start-command-result-created-run-mismatch/u);
});

it("requires the native Start supersession transition to request supersession", async () => {
  const harness = await createHarness();
  const { database, kernel } = harness;
  const start = () => StartCommandRequestSchema.parse(startCommand(createPlan(harness, supersedeDescriptor, ["10800004"])));
  const prior = singleAppliedRunId(kernel.execute(start()));
  const request = start();
  assert.equal(kernel.execute(request).state, "applied");
  const id = lifecycleCommandId("operator-supersede", { commandId: request.commandId, runId: prior });
  const lifecycleJournal = { ...database.authority.lifecycleJournal,
    readRunReceipts: (ids: readonly string[], source?: string) => {
      const receipts = new Map(database.authority.lifecycleJournal.readRunReceipts(ids, source));
      const audit = receipts.get(id);
      assert.ok(audit?.result.kind === "run" && audit.result.terminal?.outcome === "superseded");
      const original = audit.request.fence;
      assert.ok(original.kind === "version");
      const renamed = { commandId: id, runId: prior, expectedVersion: original.expectedVersion, displayName: null };
      receipts.set(id, { ...audit, request: { ...audit.request, request: renamed } });
      return receipts;
    } };
  assert.throws(() => queryWith(database, { lifecycleJournal })(request.commandId), /start-command-result-supersession-mismatch/u);
});

it("keeps the exact recorded replies after supersession and deletion, without reading current runs", async () => {
  const harness = await createHarness();
  const { database, kernel } = harness;
  const start = () => {
    const request = StartCommandRequestSchema.parse(startCommand(createPlan(harness, supersedeDescriptor, ["10800004"])));
    return { request, result: kernel.execute(request) };
  };
  const original = start(), replacement = start();
  const prior = database.authority.runs.get(singleAppliedRunId(original.result));
  assert.ok(prior?.lifecycle.state === "terminal" && prior.lifecycle.outcome === "superseded");
  const runId = prior.envelope.runId;
  const rename = runCommand("rename", runId, prior.version, { payload: { displayName: "Renamed synthetic run" } });
  assert.equal(kernel.execute(rename).state, "applied");
  const renamed = database.authority.runs.get(runId);
  assert.equal(renamed?.displayName, "Renamed synthetic run");
  assert.ok(renamed);
  assert.equal(kernel.execute(runCommand("delete", runId, renamed.version)).state, "applied");
  assert.equal(database.authority.runs.get(runId), undefined);
  assert.ok(database.authority.deletedRuns.get(runId));
  const runs = { ...database.authority.runs, get: () => { throw new Error("current run lookup is unavailable"); } };
  const query = queryWith(database, { runs });
  const before = database.getMeta().authorityGeneration;
  for (const { request, result } of [original, replacement]) assert.deepEqual(query(request.commandId), { state: "recorded", request, result });
  assert.equal(database.getMeta().authorityGeneration, before);
});

function startDashboardClient(database: AuthorityDatabase) {
  const app: DashboardApp = new Hono();
  registerCommandResultReads(app, { startCommandResult: createStartCommandResultQuery(database, REGISTERED, NOT_HELD) });
  return createDashboardClient({ baseUrl: "http://fixture.test", fetchImpl: async (url, init) => app.request(url, init) });
}

it("reads an exact Start receipt from isolated history after every run in its session was deleted", async () => {
  const { database, kernel, harness, request, audit, runId } = await recordedStart();
  const profile = world.profiles.at(-1);
  const run = database.authority.runs.get(runId);
  assert.ok(profile && run?.sessionId);
  const { sessionId } = run;
  const unused = createPlan(harness, rejectActiveDescriptor, ["10800003"]);
  assert.equal(kernel.execute(runCommand("cancel", runId, run.version)).state, "applied");
  const cancelled = database.authority.runs.get(runId);
  assert.ok(cancelled?.lifecycle.state === "terminal" && cancelled.lifecycle.outcome === "cancelled");
  assert.equal(kernel.execute(runCommand("delete", runId, cancelled.version)).state, "applied");
  assert.deepEqual(database.authority.runs.listByWorkflow(request.target.workflowId), []);
  const session = database.authority.runSessions.get(sessionId);
  const plan = database.authority.startPlans.get(request.target.startPlanId);
  assert.ok(session && plan?.consumedBy?.commandId === request.commandId);
  const expected = { state: "recorded", request, result: audit.result };
  assert.deepEqual(createStartCommandResultQuery(database, REGISTERED, NOT_HELD)(request.commandId), expected);
  assert.deepEqual(await startDashboardClient(database).startCommandResult(request.commandId), expected);

  const cleanups: (() => void | Promise<void>)[] = [];
  try {
    const { openCurrentWorld, takeBackup } = createBackupFixtures(cleanups, harness.clock);
    const copy = await openCurrentWorld();
    const backup = await takeBackup({ admission: profile.admission, database, backupDirectory: join(profile.stateRoot, "backups", "authority") });
    const importHistory = (destination: AuthorityDatabase) => importIsolatedProfileData(copy.admission, destination, {
      source: { manifestPath: backup.manifestPath, binding: profile.admission.profileBinding }, destination: copy.admission.profileBinding,
    }, harness.clock);
    await importHistory(copy.database);
    {
      using archive = new DatabaseSync(historyArchivePath(copy.stateRoot));
      assert.equal(Number(archive.prepare("DELETE FROM run_requests WHERE id=?").run(plan.startPlanId).changes), 1);
    }
    const incomplete = copy.database.history.dashboardHistory();
    assert.throws(() => createStartCommandResultQuery(incomplete, REGISTERED, NOT_HELD)(request.commandId), /start-command-result-plan-mismatch/u);
    assert.deepEqual(await startDashboardClient(copy.database).startCommandResult(request.commandId), { state: "unavailable" });
    copy.closeDatabase();

    const execution = AuthorityDatabase.open(copy.admission, { path: copy.authorityPath, busyTimeoutMs: 250, migrationOwner: "history-start-receipt" },
      { clock: harness.clock, credentials: copy.credentials });
    cleanups.push(() => { execution.close(); });
    await importHistory(execution);
    const before = execution.getMeta().authorityGeneration;
    assert.equal(execution.authority.startPlans.get(plan.startPlanId), undefined);
    assert.equal(execution.authority.commands.get(request.commandId), undefined);
    assert.deepEqual(await startDashboardClient(execution).startCommandResult(request.commandId), { state: "unavailable" });
    const history = execution.history.dashboardHistory();
    assert.equal(history.authority.runs.get(runId), undefined);
    assert.ok(history.authority.deletedRuns.get(runId));
    assert.deepEqual(history.authority.runSessions.get(sessionId), session);
    assert.deepEqual(createStartCommandResultQuery(history, REGISTERED, NOT_HELD)(request.commandId), expected);
    assert.throws(() => history.withAuthorityTransaction(() => assert.fail("A history transaction must never run")), /isolated-history-read-only/u);
    assert.deepEqual(history.authority.startPlans.get(plan.startPlanId), plan);
    assert.equal(history.authority.startPlans.get(unused.startPlanId), undefined);
    assert.equal(execution.getMeta().authorityGeneration, before);
  } finally {
    for (const release of cleanups.reverse()) await release();
  }
});
