import { ocrModule, ocrPageModule } from "../../../support/helpers/registered-workflows.js";
import { createProfileFixtureSet } from "../../../support/helpers/admission-fixture.js";
import { createRunDetailTestWorld } from "../../../support/helpers/backend/run-detail-world.js";
import assert from "node:assert/strict";
import { afterAll, afterEach, describe, it } from "vitest";
import { createOperatorRunDetail, runDetailLane } from "../../../../src/backend/app/composition/dashboard/run-detail.js";
import { createComposedDashboardReadHost } from "../../../../src/backend/app/composition/dashboard/runtime-resources.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { bindRunDetailReadLane } from "../../../../src/backend/runs/queries/run-detail/read-lane.js";
import { readRunDetail, readRunPanel, readRunSection, type RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { VerifiedArtifactSourceMissingError } from "../../../../src/backend/storage/artifacts/server-verified-artifact-reader.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import { RunPanelSchema } from "../../../../src/models/dashboard/subscription.js";
import { DiagnosticBundleSchema } from "../../../../src/models/trust/diagnostic.js";
import { deriveDiagnosticContentDigest } from "../../../../src/models/trust/diagnostic-capture.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { HASH_B } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { queuedEventOf, uuidOf, type DashboardWorld } from "../../../support/helpers/backend/dashboard-harness.js";
import { makeLogFoldedWorld } from "../../../support/helpers/backend/log-folded-world.js";
import { trustWorld } from "../../../support/helpers/backend/trust-authority-fixture.js";

const profileFixtures = createProfileFixtureSet();
afterAll(() => profileFixtures.close());

const { world, cleanup } = createRunDetailTestWorld(profileFixtures.create);

afterEach(cleanup);

function depsOf(current: DashboardWorld): RunDetailQueryDeps {
  return {
    runReader: current.runReader, timeline: current.timeline,
    stateRoot: current.stateRoot,
    projection: current.projection,
    authority: current.authority,
    descriptors: { resolve: () => undefined },
  };
}

it.each([false, true])("keeps stored names out of unavailable OCR detail titles, hosted %s", async hosted => {
  const current = await world();
  const { database, stateRoot, projection, runReader } = current;
  const descriptor = hosted ? ocrPageModule.descriptor : ocrModule.descriptor;
  if (hosted) queuedEventOf(current, { seed: 2, workflow: ocrModule.descriptor.id, descriptor: ocrModule.descriptor });
  queuedEventOf(current, { seed: 1, workflow: descriptor.id, descriptor, displayName: "Private.pdf", runNumber: 7,
    ...(hosted ? { parentSeed: 2 } : {}) });
  projection.ingestFromTimeline();
  const deps = createOperatorRunDetail({ database, stateRoot, projection, runReader,
    canonical: { database, reader: runReader, descriptors: { resolve: () => undefined } } });
  const { header } = await readRunDetail(deps, uuidOf(1));
  assert.equal(header.workflowUnavailable, true);
  assert.equal(header.title, "Run 7");
});

async function capturePanelFixture() {
  const current = await world();
  queuedEventOf(current, { seed: 1 });
  const run = current.authority.getRun(uuidOf(1));
  assert.ok(run);
  const { runId } = run.envelope;
  const at = current.clock.now().toISOString();
  const content = {
    runId, origin: { kind: "operator-request", requestedBy: LOCAL_OPERATOR_ACTOR_ID },
    configFingerprint: run.envelope.configFingerprint, descriptorFingerprint: run.envelope.contractFingerprint,
    redaction: { fields: [], warnings: [] },
    attachments: [{ kind: "screenshot", artifactId: uuidOf(3), mediaType: "image/png", byteLength: 1,
      digest: HASH_B, width: 1, height: 1, sensitivity: "restricted" }],
  };
  const bundle = DiagnosticBundleSchema.parse({ ...content, bundleId: uuidOf(4), createdAt: at,
    contentDigest: deriveDiagnosticContentDigest({ ...content, capturedAt: at }),
    retention: { kind: "ordinary", purgeAfter: at } });
  const indexesReadWithProof: boolean[] = [];
  const exactReadsWithProof: { method: "bundle" | "attachments"; underProof: boolean }[] = [];
  let underProof = false;
  const captures: NonNullable<RunDetailQueryDeps["captures"]> = {
    async withReadProof(read) {
      await Promise.resolve();
      underProof = true;
      try { return read(); } finally { underProof = false; }
    },
    authority: {
      listByRun: () => { indexesReadWithProof.push(underProof); return [bundle]; },
      get: () => { exactReadsWithProof.push({ method: "bundle", underProof }); return bundle; },
      listAttachments: () => {
        exactReadsWithProof.push({ method: "attachments", underProof });
        return bundle.attachments.map(attachment => ({ bundleId: bundle.bundleId, attachment, createdAt: bundle.createdAt }));
      },
    },
    artifactReader: {
      verify: async () => {},
      prepare: async () => assert.fail("panel read cannot prepare an artifact download"),
    },
  };
  return { current, runId, bundle, captures, indexesReadWithProof, exactReadsWithProof };
}

describe("Run Detail capture admission", () => {
  it("admits indexed captures under read proof and verifies their bytes before publishing the panel", async () => {
    const { current, runId, bundle, captures, indexesReadWithProof, exactReadsWithProof } = await capturePanelFixture();
    const started = Promise.withResolvers<void>();
    const verified = Promise.withResolvers<void>();
    const signal = new AbortController().signal;
    const deps: RunDetailQueryDeps = { ...depsOf(current), captures: { ...captures, artifactReader: {
      ...captures.artifactReader,
      verify: async (artifact, verifyingSignal) => {
        started.resolve();
        assert.deepEqual(artifact, { id: bundle.attachments[0]?.artifactId, sha256: HASH_B, bytes: 1, mediaType: "image/png" });
        assert.equal(verifyingSignal, signal);
        await verified.promise;
      },
    } } };
    const pending = readRunPanel(deps, runId, signal);
    try {
      await Promise.race([started.promise, pending]);
      assert.deepEqual(indexesReadWithProof, [true]);
      assert.deepEqual(exactReadsWithProof, [
        { method: "bundle", underProof: true },
        { method: "attachments", underProof: true },
      ]);
    } finally {
      verified.resolve();
      await pending;
    }
    const panel = await pending;
    assert.deepEqual(panel.detail.captures, { state: "available", artifactCount: 1 });
    assert.ok(panel.sections.some(section => section.section === "captures"));
    assert.deepEqual(indexesReadWithProof, [true, true]);
    assert.ok(exactReadsWithProof.length > 2);
    assert.ok(exactReadsWithProof.every(read => read.underProof));
  });

  it.each([
    ["exact manifest changes", "DIAGNOSTIC_BUNDLE_CORRUPT"],
    ["bytes are missing", "DIAGNOSTIC_BUNDLE_BYTES_MISSING"],
  ])("preserves the capture refusal when %s", async (failure, code) => {
    const { current, runId, bundle, captures } = await capturePanelFixture();
    let checkedBytes = false;
    const deps = { ...depsOf(current), captures: { ...captures,
      authority: { ...captures.authority,
        get: () => checkedBytes && failure === "exact manifest changes"
          ? { ...bundle, retention: { kind: "pinned" as const, reason: "write-recovery" as const } } : bundle },
      artifactReader: { ...captures.artifactReader, verify: async () => {
        checkedBytes = true;
        if (failure === "bytes are missing") throw new VerifiedArtifactSourceMissingError();
      } },
    } };
    const panel = await readRunPanel(deps, runId, new AbortController().signal);
    assert.equal(panel.detail.captures?.state, "error");
    assert.equal(panel.detail.captures.code, code);
    assert.equal(panel.sections.some(section => section.section === "captures"), false);
  });

  it("refuses a run removed while capture bytes are being verified", async () => {
    const { current, runId, captures } = await capturePanelFixture();
    let currentRun = true;
    const deps: RunDetailQueryDeps = { ...depsOf(current), runReader: { ...current.runReader,
      read: id => currentRun ? current.runReader.read(id) : { state: "absent", runId },
    }, captures: { ...captures, artifactReader: { ...captures.artifactReader, verify: async () => { currentRun = false; } } } };
    await assert.rejects(readRunPanel(deps, runId, new AbortController().signal), /absent from canonical authority/u);
  });

  it("stops before the capture index or bytes when admission is cancelled", async () => {
    const { current, runId, captures, indexesReadWithProof } = await capturePanelFixture();
    const controller = new AbortController();
    const reason = new Error("capture read cancelled during admission");
    const deps: RunDetailQueryDeps = { ...depsOf(current), captures: { ...captures,
      async withReadProof(read) {
        await Promise.resolve();
        controller.abort(reason);
        return read();
      },
      artifactReader: { ...captures.artifactReader, verify: async () => assert.fail("cancelled capture opened bytes") },
    } };
    await assert.rejects(readRunPanel(deps, runId, controller.signal), error => error === reason);
    assert.deepEqual(indexesReadWithProof, []);
  });
});

describe("the run panel read", () => {
  it("is the detail, every log page joined into one, and the routes' own values", async () => {
    const current = await makeLogFoldedWorld({ profileFixture: profileFixtures.create });
    try {
      queuedEventOf(current, { seed: 1 });
      const notes = createNoteTimelineWriter({ repository: current.timeline, clock: current.clock, pid: 4242 });
      for (let index = 0; index < 201; index += 1) {
        notes.emitNote({
          workflow: "person-lookup",
          address: { runId: uuidOf(1), attempt: 1, traceId: "pl-100001-0001", spanPath: "pl-100001-0001" },
          level: "step",
          message: `note ${String(index)}`,
        });
      }
      current.projection.ingestFromTimeline();
      const deps = depsOf(current);

      const panel = RunPanelSchema.parse(await readRunPanel(deps, uuidOf(1), new AbortController().signal));
      if (panel.state !== "available") assert.fail("expected an available panel");
      assert.deepEqual(panel.detail, await readRunDetail(deps, uuidOf(1)));
      assert.deepEqual(panel.logs.nextCursor, { state: "absent", reason: "end-of-page" });
      assert.equal(panel.logs.rows?.length, 201);

      const first = await readRunSection(deps, uuidOf(1), "logs");
      if (first.section !== "logs" || first.payload.nextCursor.state !== "present") assert.fail("expected a paged log");
      const second = await readRunSection(deps, uuidOf(1), "logs", { cursorInput: first.payload.nextCursor.value });
      if (second.section !== "logs") assert.fail("expected the second log page");
      assert.deepEqual(panel.logs.rows, [...first.payload.rows ?? [], ...second.payload.rows ?? []], "the same rows the pages serve, in order");
      assert.deepEqual(panel.logs.rows.flatMap(row => row.kind === "note" ? [row.note] : []), [...first.payload.notes, ...second.payload.notes]);
      assert.deepEqual(panel.sections, [], "a queued run offers none of the panel's sections");
    } finally { await current.dispose(); }
  });

  it("drops a pruned observation from a warm Logs panel when another run advances the timeline", async () => {
    const fixture = await trustWorld();
    const { database, profile, world: { clock } } = fixture;
    const repository = database.authority.timelineEvents;
    const captured = captureLogs(database);
    try {
      const original = fixture.create(830);
      const { workflow, runId, traceId, attempt } = original.envelope;
      const observationId = uuidOf(833);
      const emitter = createTimelineEmitter({ repository, clock, uuid: () => observationId });
      emitter.emit(runQueuedSpanEvent({ run: original, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Original run" }));
      const at = clock.now().toISOString();
      emitter.emit({ t: "data.observed", ts: at, observedAt: at, workflow, runId, traceId, attempt,
        spanPath: `${traceId}/searching#1`, nodeId: "searching", taskId: "ucpath/search-person-org",
        points: [{ direction: "read", field: "results", values: [{ key: "results", state: "allowed",
          classification: "safe-diagnostic", transform: "allow", value: [{ name: "Pruned fixture name" }] }] }] });
      fixture.cancel(original, 831);
      const logs = openLogDatabases(profile.path, profile.stateRoot);
      const timeline = openTimelineLogReader(profile.stateRoot, profile.admission.profileBinding, 500);
      const observed = () => timeline.page({ after: 0, limit: 100, runId, spanTypes: ["data.observed"] });
      try {
        logs.apply(captured.mutations.splice(0));
        const lane = createComposedDashboardReadHost({ admission: profile.admission, database, clock, start: "parallel", lanes: ["navigation", "model"] });
        try {
          await lane.ready;
          const deps = { ...fixture.deps, operatorName: () => "Fixture operator" };
          bindRunDetailReadLane(deps, lane, runDetailLane);
          const signal = new AbortController().signal;
          const before = await readRunPanel(deps, runId, signal);
          assert.ok(lane.model?.body(`run-panel:${runId}`));
          assert.ok(before.logs.rows?.some(row => row.kind === "observed"));
          assert.equal(before.logsPosition, timeline.highWaterMark());
          assert.equal(observed().length, 1);

          repository.pruneLogs({ timelineBefore: "2026-08-05" });
          logs.apply(captured.mutations.splice(0));
          assert.deepEqual(observed(), []);
          clock.advanceWall(2 * 24 * 60 * 60 * 1000);
          const peer = fixture.create(832);
          emitter.emit(runQueuedSpanEvent({ run: peer, actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Peer run" }));
          logs.apply(captured.mutations.splice(0));

          const after = await readRunPanel(deps, runId, signal);
          assert.equal(after.logsPosition, timeline.highWaterMark());
          assert.notEqual(after.logsPosition, before.logsPosition);
          assert.deepEqual(after.logs.rows?.filter(row => row.kind === "observed"), []);
        } finally { await lane.close(); }
      } finally { timeline.close(); logs.close(); }
    } finally { await fixture.dispose(); }
  });

  it("refuses as the detail route would for a run authority does not hold", async () => {
    const current = await world();
    await assert.rejects(readRunPanel(depsOf(current), uuidOf(2), new AbortController().signal), /absent from canonical authority/u);
  });

  it("stops at an aborted signal", async () => {
    const current = await world();
    queuedEventOf(current, { seed: 1 });
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(readRunPanel(depsOf(current), uuidOf(1), controller.signal), { name: "AbortError" });
  });
});
