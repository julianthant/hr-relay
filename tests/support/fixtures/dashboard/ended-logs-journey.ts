import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { runQueuedSpanEvent } from "../../../../src/backend/runs/commands/run-queued-span.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../src/rules/time/clock.js";
import { boundProfileCredentials } from "../../helpers/admission-fixture.js";
import type { PrepareJourney } from "../../helpers/backend/dashboard-journey-process.js";
import { runRecordOf } from "../../helpers/backend/dashboard-run-seeds.js";
import { personLookupDescriptor } from "../../helpers/registered-workflows.js";
import { CONFIG_SNAPSHOT } from "../phase1c-contract-fixtures.js";
import { testRunService } from "../run-lifecycle-fixtures.js";

function seedEndedRun(store: AuthorityDatabase, run: RunRecord, explicit: boolean) {
  const { runId, workflow, traceId, attempt, enqueuedAt: at } = run.envelope;
  assert.equal(store.authority.runs.enqueue(run).state, "inserted");
  const publication = { actorId: LOCAL_OPERATOR_ACTOR_ID, title: "Person Lookup" };
  store.authority.runStateFacts.admit(runId, { kind: "admitted", ...publication, subtitle: null });
  const writer = createTimelineEmitter({ repository: store.authority.timelineEvents, clock: systemClock });
  writer.emit(runQueuedSpanEvent({ run, ...publication }));
  const task = { kind: "task", ts: at, runId, workflow, traceId, attempt };
  const search = { ...task, spanPath: `${traceId}/searching#1` };
  writer.emit({ ...search, t: "span.started", parentSpanPath: traceId, name: "Search for person" });
  writer.emit({ ...search, t: "span.ended", outcome: "done" });
  writer.emit({ ...task, t: "span.started", spanPath: `${traceId}/search-identity#1`, parentSpanPath: traceId, name: "Resolve UCPath identity" });
  if (explicit) {
    const stopped = { ...task, spanPath: `${traceId}/cross-verify#1` };
    writer.emit({ ...stopped, t: "span.started", parentSpanPath: traceId, name: "Cross-check identity" });
    writer.emit({ ...stopped, t: "span.ended", outcome: "cancelled" });
  }
  assert.equal(testRunService(store, systemClock).transition({ commandId: randomUUID(), runId, expectedVersion: run.version,
    lifecycle: { state: "terminal", outcome: "cancelled", endedAt: at } }).state, "applied");
}

export function endedLogsJourney() {
  const at = systemClock.now().toISOString();
  const runs = [true, false].map((explicit, i) =>
    ({ explicit, run: runRecordOf({ seed: 3977 + i, descriptor: personLookupDescriptor, enqueuedAt: at }) }));
  const prepare: PrepareJourney = ({ admission, path }) => {
    const credentials = boundProfileCredentials(admission);
    using store = AuthorityDatabase.open(admission, { path, busyTimeoutMs: 250, migrationOwner: "ended-logs-journey" }, { clock: systemClock, credentials });
    const config = resolveConfigWithProvenance({}, { primaryDisplay: null }, systemClock,
      { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot });
    store.authority.runtimeConfig.initialize({ ...CONFIG_SNAPSHOT, ...config, capturedAt: at });
    for (const { explicit, run } of runs) {
      seedEndedRun(store, { ...run, envelope: { ...run.envelope, configFingerprint: config.fingerprint } }, explicit);
    }
  };
  return { runs: runs.map(({ explicit, run }) => ({ explicit, runId: run.envelope.runId })), prepare };
}
