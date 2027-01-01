import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { searchPartitionDay } from "../../../../src/models/dashboard/search-calendar.js";
import { FailureIdSchema, LOCAL_OPERATOR_ACTOR_ID, type RunId } from "../../../../src/rules/identity/ids.js";
import type { NotificationsState } from "../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials } from "../../helpers/admission-fixture.js";
import { runRecordOf } from "../../helpers/backend/dashboard-run-seeds.js";
import type { PrepareJourney } from "../../helpers/backend/dashboard-journey-process.js";
import { personLookupDescriptor } from "../../helpers/registered-workflows.js";
import { CONFIG_SNAPSHOT } from "../phase1c-contract-fixtures.js";
import { testRunService } from "../run-lifecycle-fixtures.js";

export function notificationJourney() {
  const notificationId = randomUUID();
  const captured = systemClock.now();
  const recordedAt = captured.toISOString();
  const historical = new Date(captured.getTime() - 2 * 86_400_000);
  const run = runRecordOf({ seed: 349, descriptor: personLookupDescriptor, enqueuedAt: historical.toISOString(), dryRun: true });
  const { runId } = run.envelope;
  const prepare: PrepareJourney = profile => {
    const { admission, path } = profile;
    using store = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "notification-journey" },
      { clock: systemClock, credentials: boundProfileCredentials(admission) });
    const config = resolveConfigWithProvenance({}, { primaryDisplay: null }, systemClock,
      { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot });
    store.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, ...config, capturedAt: recordedAt });
    const queued = { ...run, envelope: { ...run.envelope, configFingerprint: config.fingerprint } };
    const publication = { actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Person Lookup" };
    assert.equal(store.authority.runs.enqueue(queued).state, "inserted");
    store.authority.runStateFacts.admit(runId, { kind: "admitted", ...publication, subtitle: null });
    createTimelineEmitter({ repository: store.authority.timelineEvents, clock: systemClock }).emit(runQueuedSpanEvent({ run: queued, ...publication }));
    const ended = testRunService(store, systemClock).transition({ commandId: randomUUID(), runId, expectedVersion: run.version,
      lifecycle: { state: "terminal", outcome: "cancelled", endedAt: historical.toISOString() } });
    assert.equal(ended.state, "applied");
    store.authority.notifications.create({ notificationId, actorId: "local-operator", dedupeFingerprint: "e".repeat(64),
      trigger: "failed", channel: "ping", status: "unread", snooze: { state: "not-snoozed" },
      title: "Journey notice", summary: "Open the earlier run", links: [{ kind: "run", runId }],
      count: 1, lastSeenAt: recordedAt, version: 1, createdAt: recordedAt, updatedAt: recordedAt });
  };
  return { prepare, notificationId, runId, day: searchPartitionDay(historical) };
}

export function sampleRunNotice(runId: RunId, day: string, kind: "failure" | "run"): NotificationsState {
  return { state: "ready", pinned: [], items: [{
    id: "synthetic-failure-link", title: "Run failed", subject: "", workflow: "Person Lookup",
    detail: "Synthetic failure link", tone: "danger", age: "Just now", action: "Open log", read: false,
    destination: kind === "run" ? { kind, runId, day } : { kind, runId, day, failureId: FailureIdSchema.parse("00000000-0000-4000-8000-000000000001") },
  }] };
}
