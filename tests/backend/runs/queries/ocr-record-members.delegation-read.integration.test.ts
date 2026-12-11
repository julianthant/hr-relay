import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync, StatementSync, type SQLTagStore } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { requireLifecycleApplied } from "../../../../src/backend/runs/lifecycle/run-record-service.js";
import { selectRunRuntime } from "../../../../src/backend/runs/settings/run-settings.js";
import { RuntimeLifetimeLock } from "../../../../src/backend/storage/admission/lifetime-lock.js";
import { testWorkerLifetime } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { readOcrQueueMembers } from "../../../../src/backend/runs/queries/ocr-record-members.js";
import { authenticateDelegationGroup } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { authenticateRootRun } from "../../../../src/backend/storage/sqlite/delegation-root-authority.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import { ActorIdSchema, NodeIdSchema } from "../../../../src/rules/identity/ids.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { EXECUTOR_EID, healthyCrmDriver, sessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);
type Fixture = Awaited<ReturnType<typeof lookupFixture>>;

const LOOKUP_NAMES = ["Example, Avery", "Example, Robin", "Example, Avery"];

async function lookupFixture() {
  const person = { emplId: EXECUTOR_EID, name: "Example, Avery", department: "Housing Dining Hospitality", jobTitle: "Fixture employee",
    employeeStatus: "active" as const, hdh: true, hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
  const sessions = sessionFactoryHarness({ ucpath: () => createDeterministicUcpathPersonOrgDriver({ results: [person],
    selection: { status: "resolved", selected: person, candidateEids: [EXECUTOR_EID] } }), crm: () => healthyCrmDriver() });
  const createTagStore = vi.spyOn(DatabaseSync.prototype, "createTagStore");
  try {
    const fixture = await world.fixture({ record: true, release: true, pageCount: 3, lookupNames: LOOKUP_NAMES, pauseAtLookup: true, sessions });
    const tagStores = createTagStore.mock.results.flatMap(result => result.type === "return" ? [result.value] : []);
    return { ...fixture, tagStores };
  } finally { createTagStore.mockRestore(); }
}

function readMembers(f: Fixture) {
  return readOcrQueueMembers(f.database.authority, f.canonical.lifecycle, f.run.envelope.runId, f.resolve);
}

function countCommandReads<Result>(
  tagStores: readonly SQLTagStore[], ids: readonly string[], read: () => Result,
): { result: Result; reads: number[] } {
  const reads = ids.map(() => 0);
  const count = (sql: string, parameters: readonly unknown[]) => {
    if (!/\bFROM commands\b/u.test(sql)) return;
    for (const [index, id] of ids.entries()) if (parameters.includes(id)) reads[index] = (reads[index] ?? 0) + 1;
  };
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with the original statement.
  const { get, all } = StatementSync.prototype;
  const statementGet = vi.spyOn(StatementSync.prototype, "get").mockImplementation(function (this: StatementSync, ...parameters) {
    count(this.sourceSQL, parameters);
    return Reflect.apply(get, this, parameters);
  });
  const statementAll = vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (this: StatementSync, ...parameters) {
    count(this.sourceSQL, parameters);
    return Reflect.apply(all, this, parameters);
  });
  const tagged = tagStores.flatMap(store => [vi.spyOn(store, "get"), vi.spyOn(store, "all")]);
  try {
    const result = read();
    for (const probe of tagged) {
      for (const [sql, ...parameters] of probe.mock.calls) count(sql.join("?"), parameters);
    }
    return { result, reads };
  } finally {
    for (const probe of tagged) probe.mockRestore();
    statementAll.mockRestore();
    statementGet.mockRestore();
  }
}

it("authenticates each delegation group and the root run once in one read of an OCR run's record members", async () => {
  const f = await lookupFixture();
  const repositories = f.database.authority;
  const groups = repositories.dependencies.groups(f.run.envelope.runId, "retained").filter(({ group }) => group.children.length > 0);
  assert.deepEqual(groups.map(({ group }) => group.invocation.nodeId).toSorted(), ["lookup-identities", "read-pages"]);
  const proofs = [...groups.map(({ group }) => lifecycleCommandId("delegation-child-create", { invocationCommandId: group.invocation.commandId, index: 0 })),
    authenticateRootRun(repositories, f.run).create.commandId];
  const { result, reads } = countCommandReads(f.tagStores, proofs, () => f.database.withAuthorityReadSnapshot(() => readMembers(f)));
  assert.deepEqual(result?.members.map(member => member.statusLabel), ["Looking up", "Looking up", "Looking up"]);
  assert.deepEqual(reads, [1, 1, 1]);
});

it("refuses a tampered delegation group on every read of a snapshot and again in the next snapshot", async () => {
  const f = await lookupFixture();
  const pages = f.database.authority.dependencies.groups(f.run.envelope.runId).find(({ group }) => group.invocation.nodeId === "read-pages");
  const member = pages?.group.children[0]; assert.ok(member);
  assert.equal(f.database.withAuthorityReadSnapshot(() => readMembers(f))?.members.length, 3);
  const raw = new DatabaseSync(f.path);
  try {
    const tampered = raw.prepare("UPDATE delegation_dependencies SET payload_json = replace(payload_json, ?, ?) WHERE id = ?")
      .run(`"childItemId":${JSON.stringify(member.dependency.childItemId)}`, `"childItemId":${JSON.stringify(randomUUID())}`, member.dependency.dependencyId);
    assert.equal(tampered.changes, 1);
  } finally { raw.close(); }
  const refusal = /^delegation-dependency-binding-mismatch$/;
  f.database.withAuthorityReadSnapshot(() => {
    assert.throws(() => readMembers(f), { message: refusal });
    assert.throws(() => readMembers(f), { message: refusal });
  });
  assert.throws(() => f.database.withAuthorityReadSnapshot(() => readMembers(f)), { message: refusal });
});

it("shows a lookup that settles between two reads in the second read", async () => {
  const f = await lookupFixture();
  const labels = () => f.database.withAuthorityReadSnapshot(() => {
    const first = readMembers(f)?.members.map(member => member.statusLabel);
    assert.deepEqual(readMembers(f)?.members.map(member => member.statusLabel), first);
    return first;
  });
  assert.deepEqual(labels(), ["Looking up", "Looking up", "Looking up"]);
  const settled = await f.canonical.step(f.run, new AbortController().signal);
  assert.equal(settled.run.envelope.workflow, "person-lookup");
  assert.equal(settled.outcome.state, "done");
  assert.deepEqual(labels(), ["Verified", "Looking up", "Verified"]);
});

it("keeps an interrupted lookup on the records that share it and opens its Logs", async () => {
  const f = await lookupFixture();
  const { lifecycle } = f.canonical;
  const workflow = f.run.envelope.workflow;
  const worker = testWorkerLifetime(f.database, workflow, 1);
  const claimed = requireLifecycleApplied(lifecycle.claimNext({
    commandId: randomUUID(), workflow, workerId: worker.workerId, runtimeConfig: selectRunRuntime(f.database.authority),
  }));
  assert.equal(claimed.envelope.workflow, "person-lookup");
  const runId = claimed.envelope.runId;
  const lock = f.admission.lifetime;
  assert.ok(lock instanceof RuntimeLifetimeLock);
  const interrupted = requireLifecycleApplied(lifecycle.recoverCrash({ commandId: randomUUID(), runId, expectedVersion: claimed.version,
    claim: { workerId: worker.workerId, claimGeneration: claimed.claimGeneration }, now: f.clock.now().toISOString() }, lock));
  assert.equal(interrupted.lifecycle.state, "terminal");
  const members = readMembers(f)?.members;
  assert.deepEqual(members?.map(member => member.statusLabel), ["Interrupted", "Looking up", "Interrupted"]);
  for (const index of [0, 2]) {
    const member = members?.[index];
    assert.ok(member);
    assert.equal(member.status, "interrupted");
    assert.equal(member.target.section, "logs");
    assert.equal(member.target.runId, runId);
  }
});

it("keeps the read snapshot's authentications out of write transactions and repository copies, and hands out copies", async () => {
  const f = await lookupFixture();
  const authority = f.database.authority;
  const root = [authenticateRootRun(authority, f.run).create.commandId];
  const twice = (repositories: typeof authority) => { authenticateRootRun(repositories, f.run); authenticateRootRun(repositories, f.run); };
  assert.deepEqual(countCommandReads(f.tagStores, root, () => f.database.withAuthorityReadSnapshot(() => twice(authority))).reads, [1]);
  assert.deepEqual(countCommandReads(f.tagStores, root, () => f.database.withAuthorityTransaction(repositories => twice(repositories))).reads, [2]);
  const getCommand = vi.fn((id: string) => authority.lifecycleJournal.getCommand(id));
  const copy = { ...authority, lifecycleJournal: { ...authority.lifecycleJournal, getCommand } };
  assert.deepEqual(countCommandReads(f.tagStores, root, () => f.database.withAuthorityReadSnapshot(() => twice(copy))).reads, [1]);
  assert.equal(getCommand.mock.calls.filter(([id]) => id === root[0]).length, 2);

  const manifest = authority.dependencies.groups(f.run.envelope.runId).find(({ group }) => group.invocation.nodeId === "read-pages")?.manifest;
  assert.ok(manifest);
  f.database.withAuthorityReadSnapshot(() => {
    const proof = authenticateRootRun(authority, f.run), requestedBy = proof.command.requestedBy;
    proof.command.requestedBy = ActorIdSchema.parse("someone-else");
    assert.equal(authenticateRootRun(authority, f.run).command.requestedBy, requestedBy);
    const group = authenticateDelegationGroup(authority, manifest);
    group.invocation.nodeId = NodeIdSchema.parse("another-node");
    assert.equal(authenticateDelegationGroup(authority, manifest).invocation.nodeId, "read-pages");
  });
});
