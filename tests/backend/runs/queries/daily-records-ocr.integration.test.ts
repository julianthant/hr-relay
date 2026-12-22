import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, it, vi } from "vitest";
import { z } from "zod";
import { WORKFLOW_RECORDS } from "../../../../src/backend/app/registries/workflow-descriptors.js";
import { childWorkflowModuleOf } from "../../../../src/backend/app/registries/workflow-registry.js";
import { dailyOcrRows } from "../../../../src/backend/runs/queries/daily-records-ocr.js";
import { createDailyRecordsReader } from "../../../../src/backend/runs/queries/daily-records.js";
import { readQueueRecordMembers, readQueueRecordPresentation } from "../../../../src/backend/runs/queries/ocr-record-members.js";
import * as reviewAuthority from "../../../../src/backend/runs/lifecycle/ocr-review-authority.js";
import { readDelegationScopeEvidence } from "../../../../src/backend/storage/sqlite/delegation-authority.js";
import { DelegationInvocationRequestSchema } from "../../../../src/backend/storage/sqlite/delegation-contracts.js";
import { runLifecycleRequestFingerprint } from "../../../../src/backend/storage/sqlite/native-lifecycle-request.js";
import { TimelineEventRecordSchema, timelineCheckpointReference } from "../../../../src/models/events/timeline.js";
import { OcrReviewRevisionSchema } from "../../../../src/models/ocr/review.js";
import { deriveCheckpointOutputDigest } from "../../../../src/models/run/result.js";
import { SearchPersonOrg } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../../src/backend/systems/ucpath/driver/fake.js";
import { valueFreeProtectedData } from "../../../../src/models/write-safety/protected-input.js";
import { EmergencyContactMemberInputSchema } from "../../../../src/models/workflows/emergency-contact-member/input.js";
import { OcrPageWorkflowInputSchema } from "../../../../src/models/workflows/ocr-page/input.js";
import { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../../src/rules/commands/commands.js";
import { checkpointLookupKey, checkpointRecordKey } from "../../../../src/models/workflow/checkpoint.js";
import { FailureIdSchema, FingerprintSchema, IsoInstantSchema, PositiveIntSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { deriveStableUuid } from "../../../../src/rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../src/rules/validation/sha256.js";
import { createOcrReviewWorld } from "../../../support/helpers/backend/ocr-review-world.js";
import { createRunExecutorTestWorld } from "../../../support/helpers/backend/run-executor-world.js";
import { prepareReview } from "../../../support/helpers/backend/ocr-review-runtime.js";
import { startReview } from "../../../support/helpers/backend/ocr-review-input.js";
import { scaledMs } from "../../../support/time-scale.js";
import { healthyCrmDriver, sessionFactoryHarness } from "../../../support/helpers/phase1f-executor-harness.js";
import type { RunRecord } from "../../../../src/models/run/record.js";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import type { RunCheckpointRecord } from "../../../../src/models/workflow/checkpoint.js";

const world = createOcrReviewWorld();
afterEach(world.cleanup);
type Fixture = Awaited<ReturnType<typeof world.fixture>>;
const keyOf = (eid: string) => FingerprintSchema.parse(eid.padStart(64, "0"));

function olderEmergencyContact(resolve: (id: string) => AnyWorkflowDescriptor | undefined) {
  return (id: string) => {
    const descriptor = resolve(id);
    return id === "emergency-contact" && descriptor !== undefined
      ? { ...descriptor, version: PositiveIntSchema.parse(descriptor.version + 1) } : descriptor;
  };
}

function ocrRows(f: Fixture, owner = f.database.authority.runs.get(f.parentRun.envelope.runId) ?? f.parentRun,
  resolve: (id: string) => AnyWorkflowDescriptor | undefined = f.resolve) {
  return f.database.withAuthorityReadSnapshot(() => dailyOcrRows(f.database, owner,
    f.database.authority.runs.listChildren(owner.envelope.runId), { day: f.clock.todayLocal(), keyOf, records: WORKFLOW_RECORDS, resolve }));
}

function dailyEmergencyContact(database: Fixture["database"], clock: Fixture["clock"]) {
  const today = clock.todayLocal();
  const daily = createDailyRecordsReader({ database, clock, records: WORKFLOW_RECORDS, personKey: "f".repeat(64),
    sourceIdentity: "synthetic-profile", labels: { "emergency-contact": "Emergency Contact" } })
    .read({ month: today.slice(0, 7), from: today, to: today, workflow: WorkflowIdSchema.parse("emergency-contact") });
  assert.ok(typeof daily !== "string" && !("then" in daily));
  return daily;
}

function assertOcrRunNamed(f: Fixture) {
  assert.throws(() => dailyEmergencyContact(f.database, f.clock),
    { message: `Daily records could not read run ${f.run.envelope.runId} (ocr). Open that run's Logs.` });
}

function cancelRun(f: { canonical: Fixture["canonical"]; clock: Fixture["clock"] }, run: RunRecord) {
  assert.equal(f.canonical.kernel.execute({ commandId: randomUUID(), family: "run", type: "cancel", source: "dashboard",
    requestedBy: "local-operator", requestedAt: f.clock.now().toISOString(),
    target: { runId: run.envelope.runId, expectedVersion: run.version } }).state, "applied");
}

const triggerSql = z.object({ sql: z.string() });
const payloadRow = z.object({ id: z.string(), payload_json: z.string() });
const checkpointRow = z.object({ id: z.string(), output_digest: z.string(), payload_json: z.string() });
const commandRow = z.object({ id: z.string(), request_json: z.string(), request_digest: z.string(), outcome_json: z.string() });
const auditRow = z.object({ command_id: z.string(), payload_json: z.string() });
const retainedTriggers = ["run_checkpoints_immutable", "run_evidence_immutable", "ocr_review_revisions_immutable",
  "command_audits_immutable"] as const;

function dropRetainedTriggers(raw: DatabaseSync) {
  return retainedTriggers.map(name => {
    const { sql } = triggerSql.parse(raw.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(name));
    raw.exec(`DROP TRIGGER ${name}`);
    return sql;
  });
}

function restoreRetainedTriggers(raw: DatabaseSync, triggers: readonly string[]) {
  for (const sql of triggers) raw.exec(sql);
}

function buildReviewCheckpoint(f: Fixture) {
  const rows = f.database.authority.runCheckpoints.listByAttempt(f.run.envelope.workflow, f.run.envelope.itemId,
    "build-review", f.run.envelope.attempt).filter(row => row.runId === f.run.envelope.runId);
  const review = f.database.authority.ocrReviews.latest(f.run.envelope.runId);
  const checkpoint = rows.find(row => review?.origin.kind === "checkpoint" && checkpointRecordKey(row) === review.origin.key)
    ?? rows.at(-1);
  assert.ok(checkpoint);
  return checkpoint;
}

function invocationDigest(f: Fixture, invocation: z.infer<typeof DelegationInvocationRequestSchema>, checkpoint: RunCheckpointRecord) {
  const owner = f.database.authority.runs.get(invocation.runId);
  assert.ok(owner);
  const scope = f.database.withAuthorityReadSnapshot(() => readDelegationScopeEvidence(f.database.authority, owner, invocation.scopeEvidence));
  const next = scope.map(entry => entry.checkpoint !== undefined && checkpointRecordKey(entry.checkpoint) === checkpointRecordKey(checkpoint)
    ? { ...entry, checkpoint } : entry);
  return FingerprintSchema.parse(sha256Hex(canonicalJsonStringify(valueFreeProtectedData(next))));
}

function rewriteCheckpoint(raw: DatabaseSync, checkpoint: RunCheckpointRecord) {
  assert.equal(Number(raw.prepare("UPDATE run_checkpoints SET output_digest = ?, payload_json = ? WHERE id = ?")
    .run(deriveCheckpointOutputDigest(checkpoint.output), canonicalJsonStringify(checkpoint), checkpointRecordKey(checkpoint)).changes), 1);
}

function rewritePublication(raw: DatabaseSync, checkpoint: RunCheckpointRecord) {
  const id = deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint));
  const row = payloadRow.parse(raw.prepare("SELECT id, payload_json FROM run_evidence WHERE id = ?").get(id));
  const event = TimelineEventRecordSchema.parse(JSON.parse(row.payload_json));
  assert.equal(event.payload.kind, "checkpoint-recorded");
  if (event.payload.kind !== "checkpoint-recorded") return;
  const next = { ...event, payload: { ...event.payload, checkpoint: timelineCheckpointReference(checkpoint) } };
  assert.equal(Number(raw.prepare("UPDATE run_evidence SET payload_json = ? WHERE id = ?")
    .run(canonicalJsonStringify(next), id).changes), 1);
}

function rewriteReviewOrigins(raw: DatabaseSync, checkpoint: RunCheckpointRecord) {
  const digest = FingerprintSchema.parse(sha256Hex(canonicalJsonStringify(checkpoint)));
  const reference = timelineCheckpointReference(checkpoint);
  for (const row of raw.prepare("SELECT id, payload_json FROM ocr_review_revisions WHERE run_id = ?").all(checkpoint.runId)) {
    const revision = OcrReviewRevisionSchema.parse(JSON.parse(payloadRow.parse(row).payload_json));
    if (revision.origin.kind !== "checkpoint" || revision.origin.key !== checkpointRecordKey(checkpoint)) continue;
    const next = { ...revision, origin: { ...revision.origin, digest, checkpoint: reference } };
    assert.equal(Number(raw.prepare("UPDATE ocr_review_revisions SET payload_json = ? WHERE id = ?")
      .run(canonicalJsonStringify(next), revision.id).changes), 1);
  }
}

function rewriteInvocations(raw: DatabaseSync, f: Fixture, checkpoint: RunCheckpointRecord) {
  const rows = raw.prepare(`SELECT id, request_json, request_digest, outcome_json FROM commands
    WHERE family = 'run-lifecycle' AND json_extract(request_json, '$.operation') = 'delegation-invocation'
    AND json_extract(request_json, '$.request.runId') = ?`).all(checkpoint.runId);
  for (const row of rows.map(entry => commandRow.parse(entry))) {
    const command = RunLifecycleCommandRecordSchema.parse(JSON.parse(row.request_json));
    const invocation = DelegationInvocationRequestSchema.parse(command.request);
    if (!invocation.scopeEvidence.some(entry => entry.kind === "checkpoint" && entry.nodeId === "build-review")) continue;
    const request = { ...invocation, approvalDigest: invocationDigest(f, invocation, checkpoint) };
    const next = { ...command, request, requestFingerprint: runLifecycleRequestFingerprint(command.operation, request) };
    const requestJson = canonicalJsonStringify(next);
    const audit = RunLifecycleCommandAuditRecordSchema.parse(JSON.parse(auditRow.parse(
      raw.prepare("SELECT command_id, payload_json FROM command_audits WHERE command_id = ?").get(row.id)).payload_json));
    const auditJson = canonicalJsonStringify({ ...audit, request: next });
    assert.equal(Number(raw.prepare("UPDATE commands SET request_json = ?, request_digest = ?, outcome_json = ? WHERE id = ?")
      .run(requestJson, sha256Hex(requestJson), auditJson, row.id).changes), 1);
    assert.equal(Number(raw.prepare("UPDATE command_audits SET payload_json = ? WHERE command_id = ?").run(auditJson, row.id).changes), 1);
  }
}

function snapshotRetainedRows(raw: DatabaseSync, checkpoint: RunCheckpointRecord) {
  const id = checkpointRecordKey(checkpoint);
  const eventId = deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint));
  return {
    checkpoint: checkpointRow.parse(raw.prepare("SELECT id, output_digest, payload_json FROM run_checkpoints WHERE id = ?").get(id)),
    event: payloadRow.parse(raw.prepare("SELECT id, payload_json FROM run_evidence WHERE id = ?").get(eventId)),
    reviews: raw.prepare("SELECT id, payload_json FROM ocr_review_revisions WHERE run_id = ?").all(checkpoint.runId).map(row => payloadRow.parse(row)),
    commands: raw.prepare(`SELECT id, request_json, request_digest, outcome_json FROM commands
      WHERE family = 'run-lifecycle' AND json_extract(request_json, '$.operation') = 'delegation-invocation'
      AND json_extract(request_json, '$.request.runId') = ?`).all(checkpoint.runId).map(row => commandRow.parse(row)),
    audits: raw.prepare(`SELECT command_id, payload_json FROM command_audits WHERE command_id IN (
      SELECT id FROM commands WHERE family = 'run-lifecycle' AND json_extract(request_json, '$.operation') = 'delegation-invocation'
      AND json_extract(request_json, '$.request.runId') = ?)`).all(checkpoint.runId).map(row => auditRow.parse(row)),
  };
}

function restoreRetainedRows(raw: DatabaseSync, saved: ReturnType<typeof snapshotRetainedRows>) {
  raw.prepare("UPDATE run_checkpoints SET output_digest = ?, payload_json = ? WHERE id = ?")
    .run(saved.checkpoint.output_digest, saved.checkpoint.payload_json, saved.checkpoint.id);
  raw.prepare("UPDATE run_evidence SET payload_json = ? WHERE id = ?").run(saved.event.payload_json, saved.event.id);
  for (const row of saved.reviews) raw.prepare("UPDATE ocr_review_revisions SET payload_json = ? WHERE id = ?").run(row.payload_json, row.id);
  for (const row of saved.commands) {
    raw.prepare("UPDATE commands SET request_json = ?, request_digest = ?, outcome_json = ? WHERE id = ?")
      .run(row.request_json, row.request_digest, row.outcome_json, row.id);
  }
  for (const row of saved.audits) raw.prepare("UPDATE command_audits SET payload_json = ? WHERE command_id = ?").run(row.payload_json, row.command_id);
}

function rewriteBuildReview(f: Fixture, alter: (checkpoint: RunCheckpointRecord) => RunCheckpointRecord) {
  const original = buildReviewCheckpoint(f);
  const altered = alter(original);
  using raw = new DatabaseSync(f.path);
  const saved = snapshotRetainedRows(raw, original);
  raw.exec("BEGIN");
  try {
    const triggers = dropRetainedTriggers(raw);
    rewriteCheckpoint(raw, altered);
    rewritePublication(raw, altered);
    rewriteReviewOrigins(raw, altered);
    rewriteInvocations(raw, f, altered);
    restoreRetainedTriggers(raw, triggers);
    raw.exec("COMMIT");
  } catch (error) {
    raw.exec("ROLLBACK");
    throw error;
  }
  return () => {
    using restore = new DatabaseSync(f.path);
    restore.exec("BEGIN");
    try {
      const triggers = dropRetainedTriggers(restore);
      restoreRetainedRows(restore, saved);
      restoreRetainedTriggers(restore, triggers);
      restore.exec("COMMIT");
    } catch (error) {
      restore.exec("ROLLBACK");
      throw error;
    }
  };
}

function rewriteBuildReviewHash(f: Fixture, schemaHash: ReturnType<typeof FingerprintSchema.parse>) {
  return rewriteBuildReview(f, checkpoint => ({ ...checkpoint, output: { ...checkpoint.output, schemaHash } }));
}

it("reads each Emergency Contact review once for Queue and Daily Records", async () => {
  const f = await world.fixture({ coordinator: true, record: true, pageCount: 2 });
  const spy = vi.spyOn(reviewAuthority, "readOcrReviewAuthority");
  const children = f.database.authority.runs.listChildren(f.parentRun.envelope.runId);
  f.database.withAuthorityReadSnapshot(() => readQueueRecordMembers({ repositories: f.database.authority, reader: f.canonical.lifecycle },
    f.parentRun, children, f.resolve));
  const queueCalls = spy.mock.calls.length;
  spy.mockClear();
  ocrRows(f);
  assert.equal(queueCalls > 0, true);
  assert.equal(spy.mock.calls.length, queueCalls);
  spy.mockRestore();
}, scaledMs(60_000));

it("keeps a pending OCR row beside failed pages while other pages are still reading", async () => {
  const f = await world.fixture({ coordinator: true, record: true, pageCount: 3, holdPages: true, failManualPageOnce: 2 });
  const signal = new AbortController().signal;
  const pageState = () => f.database.authority.runs.listChildren(f.run.envelope.runId)
    .filter(run => run.envelope.workflow === "ocr-page")
    .map(run => ({ page: OcrPageWorkflowInputSchema.parse(run.input.parsed.value).page.sourcePage, state: run.lifecycle.state,
      outcome: run.lifecycle.state === "terminal" ? run.lifecycle.outcome : undefined }));
  for (let step = 0; step < 12; step += 1) {
    const pages = pageState();
    if (pages.some(page => page.outcome === "failed") && pages.some(page => page.state !== "terminal")) break;
    await f.canonical.step(f.parentRun, signal);
  }
  const pages = pageState();
  assert.equal(pages.some(page => page.outcome === "failed"), true, JSON.stringify(pages));
  assert.equal(pages.some(page => page.state !== "terminal"), true, JSON.stringify(pages));
  const rows = ocrRows(f);
  assert.equal(rows.some(row => row.outcome === "pending"), true);
  assert.equal(rows.some(row => row.outcome === "failed" && row.document === "Emergency Contact · page 2"), true);
  const daily = dailyEmergencyContact(f.database, f.clock);
  assert.equal(daily.rows.some(row => row.outcome === "pending"), true);
  assert.equal(daily.rows.filter(row => row.runId === f.parentRun.envelope.runId).length, rows.length);
  assert.equal(daily.totals.records, daily.rows.length);
}, scaledMs(60_000));

it("falls an older Emergency Contact run without an OCR presentation through to its cancelled row", async () => {
  const executor = createRunExecutorTestWorld();
  try {
    const context = await prepareReview(executor, { coordinator: true, record: true, pageCount: 1 });
    const started = await startReview(context);
    cancelRun(context, started.parentRun);
    const owner = context.database.authority.runs.get(started.parentRun.envelope.runId);
    assert.ok(owner);
    assert.ok(owner.lifecycle.state === "terminal" && owner.lifecycle.outcome === "cancelled");
    const children = context.database.authority.runs.listChildren(owner.envelope.runId);
    assert.equal(children.some(child => child.envelope.workflow === "ocr"), false);
    assert.deepEqual(context.database.withAuthorityReadSnapshot(() => dailyOcrRows(context.database, owner, children, {
      day: context.clock.todayLocal(), keyOf, records: WORKFLOW_RECORDS, resolve: olderEmergencyContact(context.resolve),
    })), []);
    const daily = dailyEmergencyContact(context.database, context.clock);
    assert.deepEqual(daily.rows.map(row => [row.runId, row.outcome, row.unavailableReason]),
      [[owner.envelope.runId, "cancelled", undefined]]);
  } finally { await executor.cleanup(); }
}, scaledMs(60_000));

it("treats only an unrecognised older OCR format as older evidence and keeps a stored stop", async () => {
  const f = await world.fixture({ coordinator: true, record: true, pageCount: 1 });
  const older = olderEmergencyContact(f.resolve);
  const unknown = FingerprintSchema.parse("e".repeat(64));
  const restoreUnknown = rewriteBuildReviewHash(f, unknown);
  try {
    assert.deepEqual(ocrRows(f, undefined, older).map(row => [row.outcome, row.unavailableReason]),
      [["unknown", "older-evidence-format"]]);
  } finally { restoreUnknown(); }
  const restoreCorrupt = rewriteBuildReview(f, checkpoint => ({ ...checkpoint,
    contractFingerprint: FingerprintSchema.parse("9".repeat(64)) }));
  try {
    assert.throws(() => ocrRows(f, undefined, older));
    assertOcrRunNamed(f);
  } finally { restoreCorrupt(); }
  const restoreCurrent = rewriteBuildReviewHash(f, unknown);
  try {
    assert.throws(() => ocrRows(f));
    assertOcrRunNamed(f);
  } finally { restoreCurrent(); }
  const live = f.database.authority.runs.get(f.parentRun.envelope.runId);
  assert.ok(live);
  const failed = { ...live, lifecycle: { state: "terminal" as const, outcome: "failed" as const,
    endedAt: IsoInstantSchema.parse(f.clock.now().toISOString()), failureId: FailureIdSchema.parse(randomUUID()) } };
  const restoreFailed = rewriteBuildReviewHash(f, unknown);
  try {
    assert.deepEqual(ocrRows(f, failed, older).map(row => [row.outcome, row.unavailableReason]),
      [["failed", "older-evidence-format"]]);
  } finally { restoreFailed(); }
  cancelRun(f, live);
  const cancelled = f.database.authority.runs.get(f.parentRun.envelope.runId);
  assert.ok(cancelled);
  const stopped = ocrRows(f, cancelled, older);
  assert.equal(stopped.length > 0, true);
  assert.equal(stopped.every(row => row.outcome === "cancelled"), true);
  const daily = dailyEmergencyContact(f.database, f.clock);
  assert.equal(daily.rows.length > 0, true);
  assert.equal(daily.rows.every(row => row.runId === cancelled.envelope.runId && row.outcome === "cancelled"), true);
}, scaledMs(60_000));

it("names the Emergency Contact run when its own start plan no longer matches", async () => {
  const f = await world.fixture({ coordinator: true, record: true, pageCount: 1 });
  const host = f.database.authority.runs.get(f.parentRun.envelope.runId);
  assert.ok(host?.sessionId);
  const origin = f.database.authority.runSessions.get(host.sessionId)?.origin;
  assert.ok(origin?.kind === "start-plan");
  assert.equal(dailyEmergencyContact(f.database, f.clock).rows.length > 0, true);
  using raw = new DatabaseSync(f.path);
  assert.equal(Number(raw.prepare("UPDATE run_requests SET payload_json = json_set(payload_json, '$.descriptorVersion', json(?)) WHERE id = ?")
    .run(String(host.envelope.descriptorVersion + 1), origin.startPlanId).changes), 1);
  assert.throws(() => dailyEmergencyContact(f.database, f.clock),
    { message: `Daily records could not read run ${host.envelope.runId} (emergency-contact). Open that run's Logs.` });
}, scaledMs(60_000));

it("takes discarded OCR facts from the review the Queue presentation used", async () => {
  const f = await world.fixture({ coordinator: true, record: true, pageCount: 2 });
  assert.equal(f.canonical.kernel.execute(f.command("discard-ocr-record", 1, 0)).state, "applied");
  assert.equal(ocrRows(f).some(row => row.outcome === "rejected"), true);
  const owner = f.database.authority.runs.get(f.parentRun.envelope.runId);
  assert.ok(owner);
  cancelRun(f, owner);
  const cancelled = f.database.authority.runs.get(f.parentRun.envelope.runId);
  assert.ok(cancelled);
  const queue = f.database.withAuthorityReadSnapshot(() => readQueueRecordMembers({ repositories: f.database.authority,
    reader: f.canonical.lifecycle }, cancelled, f.database.authority.runs.listChildren(cancelled.envelope.runId), f.resolve));
  assert.equal(queue?.members.some(member => member.kind === "record" && member.statusLabel === "Not approved"), false);
  assert.equal(ocrRows(f, cancelled).some(row => row.outcome === "rejected"), false);
}, scaledMs(60_000));

it("keeps one Daily Records row for an approved contact whose member input lacks later fields", async () => {
  const f = await world.fixture({ coordinator: true, record: true, pageCount: 1,
    member: childWorkflowModuleOf("emergency-contact", "emergency-contact-member") });
  assert.equal(f.canonical.kernel.execute(f.command("correct-ocr-record", 1)).state, "applied");
  assert.equal(f.canonical.kernel.execute(f.approval()).state, "applied");
  const signal = new AbortController().signal;
  for (let step = 0; step < 8; step += 1) {
    if (f.database.authority.runs.listByWorkflow("emergency-contact-member").length > 0) break;
    await f.canonical.step(f.parentRun, signal);
  }
  const owner = f.database.authority.runs.get(f.parentRun.envelope.runId);
  assert.ok(owner);
  const children = f.database.authority.runs.listChildren(owner.envelope.runId);
  const members = children.filter(child => child.envelope.workflow === "emergency-contact-member");
  assert.equal(members.length, 1);
  const retained = members.map(child => {
    const input = EmergencyContactMemberInputSchema.parse(child.input.parsed.value);
    const { document: _document, sourcePage: _sourcePage, onbaseFiling: _onbaseFiling, ...value } = input;
    return { ...child, input: { ...child.input, raw: value, parsed: { ...child.input.parsed, value } } };
  });
  const stripped = [...children.filter(child => child.envelope.workflow !== "emergency-contact-member"), ...retained];
  assert.equal(ocrRows(f, owner).some(row => row.outcome === "unknown"), false);
  assert.deepEqual(f.database.withAuthorityReadSnapshot(() => dailyOcrRows(f.database, owner, stripped, {
    day: f.clock.todayLocal(), keyOf, records: WORKFLOW_RECORDS,
  })), []);
}, scaledMs(60_000));

it("keeps Queue members visible when Records cannot verify the build-review publication", async () => {
  const result = SearchPersonOrg.output.parse(SearchPersonOrg.example);
  const [employee] = result.results;
  assert.ok(employee);
  const sessions = sessionFactoryHarness({ ucpath: () => createDeterministicUcpathPersonOrgDriver(result),
    crm: () => ({ ...healthyCrmDriver(), async searchOnboardingRecords() { return []; } }) });
  const f = await world.fixture({ coordinator: true, record: true, pageCount: 1, lookupNames: [employee.name], sessions });
  const { authority } = f.database;
  const children = authority.runs.listChildren(f.parentRun.envelope.runId);
  let withheld = 0;
  const timelineEvents: typeof authority.timelineEvents = { ...authority.timelineEvents,
    get: (id, runId) => {
      const event = authority.timelineEvents.get(id, runId);
      if (event?.payload.kind === "checkpoint-recorded" && event.payload.checkpoint.nodeId === "build-review") {
        withheld++;
        return undefined;
      }
      return event;
    } };
  const reader = f.canonical.lifecycle;
  const withoutPublication = { repositories: { ...authority, timelineEvents }, reader };
  f.database.withAuthorityReadSnapshot(() => {
    const before = readQueueRecordMembers({ repositories: authority, reader }, f.parentRun, children, f.resolve);
    assert.equal(before?.members.length, 1);
    assert.deepEqual(readQueueRecordMembers(withoutPublication, f.parentRun, children, f.resolve), before);
    assert.equal(withheld, 0);
    assert.ok(ocrRows(f)[0]?.person);
    const rows = dailyOcrRows(f.database, f.parentRun, children, { day: f.clock.todayLocal(), keyOf, records: WORKFLOW_RECORDS,
      present: (owner, members) => readQueueRecordPresentation(withoutPublication, owner, members, { ...WORKFLOW_RECORDS, resolve: f.resolve }) });
    assert.equal(rows.length, 1);
    assert.deepEqual(rows.map(row => [row.person, row.unavailableReason]), [[null, "identity-not-verified"]]);
    assert.ok(withheld > 0);
  });
}, scaledMs(60_000));
