import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { captureLogs } from "../../../support/helpers/storage/captured-logs.js";
import { openLogDatabases, openTimelineLogReader } from "../../../../src/backend/storage/sqlite/profile-local-databases.js";
import type { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";
import { join } from "node:path";
import assert from "node:assert/strict";
import { afterEach, describe, it, vi } from "vitest";
import type { RunDetailQueryDeps } from "../../../../src/backend/runs/queries/run-detail-types.js";
import { buildRunLogsSection } from "../../../../src/backend/runs/queries/run-logs.js";
import { executeClaimedRun } from "../../../../src/backend/runtime/execution/run-executor.js";
import { createWorkerLogChannel } from "../../../../src/backend/runtime/workers/worker-child-channel.js";
import { createNoteTimelineWriter } from "../../../../src/backend/storage/events/note-timeline-writer.js";
import { recordBrowserAction, withBrowserActionNotes } from "../../../../src/backend/systems/browser-shared/action-notes.js";
import { submitSsoForm } from "../../../../src/backend/systems/browser-shared/ucsd-sso.js";
import { fakeLoginPage } from "../../../support/helpers/browser/fake-login-page.js";
import { WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { ConfigSchema } from "../../../../src/models/config/schema.js";
import { duoCeremonyGatesOver } from "../../../support/helpers/duo-ceremony-fixtures.js";
import { NoteWireSchema } from "../../../../src/models/events/types.js";
import { SearchPersonOrg } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { CONFIG_SNAPSHOT, UUID_5 } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { healthyCrmDriver, healthyUcpathDriver, personLookupQueuedRun, sessionFactoryHarness, type SessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";

const {executorHarness, enqueueAndClaim, SIGNAL, ACTION_BINDING_WORKFLOW_ID, actionBindingCompiled, actionBindingQueuedRun, actionBindingSessions, cleanup } = createRunExecutorTestWorld();

const closers: (() => void)[] = [];
afterEach(async () => { for (const close of closers.splice(0)) close(); await cleanup(); });

/** Notes are log rows: what the store publishes to the log writer, in append order. */
const publishedNotes = (logs: ReturnType<typeof captureLogs>) => logs.timeline().flatMap(({ payload }) =>
  payload.kind === "note" ? [NoteWireSchema.parse(payload.note)] : []);

/** The published rows applied to the log files, with a timeline that reads them as the run-detail lane does. */
function fileLogs(database: AuthorityDatabase, stateRoot: string) {
  const files = openLogDatabases(join(stateRoot, "state.db"), stateRoot);
  const logs = captureLogs(database, mutation => { files.apply([mutation]); });
  const { installationId, profileId } = database.getMeta();
  if (installationId === undefined || profileId === undefined) throw new Error("log-fixture-profile-unbound");
  const reader = openTimelineLogReader(stateRoot, { installationId, profileId }, 1000);
  const timeline = { ...database.authority.timelineEvents, page: reader.page, highWaterMark: reader.highWaterMark,
    withReadSnapshot: reader.withReadSnapshot };
  closers.push(() => { logs.unbind(); reader.close(); files.close(); });
  return { logs, timeline };
}

it("retains the validating transition when the log acknowledgment times out", async () => {
  const harness = await executorHarness();
  const { database, clock } = harness.authority;
  const { run, claim } = enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
  const stop = new AbortController();
  const child = createWorkerLogChannel(error => stop.abort(error));
  const unbind = database.bindLogPublisher(child.publish);
  child.attach(() => {});
  try {
    createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock }).emitNote({
      workflow: run.envelope.workflow,
      address: { runId: run.envelope.runId, attempt: run.envelope.attempt, traceId: run.envelope.traceId, spanPath: run.envelope.traceId },
      level: "step", message: "Waiting for log durability",
    });
    vi.useFakeTimers();
    let lifecycleAtFlush: string | undefined;
    const result = executeClaimedRun({ ...harness.deps, flushDiagnostics() {
      lifecycleAtFlush ??= database.authority.runs.get(run.envelope.runId)?.lifecycle.state;
      return child.flush();
    } }, { run, claim, signal: stop.signal });
    await vi.advanceTimersByTimeAsync(5000);
    assert.deepEqual(await result, { state: "abandoned", runId: run.envelope.runId, reason: "worker-log-flush-deadline" });
    assert.equal(lifecycleAtFlush, "validating");
    assert.deepEqual(database.authority.runCheckpoints.listByItem(run.envelope.workflow, run.envelope.itemId), []);
  } finally {
    vi.useRealTimers();
    unbind();
  }
});

it("writes no timeline rows after an acknowledgement timeout at the task checkpoint", async () => {
  const sessions = actionBindingSessions({ clicks: 2 });
  const harness = await executorHarness({ sessions, descriptor: actionBindingCompiled.descriptor });
  const { database, clock } = harness.authority;
  const claimed = enqueueAndClaim(database, actionBindingQueuedRun(clock.now().toISOString()), clock.now().toISOString(), ACTION_BINDING_WORKFLOW_ID);
  const stop = new AbortController();
  const child = createWorkerLogChannel(error => stop.abort(error));
  const unbind = database.bindLogPublisher(child.publish);
  const reached = Promise.withResolvers<ReturnType<typeof database.authority.timelineEvents.page>>();
  let taskNoteSent = false;
  child.attach(message => {
    if (message.kind === "worker-log-append") {
      if (message.record.payload.kind === "note") taskNoteSent = true;
      if (!taskNoteSent) child.receive({ kind: "worker-log-ack", throughSeq: message.seq, rows: [{ sequence: message.seq, eventId: message.record.eventId, result: "inserted" }] });
    } else if (taskNoteSent) reached.resolve(database.authority.timelineEvents.page({}));
  });
  try {
    vi.useFakeTimers();
    const writer = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
    const executed = executeClaimedRun({ ...harness.deps, flushDiagnostics: child.flush, taskNotes: writer },
      { ...claimed, signal: stop.signal });
    const prior = await reached.promise;
    const { runId, workflow, itemId } = claimed.run.envelope;
    const checkpoints = database.authority.runCheckpoints.listByItem(workflow, itemId);
    assert.equal(checkpoints.length, 1);
    assert.ok(database.authority.runStateFacts.list(runId).some(({ fact }) =>
      fact.kind === "step-finished" && fact.outcome === "done"));
    await vi.advanceTimersByTimeAsync(5000);
    assert.deepEqual(await executed, { state: "abandoned", runId, reason: "worker-log-flush-deadline" });
    assert.ok(stop.signal.aborted);
    assert.deepEqual(database.authority.timelineEvents.page({}), prior);
    assert.deepEqual(database.authority.runCheckpoints.listByItem(workflow, itemId), checkpoints);
  } finally {
    vi.useRealTimers();
    unbind();
  }
});

describe("cold login action note secrecy", () => {
  for (const failed of [false, true]) {
    it(`drops unbound raw credentials when cold login ${failed ? "fails" : "succeeds"}`, async () => {
      const h = await executorHarness();
      const { database, clock } = h.authority;
      const logs = captureLogs(database);
      const { run } = enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
      const writer = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
      const secret = "synthetic-cold-password-proof";
      const operation = withBrowserActionNotes(clock, async () => {
        recordBrowserAction("typed", "ucsd.sso.password", secret);
        if (failed) throw new Error("synthetic downstream login failure");
      }, actions => { for (const action of actions) writer.emitRunAction({ workflow: run.envelope.workflow,
        address: { runId: run.envelope.runId, attempt: run.envelope.attempt, traceId: run.envelope.traceId,
          spanPath: run.envelope.traceId }, action }, run); });
      if (failed) await assert.rejects(operation, /synthetic downstream/u); else await operation;
      const notes = publishedNotes(logs);
      assert.equal(notes.length, 1);
      assert.equal(JSON.stringify(notes).includes(secret), false);
      assert.equal(notes[0].action?.value, undefined);
      assert.equal(notes[0].message, "Typed into ucsd sso password");
    });

    it(`never records SSO credential values when the actual fill ${failed ? "precedes failure" : "succeeds"}`, async () => {
      const h = await executorHarness();
      const { database, clock } = h.authority;
      const logs = captureLogs(database);
      const { run, claim } = enqueueAndClaim(database, personLookupQueuedRun(), clock.now().toISOString());
      const writer = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock });
      const credentials = { userId: "synthetic-cold-username-proof", password: "synthetic-cold-password-proof" };
      const harness = fakeLoginPage({ url: "https://a5.ucsd.edu/idp/profile/SAML2/Redirect/SSO" });
      const envelopeDeadline = clock.monotonicMs() + 60_000;
      const gate = duoCeremonyGatesOver(database, clock, h.scheduler).openGate({
        workerId: WorkerIdSchema.parse(claim.workerId),
        system: "ucpath", envelopeDeadlineMonotonicMs: () => envelopeDeadline,
        cancelCeremony: () => undefined, signal: SIGNAL });
      let capturedBytes = "";
      try {
        const operation = gate.withCeremony(token => withBrowserActionNotes(clock, async () => {
          await submitSsoForm("ucpath", { page: harness.page, config: ConfigSchema.parse(CONFIG_SNAPSHOT.config), credentials,
            instance: "prod", label: "synthetic-cold-login", signal: SIGNAL, duoCeremony: gate,
            assertCurrent: () => undefined, recordEvidence: () => undefined }, token);
          if (failed) throw new Error("synthetic downstream login failure");
        }, actions => {
          capturedBytes = JSON.stringify(actions);
          for (const action of actions) writer.emitRunAction({ workflow: run.envelope.workflow,
            address: { runId: run.envelope.runId, attempt: run.envelope.attempt, traceId: run.envelope.traceId,
              spanPath: run.envelope.traceId }, action }, run);
        }));
        if (failed) await assert.rejects(operation, /synthetic downstream/u); else await operation;
      } finally { gate.dispose(); }
      const notes = publishedNotes(logs);
      assert.equal(notes.length, 3);
      assert.deepEqual(harness.filled(), [`sso-username=${credentials.userId}`, `sso-password=${credentials.password}`]);
      assert.deepEqual(harness.actions(), ["click:sso-submit"]);
      for (const value of Object.values(credentials)) {
        assert.equal(capturedBytes.includes(value), false);
        assert.equal(JSON.stringify(notes).includes(value), false);
      }
    });
  }
});

function actionBindingRetrySessions(): SessionFactoryHarness {
  return sessionFactoryHarness({
    ucpath: (openIndex) => {
      const driver = healthyUcpathDriver();
      return Object.freeze({
        ...driver,
        async searchPersonOrg(...args: Parameters<typeof driver.searchPersonOrg>) {
          const [input] = args;
          if (input.kind !== "by-eid") throw new Error("action binding retry fixture requires an EID search");
          recordBrowserAction("typed", "ucpath.person-org.eid-input", input.emplId);
          recordBrowserAction("clicked", "ucpath.person-org.search-button");
          if (openIndex === 1) {
            throw new TaskError(SearchPersonOrg.id, "PERSON_LOOKUP_UCPATH_SEARCH_FAILED", "synthetic retry", { transient: true });
          }
          return await driver.searchPersonOrg(...args);
        },
      });
    },
    crm: () => healthyCrmDriver(),
  });
}

describe("driver gesture notes", () => {
  it("appends completed driver gestures in order and drops protected input before native durability", async () => {
    const sessions = actionBindingSessions({ clicks: 2 });
    const harness = await executorHarness({ sessions, descriptor: actionBindingCompiled.descriptor });
    const { database, clock, stateRoot } = harness.authority;
    const files = fileLogs(database, stateRoot);
    const writer = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
    const claimed = enqueueAndClaim(
      database,
      actionBindingQueuedRun(clock.now().toISOString()),
      clock.now().toISOString(),
      ACTION_BINDING_WORKFLOW_ID,
    );

    const outcome = await executeClaimedRun({ ...harness.deps, taskNotes: writer }, { ...claimed, signal: SIGNAL });
    assert.deepEqual(outcome, { state: "done", runId: UUID_5 });

    const noteLines = publishedNotes(files.logs);
    const notes = noteLines.map((note) => NoteWireSchema.parse(note));
    const actions = notes.filter((note) => note.action !== undefined);
    assert.deepEqual(noteLines.map((note) => note.message), ["Typed into ucpath person org eid input", "Clicked ucpath person org search button", "Clicked ucpath person org search button"]);
    assert.equal(actions.length, 3);
    assert.equal(actions[0]?.action?.value, undefined, "protected raw browser value is removed before persistence");
    assert.equal(noteLines.some((note) => JSON.stringify(note).includes("10873698")), false);

    const terminal = database.authority.runs.get(UUID_5);
    assert.ok(terminal);
    const page = buildRunLogsSection({
      timeline: files.timeline,
      stateRoot,
      projection: { runLogSnapshot: () => ({ entries: [] }) },
      descriptors: { resolve: () => actionBindingCompiled.descriptor },
    } as unknown as RunDetailQueryDeps, UUID_5, undefined, terminal);
    if (page.section !== "logs") throw new Error("expected action log page");
    assert.deepEqual(page.payload.rows?.map((row) => row.sequence), [0, 1, 2]);
    assert.deepEqual(page.payload.notes?.map((note) => note.message), [
      "Fill: Person Org EID input",
      "Click: Person Org Search button",
      "Click: Person Org Search button",
    ]);
    assert.equal(new Set(page.payload.rows?.map(row => row.native?.eventId)).size, 3);
    assert.equal(new Set(page.payload.notes.map(note => note.noteId)).size, 3);
  });

  it("keeps retry attempts distinct while retaining completed-gesture append order", async () => {
    const harness = await executorHarness({
      sessions: actionBindingRetrySessions(),
      descriptor: actionBindingCompiled.descriptor,
      autoFireAtOrBelowMs: 2_500,
    });
    const { database, clock } = harness.authority;
    const logs = captureLogs(database);
    const writer = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
    const claimed = enqueueAndClaim(
      database,
      actionBindingQueuedRun(clock.now().toISOString()),
      clock.now().toISOString(),
      ACTION_BINDING_WORKFLOW_ID,
    );

    const outcome = await executeClaimedRun({ ...harness.deps, taskNotes: writer }, { ...claimed, signal: SIGNAL });
    assert.deepEqual(outcome, { state: "done", runId: UUID_5 });
    const lines = publishedNotes(logs);
    const actions = lines.map((note) => NoteWireSchema.parse(note)).filter((note) => note.action !== undefined);
    assert.equal(lines.length, 4);
    assert.deepEqual(actions.map((note) => note.message), [
      "Typed into ucpath person org eid input", "Clicked ucpath person org search button",
      "Typed into ucpath person org eid input", "Clicked ucpath person org search button",
    ]);
  });



  it("writes no gesture note when a task fails before a completed driver gesture", async () => {
    const harness = await executorHarness({
      sessions: actionBindingSessions({ failBeforeGesture: true }),
      descriptor: actionBindingCompiled.descriptor,
    });
    const { database, clock } = harness.authority;
    const logs = captureLogs(database);
    const writer = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
    const claimed = enqueueAndClaim(
      database,
      actionBindingQueuedRun(clock.now().toISOString()),
      clock.now().toISOString(),
      ACTION_BINDING_WORKFLOW_ID,
    );

    const outcome = await executeClaimedRun({ ...harness.deps, taskNotes: writer }, { ...claimed, signal: SIGNAL });
    assert.equal(outcome.state, "failed");
    assert.deepEqual(publishedNotes(logs), []);
  });
});
