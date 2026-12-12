import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import type { RunEvidenceReceipt } from "../../../../models/trust/evidence.js";
import type { NotificationObservation, NotificationSourceRead } from "../../../runs/notifications/observation.js";
import { notificationSourceId } from "../../../runs/notifications/inbox.js";
import { z } from "zod";
import { NotificationTriggerEventSchema } from "../../../../rules/notifications/notification-triggers.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { defineLaneRead, type DashboardReadLanes } from "../../../storage/sqlite/dashboard-read-host.js";
import { FingerprintSchema, IsoInstantSchema, LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import { systemClock, type Clock } from "../../../../rules/time/clock.js";

function observation(event: z.input<typeof NotificationTriggerEventSchema>, identity: string, occurredAt: string): NotificationObservation {
  return { event: NotificationTriggerEventSchema.parse(event), source: { identity: sha256Hex(`notification-occurrence:${event.kind}:${identity}`), occurredAt } };
}
export const NOTIFICATION_SOURCE_TABLES = Object.freeze(["runs", "deleted_runs", "run_failures", "run_receipts", "run_results", "notifications"] as const);
const NotificationSourceReadSchema = z.strictObject({
  observations: z.array(z.strictObject({ event: NotificationTriggerEventSchema,
    source: z.strictObject({ identity: FingerprintSchema, occurredAt: IsoInstantSchema }) })),
  diagnostics: z.array(z.literal("NOTIFICATION_RECEIPT_MISSING")),
});

function consumeFailure(failures: Map<string, FailureRecord>, failure: FailureRecord, run: RunRecord) {
  if (failure.runId !== run.envelope.runId || failure.workflowId !== run.envelope.workflow || failure.attempt !== run.envelope.attempt || failure.traceId !== run.envelope.traceId) throw new Error("NOTIFICATION_FAILURE_IDENTITY_MISMATCH");
  const prior = failures.get(failure.failureId);
  if (prior !== undefined && canonicalJsonStringify(prior) !== canonicalJsonStringify(failure)) throw new Error("NOTIFICATION_FAILURE_SOURCE_CONFLICT");
  failures.set(failure.failureId, failure);
}

function consumeReceipt(result: NotificationObservation[], receipt: RunEvidenceReceipt, run: RunRecord) {
  if (receipt.runId !== run.envelope.runId || receipt.workflowId !== run.envelope.workflow || receipt.attempt !== run.envelope.attempt || receipt.traceId !== run.envelope.traceId || receipt.descriptorFingerprint !== run.envelope.contractFingerprint || receipt.configFingerprint !== run.envelope.configFingerprint) throw new Error("NOTIFICATION_RECEIPT_IDENTITY_MISMATCH");
  if (run.envelope.dryRun || run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "done" || receipt.result !== "verified-done" || receipt.confidence !== "verified") return;
  result.push(observation({ kind: "verified-done", runId: run.envelope.runId, workflowId: run.envelope.workflow }, receipt.receiptId, receipt.generatedAt));
}

function* scanRuns(database: AuthorityDatabase, limit: number, yieldIfDue: () => Generator<void>, scan: {
  failures: Map<string, FailureRecord>; result: NotificationObservation[]; diagnostics: "NOTIFICATION_RECEIPT_MISSING"[];
}) {
  const { failures, result, diagnostics } = scan;
  for (let offset = 0;; offset += limit) {
    const rows = database.authority.runs.listNotificationSourcePage({ offset, limit });
    yield* yieldIfDue();
    const runIds = rows.map(run => run.envelope.runId);
    const pageFailures = database.authority.failures.listByRuns(runIds);
    const pageReceipts = database.authority.evidenceReceipts.findByRuns(runIds);
    for (const run of rows) {
      for (const failure of pageFailures.get(run.envelope.runId) ?? []) consumeFailure(failures, failure, run);
      const receipt = pageReceipts.get(run.envelope.runId);
      if (receipt !== undefined) consumeReceipt(result, receipt, run);
      const state = run.lifecycle;
      if (!run.envelope.dryRun && state.state === "terminal" && state.outcome === "done" && receipt === undefined) diagnostics.push("NOTIFICATION_RECEIPT_MISSING");
      if (state.state === "parked-gate") result.push(observation({ kind: "gate-opened", runId: run.envelope.runId, workflowId: run.envelope.workflow, gateId: state.gateId }, `${run.envelope.runId}:${state.gateId}:${state.parkedAt}`, state.parkedAt));
      if (state.state === "parked-write") result.push(observation({ kind: "write-parked", runId: run.envelope.runId, workflowId: run.envelope.workflow, writeIntentId: state.writeIntentId }, `${state.writeIntentId}:${String(state.intentGeneration)}:${state.parkedAt}`, state.parkedAt));
      yield* yieldIfDue();
    }
    if (rows.length < limit) break;
  }
}

function* scanFailures(publications: ReturnType<AuthorityDatabase["authority"]["notificationPublications"]["list"]>, failures: Map<string, FailureRecord>, result: NotificationObservation[], yieldIfDue: () => Generator<void>) {
  const publishedFailed = new Set(publications.flatMap(source => source.event.kind === "run-failed" ? [source.event.failureId] : []));
  const repeated = new Map(publications.flatMap(source => source.event.kind === "repeating-failure" ? [[source.event.failureId, source.event] as const] : []));
  const groups = new Map<string, number>();
  for (const failure of [...failures.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.failureId.localeCompare(b.failureId))) {
    const shared = { runId: failure.runId, workflowId: failure.workflowId, failureId: failure.failureId, failureFingerprint: failure.fingerprint };
    const mismatch = !publishedFailed.has(failure.failureId) && (failure.code === "SUBJECT_MISMATCH" || (failure.subject?.expected !== undefined && failure.subject.observed !== undefined));
    result.push(observation(mismatch ? { kind: "subject-mismatch", ...shared } : { kind: "run-failed", ...shared, code: failure.code }, failure.failureId, failure.occurredAt));
    const fingerprint = sha256Hex(canonicalJsonStringify({ workflow: failure.workflowId, step: failure.nodeId ?? failure.taskId ?? null, code: failure.code }));
    const count = (groups.get(fingerprint) ?? 0) + 1; groups.set(fingerprint, count);
    if (count >= 3 || repeated.has(failure.failureId)) result.push(observation(repeated.get(failure.failureId) ?? { kind: "repeating-failure", ...shared, failureFingerprint: fingerprint, occurrences: count, threshold: 3 }, failure.failureId, failure.occurredAt));
    yield* yieldIfDue();
  }
}

export function* scanNotificationSources(database: AuthorityDatabase, unpublishedOnly = false,
  elapsed: Pick<Clock, "monotonicMs"> = systemClock): Generator<void, NotificationSourceRead, void> {
  let deadline = elapsed.monotonicMs() + 8;
  function* yieldIfDue() {
    if (unpublishedOnly && elapsed.monotonicMs() >= deadline) {
      yield;
      deadline = elapsed.monotonicMs() + 8;
    }
  }
  const failures = new Map<string, FailureRecord>();
  const result: NotificationObservation[] = [];
  const diagnostics: "NOTIFICATION_RECEIPT_MISSING"[] = [];
  const publications = database.authority.notificationPublications.list();
  yield* yieldIfDue();
  yield* scanRuns(database, unpublishedOnly ? 100 : 1000, yieldIfDue, { failures, result, diagnostics });
  yield* scanFailures(publications, failures, result, yieldIfDue);
  if (!unpublishedOnly) return { observations: result, diagnostics };
  const published = new Map(publications.map(record => [record.sourceId, record]));
  const observations: NotificationObservation[] = [];
  for (const item of result) {
    const prior = published.get(notificationSourceId(LOCAL_OPERATOR_ACTOR_ID, item.source.identity));
    if (prior === undefined || canonicalJsonStringify(prior.event) !== canonicalJsonStringify(item.event)) observations.push(item);
    yield* yieldIfDue();
  }
  return { observations, diagnostics };
}

export const notificationSourceScan = defineLaneRead(import.meta.url, "notification-source-scan", {
  lane: "navigation", priority: "background", source: "native", sourceProof: "per-read", args: z.strictObject({}), tables: NOTIFICATION_SOURCE_TABLES,
  chunks({ native }) {
    return scanNotificationSources(native, true);
  },
});

export function createLaneNotificationSourceReader(lanes: Pick<DashboardReadLanes, "read">, signal?: AbortSignal): () => Promise<NotificationSourceRead> {
  let diagnostics: NotificationSourceRead["diagnostics"] | undefined;
  return async () => {
    const previous = diagnostics;
    diagnostics = undefined;
    const reply = await lanes.read(notificationSourceScan, {}, { signal }).catch((error: unknown) => {
      if (signal?.aborted === true && error === signal.reason) return;
      throw error;
    });
    if (reply === undefined) return { observations: [], diagnostics: previous ?? [] };
    const { body, cached } = reply;
    if (cached && previous !== undefined) {
      diagnostics = previous;
      return { observations: [], diagnostics };
    }
    const read = NotificationSourceReadSchema.parse(JSON.parse(body));
    diagnostics = read.diagnostics;
    return read;
  };
}

const lastRead = new WeakMap<AuthorityDatabase, ReturnType<AuthorityDatabase["changes"]["capturedChangeKey"]> & {
  diagnostics: NotificationSourceRead["diagnostics"];
}>();

export function readNotificationSources(database: AuthorityDatabase): NotificationSourceRead {
  const prior = lastRead.get(database);
  const { position, read } = database.withAuthorityReadSnapshot(() => {
    const position = database.changes.capturedChangeKey();
    if (prior?.schemaCookie === position.schemaCookie && database.changes.readChangeInterval(prior.changeLogSeq, NOTIFICATION_SOURCE_TABLES).clear) {
      return { position, read: { observations: [], diagnostics: prior.diagnostics } };
    }
    const read = scanNotificationSources(database).next();
    if (!read.done) throw new Error("notification-synchronous-scan-yielded");
    return { position, read: read.value };
  });
  lastRead.set(database, { ...position, diagnostics: read.diagnostics });
  return read;
}
