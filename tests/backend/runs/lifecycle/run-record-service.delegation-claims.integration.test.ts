import * as delegationAuthority from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { syntheticDatabasePath } from "../../../support/helpers/synthetic-database-admission.js";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { DelegationEdgeIdSchema, ItemIdSchema, RunIdSchema } from "../../../../src/rules/identity/ids.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { testAdmittedWorker, testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { createDelegationFixture, terminal } from "../../../support/helpers/backend/delegation-policy-world.js";

const world = createRunExecutorTestWorld();
afterEach(world.cleanup);

it("keeps a delegated child home null for an unreadable parent and claims it after repair", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade" });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const child = f.child(), owner = testWorkerLifetime(f.database, f.root.envelope.workflow, 1);
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const claim = () => f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
    workerId: owner.workerId, runtimeConfig: { generation: runtime.generation,
      settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  const peer = new DatabaseSync(f.path);
  try {
    peer.prepare("UPDATE runs SET parent_id=NULL WHERE id=?").run(child.envelope.runId);
    assert.throws(claim, /parent_id.*whole-record JSON/u);
  } finally {
    peer.prepare("UPDATE runs SET parent_id=? WHERE id=?").run(f.root.envelope.runId, child.envelope.runId);
    peer.close();
  }
  const writes = vi.spyOn(StatementSync.prototype, "run");
  const ancestor = new DatabaseSync(f.path);
  try {
    ancestor.prepare("UPDATE runs SET parent_id=? WHERE id=?").run(child.envelope.runId, f.root.envelope.runId);
    assert.throws(claim, /parent_id.*whole-record JSON/u);
    const route = writes.mock.contexts.findIndex((statement, index) => {
      const boundId: unknown = writes.mock.calls[index]?.[0];
      return statement instanceof StatementSync && statement.sourceSQL === "INSERT INTO temp.claim_routes VALUES(?,?)"
        && boundId === child.envelope.runId;
    });
    assert.deepEqual(writes.mock.calls[route], [child.envelope.runId, null]);
  } finally {
    writes.mockRestore();
    ancestor.prepare("UPDATE runs SET parent_id=NULL WHERE id=?").run(f.root.envelope.runId);
    ancestor.close();
  }
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    const claimed = claim();
    assert.ok(claimed.state === "applied" && "run" in claimed);
    assert.equal(claimed.run.envelope.runId, child.envelope.runId);
    assert.ok(prepare.mock.calls.every(([sql]) => !/^\s*SELECT \* FROM runs WHERE state='queued'/u.test(sql)),
      "delegated claims must not load the global queue");
  } finally { prepare.mockRestore(); }
});

it("rebuilds a queued route missing from the change log and refuses excessive ancestry", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade" });
  const foreignWorker = f.modules.find(module => module.descriptor.id !== f.root.envelope.workflow);
  assert.ok(foreignWorker);
  const workflow = foreignWorker.descriptor.id;
  const { workerId } = testAdmittedWorker(f.database, f.clock, { path: f.path, workflow, poolIndex: 1, browserSystems: [] });
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const { runNumber: _runNumber, ...template } = f.root;
  const raw = new DatabaseSync(f.path);
  try {
    const parentLink = (runId: typeof template.envelope.runId) => ({ runId, tracePrefix: template.envelope.traceId, edgeId: DelegationEdgeIdSchema.parse("test-child") });
    const append = (parent?: typeof template.envelope.runId) => {
      const id = RunIdSchema.parse(randomUUID());
      const row = runRecordColumns({ ...template, envelope: { ...template.envelope,
        runId: id, itemId: ItemIdSchema.parse(randomUUID()), priority: "interactive",
        ...(parent === undefined ? {} : { parent: parentLink(parent) }),
      } });
      const keys = Object.keys(row);
      raw.prepare(`INSERT INTO runs (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...Object.values(row));
      return id;
    };
    let parent = template.envelope.runId;
    for (let level = 1; level < 16; level += 1) parent = append(parent);
    const claim = () => f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow, workerId,
      runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
        settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
    assert.deepEqual(claim(), { state: "refused", refusal: { reason: "none-eligible" } });
    const extraRoot = append();
    const gap = raw.prepare("DELETE FROM authority_changes WHERE table_name='runs' AND json_extract(row_key,'$[0]')=?").run(extraRoot);
    assert.equal(gap.changes, 1);
    const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
    try {
      assert.deepEqual(claim(), { state: "refused", refusal: { reason: "none-eligible" } });
      const connection = prepare.mock.contexts[prepare.mock.calls.findIndex(([sql]) => sql.includes("FROM temp.claim_routes AS route"))];
      assert.ok(connection instanceof DatabaseSync);
      assert.equal(connection.prepare("SELECT home FROM temp.claim_routes WHERE run_id=?").get(extraRoot)?.home, template.envelope.workflow);
    } finally { prepare.mockRestore(); }
    raw.prepare("UPDATE runs SET parent_id=?,envelope_json=json_set(envelope_json,'$.parent',json(?)) WHERE id=?")
      .run(extraRoot, JSON.stringify(parentLink(extraRoot)), template.envelope.runId);
    assert.throws(claim, /delegation-ancestry-cycle-or-depth/u);
  } finally { raw.close(); }
});

it("keeps idle claims off same-home terminal history after warming and a journal gap", async () => {
  const f = await createDelegationFixture(world, { policy: "cascade" });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "done");
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "done");
  terminal(f.currentRoot(), "done");
  terminal(f.child(), "done");
  const workflow = f.root.envelope.workflow, { workerId } = testWorkerLifetime(f.database, workflow, 1);
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const idle = () => assert.deepEqual(f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow, workerId,
    runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
      settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } }), { state: "refused", refusal: { reason: "none-eligible" } });
  idle();
  const raw = new DatabaseSync(f.path);
  const prepare = vi.spyOn(DatabaseSync.prototype, "prepare");
  try {
    idle();
    const warmQueries = prepare.mock.calls.map(([sql]) => sql);
    raw.prepare("UPDATE runs SET updated_at=updated_at WHERE id=?").run(f.root.envelope.runId);
    raw.exec("DELETE FROM authority_changes WHERE seq=(SELECT max(seq) FROM authority_changes)");
    prepare.mockClear();
    idle();
    const gapQueries = prepare.mock.calls.map(([sql]) => sql);
    for (const queries of [warmQueries, gapQueries]) {
      assert.ok(queries.every(sql => !/WITH RECURSIVE home\(id\)|SELECT \* FROM runs ORDER BY id/u.test(sql)),
        "idle claims must not walk or decode retained history");
    }
  } finally { prepare.mockRestore(); raw.close(); }
});

it("reuses native group authentication only within a current execution observation and refuses fresh mutation or tampering", async () => {
  const authenticate = vi.spyOn(delegationAuthority, "authenticateDelegationGroup"), f = await createDelegationFixture(world, { policy: "cascade" });
  assert.equal((await f.execution.step(f.root, world.SIGNAL)).outcome.state, "yielded-delegation");
  const child = f.child(), owner = testWorkerLifetime(f.database, f.root.envelope.workflow, 1);
  const runtime = f.database.authority.runtimeConfig.get(); assert.ok(runtime);
  const claimed = f.execution.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.root.envelope.workflow,
    workerId: owner.workerId, runtimeConfig: { generation: runtime.generation,
      settingsRevision: runtime.settingsRevision, settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  assert.ok(claimed.state === "applied" && "run" in claimed);
  assert.equal(claimed.run.envelope.runId, child.envelope.runId);
  const request = { runId: child.envelope.runId, claim: { workerId: owner.workerId, claimGeneration: claimed.run.claimGeneration } };
  authenticate.mockClear();
  try {
    f.database.withAuthorityTransaction(() => {
      f.database.runLifecycle.assertCurrentExecution(request);
      assert.equal(authenticate.mock.calls.length, 1);
      f.database.runLifecycle.assertCurrentExecution(request);
      assert.equal(authenticate.mock.calls.length, 2);
    });
    authenticate.mockClear();
    f.database.withAuthorityReadSnapshot(() => {
      f.database.runLifecycle.assertCurrentExecution(request);
      f.database.runLifecycle.assertCurrentExecution(request);
      assert.equal(authenticate.mock.calls.length, 1);
      const manifest = f.database.authority.delegationManifests.listByParentRun(f.root.envelope.runId)[0]; assert.ok(manifest);
      const group = f.database.authority.dependencies.authenticateGroup(manifest);
      group.children.splice(0);
      assert.equal(f.database.authority.dependencies.authenticateGroup(manifest).children.length, 1);
    });
    authenticate.mockClear();
    f.database.runLifecycle.assertCurrentExecution(request);
    f.database.runLifecycle.assertCurrentExecution(request);
    assert.equal(authenticate.mock.calls.length, 2);
    assert.throws(() => f.database.runLifecycle.assertCurrentExecution({ ...request, claim: { ...request.claim,
      claimGeneration: request.claim.claimGeneration + 1 } }), /worker-execution-lost/u);
    const rollback = new Error("rollback native observation mutation");
    assert.throws(() => f.database.withAuthorityTransaction(() => {
      f.database.runLifecycle.assertCurrentExecution(request);
      assert.equal(f.execution.kernel.execute(f.cancel()).state, "applied");
      assert.throws(() => f.database.runLifecycle.assertCurrentExecution(request), /worker-execution-lost/u);
      throw rollback;
    }), error => error === rollback);
    assert.equal(f.currentRoot().cancelRequested, undefined);
    f.database.runLifecycle.assertCurrentExecution(request);
    const invocation = f.database.authority.lifecycleJournal.listDelegationInvocations(f.root.envelope.runId)[0]; assert.ok(invocation);
    const raw = new DatabaseSync(syntheticDatabasePath(f.database));
    const digest = raw.prepare("SELECT request_digest FROM commands WHERE id=?").get(invocation.commandId)?.request_digest;
    assert.ok(typeof digest === "string");
    try {
      raw.prepare("UPDATE commands SET request_digest=? WHERE id=?").run("0".repeat(64), invocation.commandId);
      assert.throws(() => f.database.runLifecycle.assertCurrentExecution(request), /command-row-identity-mismatch/u);
    } finally {
      raw.prepare("UPDATE commands SET request_digest=? WHERE id=?").run(digest, invocation.commandId);
      raw.close();
    }
    f.database.runLifecycle.assertCurrentExecution(request);
  } finally { authenticate.mockRestore(); }
});
