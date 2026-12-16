import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRunEvidence } from "../../../../src/backend/storage/sqlite/timeline-repository.js";
import { TimelineAppendSchema } from "../../../../src/models/events/timeline.js";
import { SpanEventWireSchema } from "../../../../src/models/events/span-wire.js";
import { RunRecordSchema } from "../../../../src/models/run/record.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { QUEUED_RUN } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { bindFixtureLogFiles } from "../../../support/helpers/storage/captured-logs.js";
import { CLOCK, fixtureFor, timelineFixtureOwners, timelineFixturePaths } from "./storage-recovery-state.js";

type SpanEvent = ReturnType<typeof SpanEventWireSchema.parse>;
type TimelineAppend = ReturnType<typeof TimelineAppendSchema.parse>;

function insertRunEvidence(path: string, append: TimelineAppend, event: SpanEvent): void {
  const raw = new DatabaseSync(path, { enableForeignKeyConstraints: false });
  try {
    const cursor = Number(raw.prepare("SELECT seq FROM sqlite_sequence WHERE name='run_evidence'").get()?.seq ?? 0) + 1;
    const record = { ...append, cursor };
    raw.prepare(`INSERT INTO run_evidence(cursor,id,workflow,run_id,worker_id,kind,occurred_at,recorded_at,
      retention_date,retention_class,payload_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(cursor,record.eventId,
      record.workflow ?? null,"runId" in event ? event.runId : null,"workerId" in event ? event.workerId ?? null : null,
      event.t,event.ts,record.recordedAt,record.retentionDate,
      event.t === "span.ended" && ["failed","interrupted"].includes(event.outcome) ? "protected" : "ordinary",
      JSON.stringify(record));
  } finally { raw.close(); }
}

export function createImportedTimelineFixtureWriter(input: { stateRoot: string; clock: typeof CLOCK; pid: number }) {
  return { emit(value: unknown): void {
    const event = SpanEventWireSchema.parse({ ...(value as Record<string, unknown>), pid: input.pid });
    const root = resolve(input.stateRoot), path = timelineFixturePaths.get(root);
    if (path === undefined) throw new Error("timeline fixture authority path was not registered");
    const append = TimelineAppendSchema.parse({ schemaVersion: 1, eventId: randomUUID(), workflow: event.workflow,
      scope: "runId" in event ? { kind: "run", runId: event.runId } : { kind: "worker", workerId: event.workerId },
      occurredAt: event.ts, recordedAt: input.clock.now().toISOString(), retentionDate: "2026-07-31",
      source: { kind: "native" }, payload: { kind: "span", event } });
    if (isRunEvidence(append)) {
      insertRunEvidence(path, append, event);
      return;
    }
    const owner = timelineFixtureOwners.get(root);
    assert.ok(owner);
    using logs = bindFixtureLogFiles(owner, fixtureFor(path));
    logs.publish({ kind: "append", record: append });
  } };
}

export function emitQueuedSpan(stateRoot: string, runInput: unknown = QUEUED_RUN, corrupt = false): void {
  const run = RunRecordSchema.parse(runInput);
  const e = run.envelope;
  const event = SpanEventWireSchema.parse({
    pid: 4242, t: "run.queued", kind: "run", ts: e.enqueuedAt, workflow: e.workflow, runId: e.runId,
    attempt: e.attempt, traceId: e.traceId, spanPath: e.traceId, itemId: e.itemId, shape: e.shape,
    priority: e.priority, dryRun: e.dryRun, actorId: "local-operator", title: "storage reconciliation fixture",
    descriptorVersion: e.descriptorVersion, contractFingerprint: e.contractFingerprint,
    resolvedInstance: e.resolvedInstance, configFingerprint: e.configFingerprint, configSnapshotId: e.configSnapshotId,
  });
  const owner = timelineFixtureOwners.get(resolve(stateRoot));
  if (!corrupt && owner?.authority.runs.get(e.runId) !== undefined) {
    owner.authority.timelineEvents.append({schemaVersion:1,eventId:randomUUID(),workflow:event.workflow,
      scope:{kind:"run",runId:e.runId},occurredAt:event.ts,recordedAt:NOW,
      retentionDate:"2026-07-31",source:{kind:"native"},payload:{kind:"span",event}});
  } else {
    createImportedTimelineFixtureWriter({stateRoot,clock:CLOCK,pid:4242}).emit(event);
  }
}
