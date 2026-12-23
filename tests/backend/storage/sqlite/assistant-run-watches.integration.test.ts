import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { it } from "vitest";
import { createAssistantRunWatcher } from "../../../../src/backend/assistant/run-watcher.js";
import { profileBrowserClosure } from "../../../../src/backend/runtime/browser/profile-browser-closure.js";
import { createCredentialStore } from "../../../../src/backend/storage/configuration/credential-store.js";
import { upgradeProfileAtStartup } from "../../../../src/backend/storage/maintenance/upgrade.js";
import { readMetaRow } from "../../../../src/backend/storage/sqlite/authority-connection.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { updateRunRecord } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { createRunSearchIndex } from "../../../../src/backend/storage/sqlite/run-search-index.js";
import { predecessorRunSearchSources } from "../../../../src/backend/storage/sqlite/authority-inspection.js";
import { CURRENT_AUTHORITY_SCHEMA_VERSION } from "../../../../src/models/config/authority-schema-versions.js";
import { aggregateAssistantUsage } from "../../../../src/models/dashboard/assistant-usage.js";
import { RunRecordSchema, runClaim } from "../../../../src/models/run/record.js";
import { StartCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { deriveTraceId } from "../../../../src/rules/identity/identifiers.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { CONFIG_SNAPSHOT } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { restoreSchema52RunWatches } from "../../../support/fixtures/storage/historical-recent-schema.js";
import { prepareUnenrolledPredecessor, boundProfileCredentials, createBoundProfileFixture } from "../../../support/helpers/admission-fixture.js";
import { runRecordOf } from "../../../support/helpers/backend/dashboard-harness.js";
import { createRunRecordServiceTestWorld } from "../../../support/helpers/backend/run-record-service-world.js";

it("delivers one seeded park from schema 52 after the run resumes and the profile restarts", async () => {
  const profile = await createBoundProfileFixture();
  const profileId = profile.admission.profileBinding.profileId;
  const clock = manualClock(new Date("2026-11-28T18:00:00.000Z"));
  const now = () => clock.now().toISOString(), enqueuedAt = now();
  const options = { path: profile.path, busyTimeoutMs: 250, migrationOwner: "assistant-run-watch-upgrade-fixture" };
  const open = (admission: typeof profile.admission) => AuthorityDatabase.open(admission, options, { clock, credentials: createCredentialStore({ admission, stateRoot: profile.stateRoot }) });
  const run = runRecordOf({ seed: 1, workflow: "person-lookup", runNumber: 1, enqueuedAt });
  const runId = run.envelope.runId, conversationId = randomUUID(), actionId = randomUUID(), commandId = randomUUID();
  try {
    const database = open(profile.admission);
    try {
      database.bindAssistantEpoch(() => 1);
      const { assistantHistory: history, assistantProposals: { sessions }, commands, commandAudits, runs, runtimeConfig } = database.authority;
      runtimeConfig.initialize(CONFIG_SNAPSHOT);
      assert.equal(runs.enqueue(run).state, "inserted");
      assert.equal(history.apply({ operation: "create", conversationId, title: "Run watch" }, enqueuedAt).state, "saved");
      const turn = history.accept({ conversationId, messageId: randomUUID(), expectedRevision: 1, text: "Look up this person", modelText: "Look up this person",
        subjectRef: null, attachments: [], proposalAnswer: null, now: enqueuedAt });
      assert.equal(turn.state, "accepted");
      const fingerprint = run.envelope.contractFingerprint;
      const command = StartCommandRequestSchema.parse({ commandId, requestedAt: enqueuedAt, requestedBy: "local-operator", source: "assistant", family: "start", type: "start-run",
        target: { workflowId: run.envelope.workflow, startPlanId: randomUUID(), expectedVersion: 1 },
        payload: { descriptorFingerprint: fingerprint, configFingerprint: fingerprint, ingressSchemaHash: fingerprint,
          canonicalInputSchemaHash: fingerprint, inputFingerprint: fingerprint } });
      assert.equal(sessions.claim({ actionId, approvalMode: "full-access", dryRun: run.envelope.dryRun, contractFingerprint: fingerprint,
        requestDigest: fingerprint, claimedAt: enqueuedAt, acceptedTurn: turn.acceptedTurn, command }), true);
      const target = { family: "run", runId } as const;
      commands.insert(command);
      commandAudits.insert({ auditId: randomUUID(), request: command, result: { state: "applied", commandId, affectedTargets: [target] },
        completedAt: enqueuedAt, versionChanges: [{ target, before: 0, after: run.version }], affectedDependencyIds: [] });
      sessions.settle(actionId, { state: "started", runIds: [runId] });
      assert.ok(history.settle(turn, { delivery: "answered", usage: aggregateAssistantUsage([]) }, enqueuedAt));
    } finally { database.close(); }
    prepareUnenrolledPredecessor(profile.machine, profileId);
    profile.admission.release();

    clock.advanceWall(1000);
    const parkedAt = now(), parked = RunRecordSchema.parse({ ...run, version: run.version + 1, claimGeneration: 1, updatedAt: parkedAt,
      lifecycle: { state: "parked-gate", gateId: "approval", resumeAt: "crm-dates", parkedAt } });
    {
      using raw = new DatabaseSync(profile.path);
      restoreSchema52RunWatches(raw);
      assert.equal(updateRunRecord(raw, parked), 1);
      const search = createRunSearchIndex(raw, predecessorRunSearchSources(raw, 52));
      search.installTracking();
      assert.equal(search.rebuild({ restart: true, limit: 10 }, readMetaRow(raw).authority_generation, parkedAt).state, "published");
    }
    clock.advanceWall(1000);
    assert.deepEqual(await upgradeProfileAtStartup(profileBrowserClosure, profile.machine, profileId, { hostFacts: { primaryDisplay: null }, clock }),
      { state: "upgraded", fromSchemaVersion: 52, toSchemaVersion: CURRENT_AUTHORITY_SCHEMA_VERSION, credentials: "unchanged" });

    const admission = profile.machine.profiles.admitProfile(profileId);
    try {
      const watcher = (database: AuthorityDatabase) => createAssistantRunWatcher({ store: database.authority.assistantRunWatches, clock,
        assertCurrent() {}, atomic: work => database.withAuthorityTransaction(work), run: id => database.authority.runs.get(id),
        batch: () => [], label: () => "Person Lookup", append: (event, part, at) => database.authority.assistantHistory.appendRunWatch(event, part, at) });
      const upgraded = open(admission);
      let eventId: string;
      try {
        const watched = watcher(upgraded);
        assert.deepEqual(watched.view(), { events: [], needsYou: 1 });
        assert.deepEqual(upgraded.authority.assistantRunWatches.runStates(now()), [{ conversationId, runId, state: "parked-gate", watching: 1 }]);
        assert.equal(upgraded.authority.runs.transition({ runId, expectedVersion: parked.version, now: now(), lifecycle: { state: "queued" } }).state, "applied");
        assert.deepEqual(upgraded.authority.assistantRunWatches.runStates(now()), [{ conversationId, runId, state: "queued", watching: 1 }]);
        const pending = upgraded.authority.assistantRunWatches.pending(now());
        assert.deepEqual(pending.map(event => [event.runId, event.conversationId, event.state, event.at, event.version]),
          [[runId, conversationId, "needs-you", parkedAt, parked.version]]);
        assert.ok(pending[0]);
        eventId = pending[0].id;
        watched.reconcile();
      } finally { upgraded.close(); }

      const restarted = open(admission);
      try {
        const watched = watcher(restarted);
        watched.reconcile();
        assert.deepEqual(restarted.authority.assistantRunWatches.pending(now()), []);
        assert.deepEqual(watched.view().events.map(event => [event.id, event.title]), [[eventId, "Person Lookup #1 needs you"]]);
        const messages = restarted.authority.assistantHistory.conversation(conversationId, now())?.messages;
        assert.deepEqual(messages?.filter(row => row.payload.recording.kind === "run-watch").map(row => row.id), [eventId]);
      } finally { restarted.close(); }
    } finally { admission.release(); }
  } finally { await profile.close(); }
});

it("recovers an undelivered watch after close and commits one chat line and marker together", async () => {
  const profile = await createBoundProfileFixture();
  const clock = manualClock(new Date("2026-11-28T18:00:00.000Z")), at = clock.now().toISOString();
  const conversationId = randomUUID(), messageId = randomUUID(), runId = randomUUID();
  const open = () => AuthorityDatabase.open(profile.admission, { path: profile.path, busyTimeoutMs: 250, migrationOwner: "assistant-run-watch-fixture" },
    { clock, credentials: boundProfileCredentials(profile.admission) });
  const watcher = (database: AuthorityDatabase, failDelivery = false) => createAssistantRunWatcher({
    store: { ...database.authority.assistantRunWatches, delivered(event) {
      if (failDelivery) throw new Error("synthetic watch commit fault");
      database.authority.assistantRunWatches.delivered(event);
    } }, clock, assertCurrent() {}, atomic: work => database.withAuthorityTransaction(work),
    run: () => undefined, batch: () => [], label: () => "Person Lookup",
    append: (observed, part, now) => database.authority.assistantHistory.appendRunWatch(observed, part, now),
  });
  let eventId: string;
  try {
    const database = open();
    try {
      database.bindAssistantEpoch(() => 1);
      const { assistantHistory: history, assistantRunWatches: watches } = database.authority;
      assert.equal(history.apply({ operation: "create", conversationId, title: "Run watch" }, at).state, "saved");
      assert.equal(history.accept({ conversationId, messageId, expectedRevision: 1, text: "Explain", modelText: "Explain",
        subjectRef: null, attachments: [], proposalAnswer: null, now: at }).state, "accepted");
      const watch = { conversationId, scope: { kind: "run" as const, id: runId }, at, action: "add" as const,
        members: [{ runId, version: 1, park: { at, enqueuedAt: at, workflow: "person-lookup", runNumber: null, outcome: "parked" as const } }] };
      watches.change(watch);
      watches.change(watch);
      const pending = watches.pending(at);
      assert.equal(pending.length, 1);
      assert.ok(pending[0]);
      eventId = pending[0].id;
      watcher(database).reconcile();
      assert.deepEqual(watches.pending(at).map(event => event.id), [eventId]);
      assert.deepEqual(watcher(database).view().events, []);
      assert.deepEqual(history.conversation(conversationId, at)?.messages.map(row => row.id), [messageId]);
    } finally { database.close(); }

    const reopened = open();
    try {
      const { assistantHistory: history, assistantRunWatches: watches } = reopened.authority;
      assert.equal(history.settleInterrupted(at), 1);
      assert.throws(() => watcher(reopened, true).reconcile(), /synthetic watch commit fault/u);
      assert.deepEqual(watches.pending(at).map(event => event.id), [eventId]);
      assert.deepEqual(history.conversation(conversationId, at)?.messages.map(row => row.id), [messageId]);
      watcher(reopened).reconcile();
    } finally { reopened.close(); }

    const restored = open();
    try {
      const resumed = watcher(restored);
      resumed.reconcile();
      const { assistantHistory: history, assistantRunWatches: watches } = restored.authority;
      assert.deepEqual(watches.pending(at), []);
      assert.deepEqual(resumed.view().events.map(event => [event.id, event.title]), [[eventId, "Person Lookup needs you"]]);
      assert.deepEqual(history.conversation(conversationId, at)?.messages.map(row => row.id), [messageId, eventId]);
      assert.deepEqual(history.replay(conversationId, 3, at), []);
    } finally { restored.close(); }
  } finally { await profile.close(); }
});

it.each(["parked", "park-before-watch", "park-after-watch", "removed", "deleted", "crash-deleted", "cancelling", "recovered", "rewatched", "requeued-late-park"] as const)(
  "reconciles a watch for a %s run", async scenario => {
  const world = createRunRecordServiceTestWorld();
  try {
    const { database, clock, service, request, runtimeConfig, lifetime } = await world.fixture();
    const { assistantHistory: history, assistantRunWatches: store, runs } = database.authority;
    const run = scenario === "deleted" || scenario === "removed" ? world.created(service, request) : world.runningRun(service, request, runtimeConfig);
    const conversationId = randomUUID(), runId = run.envelope.runId;
    const now = () => clock.now().toISOString(), start = now();
    const watcher = createAssistantRunWatcher({ store, clock, assertCurrent() {}, atomic: work => database.withAuthorityTransaction(work),
      run: id => { const read = service.read(id); return read.state === "present" ? read.run : undefined; },
      batch: () => [], label: () => "Person Lookup",
      append: (event, part, now) => history.appendRunWatch(event, part, now) });
    assert.equal(history.apply({ operation: "create", conversationId, title: "Run watch" }, start).state, "saved");
    const current = () => {
      const read = service.read(runId); assert.equal(read.state, "present"); return read.run;
    };
    const park = () => {
      const claim = runClaim(current()); assert.ok(claim);
      assert.equal(service.workerTransition({ commandId: randomUUID(), runId,
        claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
        lifecycle: { state: "parked-gate", gateId: "approval", resumeAt: "crm-dates", parkedAt: now() } }).state, "applied");
    };
    const resume = () => assert.equal(service.transition({ commandId: randomUUID(), runId, expectedVersion: current().version,
      lifecycle: { state: "queued" } }).state, "applied");
    const cancel = () => service.transition({ commandId: randomUUID(), runId,
      expectedVersion: current().version, lifecycle: { state: "terminal", outcome: "cancelled", endedAt: now() } });

    if (scenario === "parked" || scenario === "park-before-watch") park();
    if (scenario === "park-before-watch") resume();
    if (scenario !== "park-before-watch" && scenario !== "park-after-watch") clock.advanceWall(1000);
    watcher.change(conversationId, runId, { kind: "run", action: "add", number: 1 });

    const firstTerminalAt = now();
    function interruptAndRequeue() {
      const claimed = current(), claim = runClaim(claimed); assert.ok(claim);
      const interrupted = runs.transition({ runId, expectedVersion: claimed.version, now: now(),
        claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration },
        lifecycle: { state: "terminal", outcome: "interrupted", endedAt: now() } });
      assert.equal(interrupted.state, "applied");
      assert.deepEqual(store.pending(now()).map(event => [event.outcome, event.version, event.at]), [["interrupted", current().version, firstTerminalAt]]);
      if (scenario !== "requeued-late-park") clock.advanceWall(1000);
      assert.equal(service.requeue({ commandId: randomUUID(), runId, expectedVersion: current().version, cause: "recovery" }).state, "applied");
      assert.deepEqual(watcher.view().events, []);
      if (scenario === "requeued-late-park") {
        assert.equal(service.claimNext({ commandId: randomUUID(), workflow: run.envelope.workflow, workerId: claim.workerId, runtimeConfig }).state, "applied");
        const next = runClaim(current()); assert.ok(next);
        for (const state of ["validating", "running"] as const) {
          assert.equal(service.workerTransition({ commandId: randomUUID(), runId,
            claim: { workerId: next.workerId, claimGeneration: next.claimGeneration },
            lifecycle: { state, workerId: next.workerId, claimedAt: now(), heartbeatAt: now(), ...(state === "running" ? { currentNodeId: "crm-dates" } : {}) },
          }).state, "applied");
        }
        park();
        assert.equal(now(), firstTerminalAt);
        assert.deepEqual(store.pending(now()).map(event => event.outcome), ["interrupted"]);
      } else {
        if (scenario === "recovered") {
          watcher.reconcile();
          assert.equal(watcher.view().events[0]?.title, "Person Lookup #1 ended (interrupted)");
        }
        watcher.change(conversationId, runId, { kind: "run", action: "add", selected: runId });
        assert.equal(cancel().state, "applied");
      }
    }

    function changeWatchedRun() {
      if (scenario === "park-before-watch") {
        assert.equal(current().lifecycle.state, "queued");
      } else if (scenario === "parked" || scenario === "park-after-watch") {
        if (scenario === "park-after-watch") park();
        resume();
      } else if (scenario === "removed") {
        const duplicateId = randomUUID();
        assert.equal(runs.enqueue({ ...run, envelope: { ...run.envelope, runId: duplicateId,
          workflow: "separations", traceId: deriveTraceId("sep", duplicateId, clock) } }).state, "inserted");
        assert.equal(store.runIdByNumber(1), undefined);
        assert.throws(() => database.withAuthorityTransaction(() => {
          assert.equal(cancel().state, "applied");
          assert.deepEqual(store.pending(now()).map(event => [event.outcome, event.version]), [["cancelled", current().version]]);
          throw new Error("rollback terminal change");
        }), /rollback terminal change/u);
        assert.equal(current().lifecycle.state, "queued");
        assert.deepEqual(store.pending(now()), []);
        assert.equal(cancel().state, "applied");
        assert.deepEqual(store.pending(now()).map(event => [event.outcome, event.version]), [["cancelled", current().version]]);
        watcher.change(conversationId, runId, { kind: "run", action: "remove", selected: runId });
        assert.deepEqual(store.pending(now()).map(event => event.outcome), ["cancelled"]);
      } else if (scenario === "deleted") {
        const terminal = cancel();
        assert.ok(terminal.state === "applied" && "run" in terminal);
        assert.deepEqual(store.pending(now()).map(event => [event.outcome, event.version]), [["cancelled", terminal.run.version]]);
        clock.advanceWall(1000);
        assert.equal(service.delete({ commandId: randomUUID(), runId, expectedVersion: terminal.run.version }).state, "deleted");
      } else if (scenario === "crash-deleted") {
        const claim = runClaim(current()); assert.ok(claim);
        const terminal = service.recoverCrash({ commandId: randomUUID(), runId, expectedVersion: current().version,
          claim: { workerId: claim.workerId, claimGeneration: claim.claimGeneration }, now: now() }, lifetime);
        assert.ok(terminal.state === "applied" && "run" in terminal);
        assert.equal(terminal.run.lifecycle.state, "terminal");
        assert.equal(terminal.run.lifecycle.outcome, "failed");
        assert.deepEqual(store.pending(now()).map(event => [event.outcome, event.version, event.at]), [["failed", terminal.run.version, firstTerminalAt]]);
        clock.advanceWall(1000);
        assert.equal(service.delete({ commandId: randomUUID(), runId, expectedVersion: terminal.run.version }).state, "deleted");
      } else if (scenario === "cancelling") {
        assert.equal(cancel().state, "applied");
        assert.equal(current().cancelRequested, true);
        assert.equal(current().lifecycle.state, "running");
      } else {
        interruptAndRequeue();
      }
    }

    changeWatchedRun();
    watcher.reconcile();
    watcher.reconcile();
    const events = watcher.view().events;
    function checkEvents() {
      if (scenario === "parked" || scenario === "park-after-watch") assert.equal(events[0]?.at, start);
      if (scenario === "deleted" || scenario === "crash-deleted" || scenario === "recovered" || scenario === "rewatched") {
        assert.equal(events[0]?.at, firstTerminalAt);
      }
      if (scenario === "crash-deleted") assert.equal(events[0]?.state, "failed");
      assert.deepEqual(history.conversation(conversationId, now())?.messages.map(message => message.id), events.map(event => event.id));
    }
    function checkTitles() {
      assert.deepEqual(events.map(event => event.title), scenario === "parked" || scenario === "park-after-watch" ? ["Person Lookup #1 needs you"]
        : scenario === "deleted" || scenario === "removed" ? ["Person Lookup #1 ended (cancelled)"]
          : scenario === "crash-deleted" ? ["Person Lookup #1 failed"]
            : scenario === "cancelling" || scenario === "park-before-watch" ? []
              : scenario === "requeued-late-park" ? ["Person Lookup #1 ended (interrupted)"] : ["Person Lookup #1 ended (interrupted)", "Person Lookup #1 ended (cancelled)"]);
    }
    checkTitles();
    checkEvents();
  } finally {
    await world.cleanup();
  }
});
