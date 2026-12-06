import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, it, vi } from "vitest";
import { createOperatorProjection } from "../../../../src/backend/app/composition/dashboard/queue.js";
import * as nativeRunRows from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { FingerprintSchema } from "../../../../src/rules/identity/ids.js";
import { instantOffsetOf, makeWorld, runRecordOf, uuidOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { EXECUTOR_EID, healthyCrmDriver, sessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";
import type { RunRecord } from "../../../../src/models/run/record.js";

const ocrWorld = createOcrReviewWorld();
afterEach(ocrWorld.cleanup);

async function authorityFoldWorld() {
  let position = 0;
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined, changes: () => ({ position, runIds: [] }),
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

it("folds lookup changes in a 122-run batch without rebuilding siblings or unrelated runs", async () => {
  const target = runRecordOf({ seed: 63, parentSeed: 1 });
  let position = 0;
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined,
    changes: after => ({ position, runIds: after === position ? [] : [target.envelope.runId] }),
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
    // The production parent port reads every sibling row of each parent it is asked about.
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

    // The first fold authenticates the batch family once; later folds reuse those parent facts.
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

it("publishes a native OCR lookup and its record members without materializing sibling runs in the fold", async () => {
  const person = { emplId: EXECUTOR_EID, name: "Example, Avery", department: "Housing Dining Hospitality", jobTitle: "Fixture employee",
    employeeStatus: "active" as const, hdh: true, hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "" };
  const sessions = sessionFactoryHarness({ ucpath: () => createDeterministicUcpathPersonOrgDriver({ results: [person],
    selection: { status: "resolved", selected: person, candidateEids: [EXECUTOR_EID] } }), crm: () => healthyCrmDriver() });
  const lookupNames = ["Example, Avery", "Example, Robin", "Example, Morgan"];
  const f = await ocrWorld.fixture({ record: true, release: true, pageCount: lookupNames.length, lookupNames, pauseAtLookup: true, sessions });
  const track = vi.spyOn(f.database, "trackAuthorityTables");
  const projection = createOperatorProjection({ database: f.database, reader: f.canonical.lifecycle,
    stateRoot: f.admission.stateRoot, clock: f.clock, appVersion: "0.1.0", descriptorSetHash: f.run.envelope.contractFingerprint,
    ledger: createTransactionHistory(f.database.authority), descriptors: { resolve: f.resolve } });
  // Every OCR-family fold reads the evidence revision; validated mode would re-validate the change closure each time.
  assert.equal(track.mock.calls.find(([tables]) => tables.includes("run_state_facts"))?.[1], "poll-hint");
  track.mockRestore();
  const ocrId = f.run.envelope.runId;
  const day = searchPartitionDay(new Date(f.run.envelope.enqueuedAt));
  const members = () => {
    const row = projection.buildDashboardDayWire(day).queueSurfaces.find(surface => surface.runId === ocrId);
    const recordMembers = row?.surfaceKind === "operation" ? row.recordMembers : undefined;
    assert.ok(recordMembers);
    return recordMembers.members;
  };
  projection.rebuildFromAuthority();

  assert.deepEqual(members().map(member => member.statusLabel), ["Looking up", "Looking up", "Looking up"]);
  let workerId = "";
  for (const expected of [1, 2]) {
    const lookup = await f.canonical.step(f.run, new AbortController().signal);
    workerId = lookup.claim.workerId;
    assert.equal(lookup.run.envelope.workflow, "person-lookup");
    assert.equal(lookup.outcome.state, "done");
    const touched = new Set([ocrId, lookup.run.envelope.runId]);
    const decode = vi.spyOn(nativeRunRows, "runRecordFromRow");
    const kinds: string[] = [];
    const stop = projection.onChange(change => kinds.push(change.kind));
    try {
      projection.ingestAuthority();
      assert.ok(decode.mock.calls.length > 0);
      const siblings = decode.mock.results.flatMap(result =>
        result.type === "return" && !touched.has(result.value.envelope.runId) ? [result.value.envelope.workflow] : []);
      assert.deepEqual(siblings, []);
      assert.ok(kinds.includes("snapshot"));
      assert.equal(projection.health().state, "live");
    } finally { decode.mockRestore(); stop(); }
    const current = members();
    const settled = current.find(member => member.childRunIds.includes(lookup.run.envelope.runId));
    assert.ok(settled?.statusLabel === "Verified" || settled?.statusLabel === "Needs lookup");
    assert.equal(current.filter(member => member.statusLabel === "Looking up").length, lookupNames.length - expected);
  }

  // A claimed lookup's heartbeat rewrites its run row and moves nothing the day serves.
  const runtime = f.database.authority.runtimeConfig.get();
  assert.ok(runtime);
  const claimed = f.canonical.lifecycle.claimNext({ commandId: randomUUID(), workflow: f.run.envelope.workflow, workerId,
    runtimeConfig: { generation: runtime.generation, settingsRevision: runtime.settingsRevision,
      settingsFingerprint: runtime.settingsFingerprint, configFingerprint: runtime.configFingerprint } });
  assert.ok("run" in claimed, JSON.stringify(claimed));
  assert.equal(claimed.run.envelope.parent?.runId, ocrId);
  projection.ingestAuthority();
  const published = JSON.stringify(members());
  const kinds: string[] = [];
  const stop = projection.onChange(change => kinds.push(change.kind));
  try {
    assert.equal(f.database.authority.runs.renewClaim({ runId: claimed.run.envelope.runId,
      claim: { workerId, claimGeneration: claimed.run.claimGeneration }, now: new Date(f.clock.nowMs() + 5_000).toISOString() }).state, "renewed");
    projection.ingestAuthority();
    assert.deepEqual(kinds, []);
    assert.equal(projection.health().state, "live");
  } finally { stop(); }
  assert.equal(JSON.stringify(members()), published);
});

it("settles a background poll after an unrelated heartbeat without listing the live store again", async () => {
  let position = 1;
  let runId = uuidOf(1);
  const world = await makeWorld({ runStateFacts: {
    list: () => [], lastClaim: () => undefined,
    changes: after => ({ position, runIds: after === position ? [] : [runId] }),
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
