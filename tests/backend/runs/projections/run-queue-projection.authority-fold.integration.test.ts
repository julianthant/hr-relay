import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import { queueDaySnapshotRun } from "../../../../src/backend/app/composition/dashboard/operator-projection.js";
import * as recordMemberReads from "../../../../src/backend/runs/queries/ocr-record-members.js";
import * as delegationAuthority from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import * as changeAdmission from "../../../../src/backend/storage/sqlite/authority-change-admission.js";
import * as nativeRunRows from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { applyDashboardDayPatch } from "../../../../src/dashboard/client/index.js";
import { advanceQueueRevision } from "../../../../src/models/dashboard/queue-revision.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { instantOffsetOf, makeWorld, runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { testRunService } from "../../../support/fixtures/run-lifecycle-fixtures.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { EXECUTOR_EID, healthyCrmDriver, sessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { RunQueueProjectionChange } from "../../../../src/backend/runs/projections/run-queue-projection.js";

const ocrWorld = createOcrReviewWorld();
const familyReadSpies = () => [vi.spyOn(delegationAuthority, "readQueueParents"), vi.spyOn(delegationAuthority, "readDelegationWaitState"),
  vi.spyOn(recordMemberReads, "offeredOcrReview"), vi.spyOn(recordMemberReads, "hostedOcrRun"), vi.spyOn(recordMemberReads, "readQueueRecordMembers")];
afterEach(ocrWorld.cleanup);

async function closureValidations(work: () => void | Promise<unknown>): Promise<number> {
  const closure = vi.spyOn(changeAdmission, "admitChanges");
  const store = vi.spyOn(changeAdmission, "validateAuthorityStore");
  try {
    await work();
    return closure.mock.calls.length + store.mock.calls.length;
  } finally { closure.mockRestore(); store.mockRestore(); }
}

async function authorityFoldWorld() {
  let position = 0;
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined, changes: () => ({ position, runIds: [], evidenceRunIds: [] }),
  } });
  return {
    projection: world.projection,
    dispose: () => world.dispose(),
    advance() {
      position += 1;
      world.projection.ingestAuthority();
    },
  };
}

it("reports an evicted authority position while preserving the oldest retained cursor", async () => {
  const world = await authorityFoldWorld();
  try {
    const { projection } = world;
    world.advance();
    assert.deepEqual(projection.foldCursor(1), { state: "at", cursor: 1 });
    for (let position = 2; position <= 1025; position += 1) world.advance();
    assert.equal(projection.position(), 1025);
    assert.deepEqual(projection.foldCursor(1), { state: "evicted" });
    assert.deepEqual(projection.foldCursor(2), { state: "at", cursor: 1 });
    assert.deepEqual(projection.foldCursor(1026), { state: "ahead" });
  } finally {
    await world.dispose();
  }
});

it("rejects an aborted wait and resolves a separate wait when authority reaches the position", async () => {
  const world = await authorityFoldWorld();
  try {
    const { projection } = world;
    const controller = new AbortController();
    const reason = new Error("queue-day-wait-aborted");
    const rejected = assert.rejects(projection.whenFolded(1, controller.signal), error => error === reason);
    const waiting = projection.whenFolded(1);
    controller.abort(reason);
    await rejected;
    assert.equal(projection.position(), 0);

    world.advance();
    await waiting;
    assert.equal(projection.position(), 1);
  } finally {
    await world.dispose();
  }
});

it("settles an old generation's waiting read when authority rebuilds", async () => {
  const world = await authorityFoldWorld();
  try {
    const { projection } = world;
    const generation = projection.generation();
    const waiting = projection.whenFolded(1);

    projection.rebuildFromAuthority();
    await waiting;

    assert.ok(projection.generation() > generation);
    assert.equal(projection.position(), 0);
  } finally {
    await world.dispose();
  }
});

it("keeps a fold's cursor below a later publication at the same authority position", async () => {
  const world = await authorityFoldWorld();
  try {
    const { projection } = world;
    world.advance();
    assert.deepEqual(projection.foldCursor(1), { state: "at", cursor: 1 });

    assert.equal(projection.takeCursor(), "pc:2");
    projection.ingestAuthority();

    assert.equal(projection.position(), 1);
    assert.equal(projection.cursor(), "pc:2");
    assert.deepEqual(projection.foldCursor(1), { state: "at", cursor: 1 });
  } finally {
    await world.dispose();
  }
});

it("folds lookup changes in a 122-run batch without rebuilding siblings or unrelated runs", async () => {
  const target = runRecordOf({ seed: 63, parentSeed: 1 });
  let position = 0;
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined,
    changes: after => ({ position, runIds: after === position ? [] : [target.envelope.runId], evidenceRunIds: [] }),
  } });
  try {
    const { authority, projection, runReader } = world;
    authority.put(runRecordOf({ seed: 1, shape: "operation" }));
    authority.put(runRecordOf({ seed: 2, parentSeed: 1, shape: "operation" }));
    for (let offset = 0; offset < 60; offset += 1) {
      authority.put(runRecordOf({ seed: offset + 3, parentSeed: 2, shape: "operation-member" }));
      authority.put(runRecordOf({ seed: offset + 63, parentSeed: 1 }));
    }
    for (let seed = 200; seed < 300; seed += 1) authority.put(runRecordOf({ seed }));
    projection.rebuildFromAuthority();
    const list = vi.spyOn(runReader, "list");
    const read = vi.spyOn(runReader, "read");
    const projected = vi.fn(() => undefined);
    const familyRead = authority.queueParents;
    let parentRows = 0;
    Object.assign(authority, { recordMembers: projected, queueParents: (envelopes: Parameters<typeof familyRead>[0]) => {
      const parents = new Set(envelopes.flatMap(envelope => envelope.parent === undefined ? [] : [envelope.parent.runId]));
      parentRows += [...authority.records.values()].filter(run => run.envelope.parent !== undefined && parents.has(run.envelope.parent.runId)).length;
      return familyRead(envelopes);
    } });
    const fold = (record: RunRecord) => {
      authority.put(record);
      position += 1;
      list.mockClear();
      read.mockClear();
      projected.mockClear();
      parentRows = 0;
      const kinds: string[] = [];
      const stop = projection.onChange(change => kinds.push(change.kind));
      const stringify = vi.spyOn(JSON, "stringify");
      try { projection.ingestAuthority(); } finally { stringify.mockRestore(); stop(); }
      const serialized = stringify.mock.results.flatMap(result => result.type === "return" && typeof result.value === "string" ? [result.value] : []);
      const decoded = read.mock.calls.length + list.mock.results.reduce((total, result) =>
        total + (result.type === "return" && result.value.state === "listed" ? result.value.rows.length : 0), 0);
      return { kinds, work: { decoded, projected: projected.mock.calls.length, parentRows,
        unrelatedSerialized: serialized.some(text => text.includes(uuidOf(250))) } };
    };

    assert.deepEqual(fold(runRecordOf({ seed: 63, parentSeed: 1, version: 2, displayName: "Renamed lookup" })).work,
      { decoded: 2, projected: 2, parentRows: 61, unrelatedSerialized: false });
    const finished = fold(runRecordOf({ seed: 63, parentSeed: 1, version: 3, displayName: "Renamed lookup",
      lifecycle: { state: "terminal", outcome: "done", endedAt: instantOffsetOf(0, 1000) } }));
    assert.ok(finished.kinds.includes("snapshot"));
    assert.deepEqual(finished.work, { decoded: 2, projected: 2, parentRows: 0, unrelatedSerialized: false });
    assert.equal(projection.health().state, "live");
    assert.equal(projection.position(), position);
  } finally {
    vi.restoreAllMocks();
    await world.dispose();
  }
});

function coldOperatorProjections(f: Awaited<ReturnType<typeof ocrWorld.fixture>>, main: AuthorityDatabase, lane: AuthorityDatabase) {
  const open = (database: AuthorityDatabase) => createOperatorProjection({ database, reader: testRunService(database, f.clock),
    stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: f.run.envelope.contractFingerprint,
    ledger: createTransactionHistory(database.authority), descriptors: { resolve: f.resolve } });
  const projection = open(main), served = open(lane);
  projection.rebuildFromAuthority();
  served.rebuildFromAuthority();
  const day = searchPartitionDay(new Date(f.run.envelope.enqueuedAt));
  const surfaces = () => { served.ingestAuthority(); return served.buildDashboardDayWire(day).queueSurfaces; };
  const members = () => {
    const row = surfaces().find(surface => surface.runId === f.run.envelope.runId);
    const recordMembers = row?.surfaceKind === "operation" ? row.recordMembers : undefined;
    assert.ok(recordMembers);
    return recordMembers.members;
  };
  return { projection, day, surfaces, members };
}

async function pausedLookupFixture(lookupNames: readonly string[]) {
  const person = { emplId: EXECUTOR_EID, name: "Example, Avery", department: "Housing Dining Hospitality", jobTitle: "Fixture employee",
    employeeStatus: "active" as const, hdh: true, hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
  const sessions = sessionFactoryHarness({ ucpath: () => createDeterministicUcpathPersonOrgDriver({ results: [person],
    selection: { status: "resolved", selected: person, candidateEids: [EXECUTOR_EID] } }), crm: () => healthyCrmDriver() });
  return ocrWorld.fixture({ record: true, release: true, pageCount: lookupNames.length, lookupNames, pauseAtLookup: true, sessions });
}

it("publishes peer OCR lookups without validating the change closure or materializing siblings", async () => {
  const lookupNames = ["Example, Avery", "Example, Robin", "Example, Morgan"];
  const f = await pausedLookupFixture(lookupNames);
  using database = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "queue-fold-observer" }, { clock: f.clock });
  using laneDatabase = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "queue-fold-lane" }, { clock: f.clock });
  const { projection, members } = coldOperatorProjections(f, database, laneDatabase);
  const ocrId = f.run.envelope.runId;
  const poll = (fingerprint: string) => projection.pollBackground(async ({ after }) => ({
    through: after, cursor: after, records: [],
    workers: { fingerprint: FingerprintSchema.parse(fingerprint.repeat(64)), next: null, slotWorkflows: [], batchVersions: [], heldDuoLeases: [] },
  }), f.clock.nowMs(), () => ({ readUnchanged: true, startupUnchanged: fingerprint === "a" }));
  assert.equal(await poll("a"), Infinity);

  assert.deepEqual(members().map(member => member.statusLabel), ["Looking up", "Looking up", "Looking up"]);
  for (const expected of [1, 2]) {
    const lookup = await f.canonical.step(f.run, new AbortController().signal);
    assert.equal(lookup.run.envelope.workflow, "person-lookup");
    assert.equal(lookup.outcome.state, "done");
    const touched = new Set([ocrId, lookup.run.envelope.runId]);
    const decode = vi.spyOn(nativeRunRows, "runRecordFromRow");
    const kinds: string[] = [];
    const stop = projection.onChange(change => kinds.push(change.kind));
    try {
      assert.equal(await closureValidations(() => projection.ingestAuthority()), 0);
      assert.ok(decode.mock.calls.length > 0);
      const siblings = decode.mock.results.flatMap(result =>
        result.type === "return" && !touched.has(result.value.envelope.runId) ? [result.value.envelope.workflow] : []);
      assert.deepEqual(siblings, []);
      assert.ok(kinds.includes("snapshot"));
      assert.equal(projection.health().state, "live");
    } finally { decode.mockRestore(); stop(); }
    assert.equal(await closureValidations(async () => { assert.equal(await poll(expected === 1 ? "b" : "c"), Infinity); }), 0);
    const current = members();
    const settled = current.find(member => member.childRunIds.includes(lookup.run.envelope.runId));
    assert.ok(settled?.statusLabel === "Verified" || settled?.statusLabel === "Needs lookup");
    assert.equal(current.filter(member => member.statusLabel === "Looking up").length, lookupNames.length - expected);
  }
});

it("advances served heartbeat rows by revision without family reads, sibling decodes or closure validation on main", async () => {
  const f = await pausedLookupFixture(["Example, Avery", "Example, Robin"]);
  using database = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "queue-fold-observer" }, { clock: f.clock });
  using laneDatabase = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "queue-fold-lane" }, { clock: f.clock });
  const { projection, surfaces, members } = coldOperatorProjections(f, database, laneDatabase);
  const ocrId = f.run.envelope.runId;
  const lookup = await f.canonical.step(f.run, new AbortController().signal);
  assert.equal(lookup.outcome.state, "done");
  const workerId = lookup.claim.workerId;
  const runtime = f.database.authority.runtimeConfig.get();
  assert.ok(runtime);
  const claimed = f.canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.run.envelope.workflow, workerId,
    runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
      settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  assert.ok("run" in claimed, JSON.stringify(claimed));
  const claimedId = claimed.run.envelope.runId;
  assert.equal(claimed.run.envelope.parent?.runId, ocrId);
  projection.ingestAuthority();
  const published = JSON.stringify(members());

  let claimGeneration = claimed.run.claimGeneration;
  for (const offset of [5_000, 10_000]) {
    const before = surfaces().find(surface => surface.runId === claimedId);
    assert.ok(before);
    const changes: RunQueueProjectionChange[] = [];
    const stop = projection.onChange(change => changes.push(change));
    const decode = vi.spyOn(nativeRunRows, "runRecordFromRow");
    const family = familyReadSpies();
    try {
      const renewed = f.database.authority.runs.renewClaim({ runId: claimedId, claim: { workerId, claimGeneration },
        now: new Date(f.clock.nowMs() + offset).toISOString() });
      assert.ok(renewed.state === "renewed");
      claimGeneration = renewed.run.claimGeneration;
      assert.equal(await closureValidations(() => projection.ingestAuthority()), 0);
      const familyIds = new Set([claimedId, ocrId, f.parentRun.envelope.runId]);
      assert.deepEqual(decode.mock.results.flatMap(result =>
        result.type === "return" && !familyIds.has(result.value.envelope.runId) ? [result.value.envelope.runId] : []), []);
      assert.deepEqual(family.map(spy => spy.mock.calls.length), family.map(() => 0));
      assert.deepEqual(changes.map(change => change.kind), ["patch"]);
      const [change] = changes;
      assert.ok(change?.kind === "patch" && change.patch.operation === "advance-queue-revision");
      assert.deepEqual(change.patch, { operation: "advance-queue-revision", target: { runId: claimedId, rowRevision: renewed.run.version },
        updatedAt: renewed.run.updatedAt });
      const after = surfaces().find(surface => surface.runId === claimedId);
      assert.ok(after?.actions.some(action => action.kind === "command"));
      assert.deepEqual(JSON.parse(JSON.stringify(advanceQueueRevision(before, { rowRevision: renewed.run.version, updatedAt: renewed.run.updatedAt }))),
        JSON.parse(JSON.stringify(after)));
      assert.equal(projection.health().state, "live");
    } finally { decode.mockRestore(); for (const spy of family) spy.mockRestore(); stop(); }
  }
  assert.equal(JSON.stringify(members()), published);
});

it("publishes a peer OCR review edit through the day read", async () => {
  const f = await ocrWorld.fixture({ record: true, release: true });
  using database = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "queue-fold-observer" }, { clock: f.clock });
  using laneDatabase = AuthorityDatabase.open({ path: f.path, busyTimeoutMs: 250, migrationOwner: "queue-fold-lane" }, { clock: f.clock });
  const { projection, surfaces } = coldOperatorProjections(f, database, laneDatabase);
  surfaces();
  assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  const kinds: string[] = [];
  const stop = projection.onChange(change => kinds.push(change.kind));
  try {
    assert.equal(await closureValidations(() => projection.ingestAuthority()), 0);
    assert.deepEqual(kinds, ["snapshot"]);
    assert.equal(projection.health().state, "live");
  } finally { stop(); }
});

it("reads assistant attribution for fold patches without validating command facts", async () => {
  let position = 0;
  const target = runRecordOf({ seed: 2 });
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined,
    changes: after => ({ position, runIds: after === position ? [] : [target.envelope.runId], evidenceRunIds: [] }),
  } });
  try {
    const { authority, projection } = world;
    authority.put(runRecordOf({ seed: 1 }));
    authority.put(target);
    projection.rebuildFromAuthority();
    const startedByAssistant = vi.fn((_runId: string, _read?: "served" | "fold") => false);
    Object.assign(authority, { startedByAssistant });
    authority.put(runRecordOf({ seed: 2, version: 2, displayName: "Renamed run" }));
    position += 1;
    projection.ingestAuthority();
    assert.deepEqual(startedByAssistant.mock.calls, [[target.envelope.runId, "fold"]]);
  } finally { await world.dispose(); }
});

it("settles a background poll after an unrelated heartbeat without listing the live store again", async () => {
  let position = 1;
  let runId = uuidOf(1);
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined,
    changes: after => ({ position, runIds: after === position ? [] : [runId], evidenceRunIds: [] }),
  } });
  try {
    const { authority, projection, runReader, clock, changes } = world;
    Object.assign(authority, { changeKey: () => position });
    const running = { state: "running", workerId: "person-lookup-worker-1", currentNodeId: "lookup", claimedAt: instantOffsetOf(0),
      heartbeatAt: instantOffsetOf(0) };
    authority.put(runRecordOf({ seed: 1 }));
    authority.put(runRecordOf({ seed: 2, claimGeneration: 1, lifecycle: running }));
    for (let seed = 200; seed < 300; seed += 1) authority.put(runRecordOf({ seed }));
    projection.rebuildFromAuthority();
    projection.refreshRun(uuidOf(1));
    projection.refreshRun(uuidOf(2));
    const poll = (fingerprint: string) => projection.pollBackground(async ({ after }) => ({
      through: after, cursor: after, records: [],
      workers: { fingerprint: FingerprintSchema.parse(fingerprint.repeat(64)), next: null, slotWorkflows: [], batchVersions: [], heldDuoLeases: [] },
    }), clock.nowMs(), () => ({ readUnchanged: true, startupUnchanged: position === 1 }));
    await poll("a");

    authority.put(runRecordOf({ seed: 1, version: 2,
      lifecycle: { state: "terminal", outcome: "done", endedAt: instantOffsetOf(0, 1000) } }));
    position += 1;
    changes.length = 0;
    projection.ingestAuthority();
    assert.ok(changes.some(change => change.kind === "snapshot"));

    runId = uuidOf(2);
    authority.put(runRecordOf({ seed: 2, version: 2, claimGeneration: 1, lifecycle: { ...running, heartbeatAt: instantOffsetOf(0, 2000) } }));
    position += 1;
    changes.length = 0;
    projection.ingestAuthority();
    assert.ok(changes.every(change => change.kind !== "snapshot"));

    changes.length = 0;
    const list = vi.spyOn(runReader, "list");
    try {
      assert.equal(await poll("b"), Infinity);
      assert.deepEqual(changes, []);
      assert.equal(list.mock.calls.length, 0);
    } finally { list.mockRestore(); }
  } finally { await world.dispose(); }
});

const FAMILY_PORTS = ["delegationWait", "reviewAvailable", "recordMembers", "queueParents", "startedByAssistant"] as const;

it("publishes repeated non-OCR fan-out commits through the day read without family reads on main", async () => {
  let position = 0;
  let changed = uuidOf(2);
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined,
    changes: after => ({ position, runIds: after === position ? [] : [changed], evidenceRunIds: [] }),
  } });
  try {
    const { authority, projection, runReader } = world;
    authority.put(runRecordOf({ seed: 1, shape: "operation" }));
    for (let seed = 2; seed < 32; seed += 1) authority.put(runRecordOf({ seed, parentSeed: 1, shape: "operation-member" }));
    const ports = Object.fromEntries(FAMILY_PORTS.map(name => [name, vi.fn(() => undefined)]));
    Object.assign(authority, { requiresDaySnapshot: queueDaySnapshotRun, ...ports });
    projection.rebuildFromAuthority();
    const list = vi.spyOn(runReader, "list");
    const read = vi.spyOn(runReader, "read");
    for (const seed of [2, 3, 4]) {
      changed = uuidOf(seed);
      authority.put(runRecordOf({ seed, parentSeed: 1, shape: "operation-member", version: 2, displayName: `Renamed ${String(seed)}` }));
      position += 1;
      list.mockClear();
      read.mockClear();
      const kinds: string[] = [];
      const stop = projection.onChange(change => kinds.push(change.kind));
      try { projection.ingestAuthority(); } finally { stop(); }
      assert.deepEqual(kinds, ["snapshot"]);
      assert.equal(list.mock.calls.length, 0);
      assert.deepEqual(read.mock.calls.map(([id]) => id).sort(), [uuidOf(1), changed].sort());
    }
    assert.deepEqual(FAMILY_PORTS.map(name => ports[name]?.mock.calls.length), FAMILY_PORTS.map(() => 0));
    assert.equal(projection.health().state, "live");
  } finally {
    vi.restoreAllMocks();
    await world.dispose();
  }
});

it("advances cross-day revisions for inline, linked and hidden members without a day read", async () => {
  let position = 0;
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined,
    changes: after => ({ position, runIds: after === position ? [] : [uuidOf(2), uuidOf(3), uuidOf(4)], evidenceRunIds: [] }),
  } });
  try {
    const { authority, projection } = world;
    const running = (elapsedMs: number) => ({ state: "running", workerId: "person-lookup-worker-1", currentNodeId: "lookup",
      claimedAt: instantOffsetOf(1), heartbeatAt: instantOffsetOf(1, elapsedMs) });
    const member = (seed: number, shape: "operation-member" | "single", version: number) => runRecordOf({ seed, parentSeed: 1, shape,
      enqueuedAt: instantOffsetOf(1), claimGeneration: 1, version, lifecycle: running(version * 5_000) });
    authority.put(runRecordOf({ seed: 1, shape: "operation" }));
    const members = (version: number) => [member(2, "operation-member", version), member(3, "single", version), member(4, "single", version)];
    for (const run of members(1)) authority.put(run);
    const queueParents = authority.queueParents;
    Object.assign(authority, { requiresDaySnapshot: queueDaySnapshotRun, queueParents(envelopes: Parameters<typeof queueParents>[0]) {
      const facts = new Map(queueParents(envelopes));
      const hidden = facts.get(uuidOf(4));
      if (hidden != null) facts.set(uuidOf(4), { ...hidden, visibility: "hidden-unless-failed" });
      return facts;
    } });
    projection.rebuildFromAuthority();
    const days = [0, 1].map(offset => searchPartitionDay(new Date(instantOffsetOf(offset))));
    let held = days.map(day => projection.buildDashboardDayWire(day));
    for (const version of [2, 3]) {
      for (const run of members(version)) authority.put(run);
      position += 1;
      const changes: RunQueueProjectionChange[] = [];
      const stop = projection.onChange(change => changes.push(change));
      try { projection.ingestAuthority(); } finally { stop(); }
      assert.deepEqual(changes.map(change => change.kind === "patch" ? change.patch.operation : change.kind),
        ["advance-queue-revision", "advance-queue-revision", "advance-queue-revision"]);
      held = held.map(day => changes.reduce((current, change) => change.kind === "patch" ? applyDashboardDayPatch(current, change.patch) : current, day));
      held.forEach((day, index) => {
        const rebuilt = projection.buildDashboardDayWire(days[index] ?? "");
        assert.deepEqual(JSON.parse(JSON.stringify(day.queueSurfaces)), JSON.parse(JSON.stringify(rebuilt.queueSurfaces)));
      });
    }
    assert.deepEqual(held[0]?.queueSurfaces.map(surface => surface.runId).sort(), [uuidOf(1), uuidOf(2)].sort());
    const inline = held.flatMap(day => day.queueSurfaces.filter(surface => surface.runId === uuidOf(2)));
    assert.equal(inline.length, 2);
    for (const surface of inline) {
      assert.equal(surface.rowRevision, 3);
      assert.deepEqual(surface.actions.flatMap(action => action.kind === "command" ? [action.expectedVersion] : []).filter(version => version !== 3), []);
    }
  } finally { await world.dispose(); }
});
