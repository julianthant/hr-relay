import { currentReads, observeView, replayReads, readsChanged, type ViewReads } from "../../../storage/sqlite/read-model/recorded-reads.js";
import type { AuthorityDatabase } from "../../../storage/sqlite/authority-database.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import type { RunEvidenceReceipt } from "../../../../models/trust/evidence.js";
import type { NotificationObservation, NotificationSourceRead } from "../../notifications/observation.js";
import { notificationSourceId } from "../../notifications/inbox.js";
import type { z } from "zod";
import { NotificationTriggerEventSchema } from "../../../../rules/notifications/notification-triggers.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { ModelEntities, readModelChanges } from "../../../storage/sqlite/read-model/model-entities.js";

function observation(event: z.input<typeof NotificationTriggerEventSchema>, identity: string, occurredAt: string): NotificationObservation {
  return { event: NotificationTriggerEventSchema.parse(event), source: { identity: sha256Hex(`notification-occurrence:${event.kind}:${identity}`), occurredAt } };
}
type Candidate = { run: RunRecord; failures: readonly FailureRecord[]; receipt: RunEvidenceReceipt | undefined };
type TriggerInput = z.input<typeof NotificationTriggerEventSchema>;
type Publications = ReturnType<AuthorityDatabase["authority"]["notificationPublications"]["list"]>;

function addReceipt(result: NotificationObservation[], receipt: RunEvidenceReceipt, run: RunRecord) {
  if (
    receipt.runId !== run.envelope.runId
    || receipt.workflowId !== run.envelope.workflow
    || receipt.attempt !== run.envelope.attempt
    || receipt.traceId !== run.envelope.traceId
    || receipt.descriptorFingerprint !== run.envelope.contractFingerprint
    || receipt.configFingerprint !== run.envelope.configFingerprint
  ) throw new Error("NOTIFICATION_RECEIPT_IDENTITY_MISMATCH");
  if (run.envelope.dryRun || run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "done") return;
  const attested = receipt.actions.some(action => action.proved?.proofSource === "operator-attestation");
  const kind = attested ? "operator-confirmed"
    : receipt.result === "verified-done" && receipt.confidence === "verified" ? "verified-done" : undefined;
  if (kind === undefined) return;
  result.push(observation({ kind, runId: run.envelope.runId, workflowId: run.envelope.workflow }, receipt.receiptId, receipt.generatedAt));
}

function addRun(result: NotificationObservation[], diagnostics: "NOTIFICATION_RECEIPT_MISSING"[], { run, receipt }: Candidate) {
  if (receipt !== undefined) addReceipt(result, receipt, run);
  const state = run.lifecycle;
  if (!run.envelope.dryRun && state.state === "terminal" && state.outcome === "done" && receipt === undefined) diagnostics.push("NOTIFICATION_RECEIPT_MISSING");
  if (state.state === "parked-gate") {
    const event: TriggerInput = { kind: "gate-opened", runId: run.envelope.runId, workflowId: run.envelope.workflow, gateId: state.gateId };
    result.push(observation(event, `${run.envelope.runId}:${state.gateId}:${state.parkedAt}`, state.parkedAt));
  }
  if (state.state === "parked-write") {
    const event: TriggerInput = { kind: "write-parked", runId: run.envelope.runId, workflowId: run.envelope.workflow, writeIntentId: state.writeIntentId };
    result.push(observation(event, `${state.writeIntentId}:${String(state.intentGeneration)}:${state.parkedAt}`, state.parkedAt));
  }
}

function subjectMismatch(failure: FailureRecord) {
  return failure.code === "SUBJECT_MISMATCH" || (failure.subject?.expected !== undefined && failure.subject.observed !== undefined);
}

function addFailures(result: NotificationObservation[], failures: Map<string, FailureRecord>, publications: Publications) {
  const publishedFailed = new Set(publications.flatMap(source => source.event.kind === "run-failed" ? [source.event.failureId] : []));
  const repeated = new Map(publications.flatMap(source => source.event.kind === "repeating-failure" ? [[source.event.failureId, source.event] as const] : []));
  const groups = new Map<string, number>();
  for (const failure of [...failures.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.failureId.localeCompare(b.failureId))) {
    const shared = { runId: failure.runId, workflowId: failure.workflowId, failureId: failure.failureId, failureFingerprint: failure.fingerprint };
    const mismatch = !publishedFailed.has(failure.failureId) && subjectMismatch(failure);
    result.push(observation(mismatch ? { kind: "subject-mismatch", ...shared } : { kind: "run-failed", ...shared, code: failure.code }, failure.failureId, failure.occurredAt));
    const fingerprint = sha256Hex(canonicalJsonStringify({ workflow: failure.workflowId, step: failure.nodeId ?? failure.taskId ?? null, code: failure.code }));
    const count = (groups.get(fingerprint) ?? 0) + 1;
    groups.set(fingerprint, count);
    if (count >= 3 || repeated.has(failure.failureId)) {
      const event: TriggerInput = repeated.get(failure.failureId)
        ?? { kind: "repeating-failure", ...shared, failureFingerprint: fingerprint, occurrences: count, threshold: 3 };
      result.push(observation(event, failure.failureId, failure.occurredAt));
    }
  }
}

export function projectCandidates(rows: Iterable<Candidate>, publications: Publications, unpublishedOnly: boolean): NotificationSourceRead {
  const failures = new Map<string, FailureRecord>();
  const result: NotificationObservation[] = [];
  const diagnostics: "NOTIFICATION_RECEIPT_MISSING"[] = [];
  const consumeFailure = (failure: FailureRecord, run: RunRecord) => {
    if (failure.runId !== run.envelope.runId || failure.workflowId !== run.envelope.workflow || failure.attempt !== run.envelope.attempt || failure.traceId !== run.envelope.traceId) throw new Error("NOTIFICATION_FAILURE_IDENTITY_MISMATCH");
    const prior = failures.get(failure.failureId);
    if (prior !== undefined && canonicalJsonStringify(prior) !== canonicalJsonStringify(failure)) throw new Error("NOTIFICATION_FAILURE_SOURCE_CONFLICT");
    failures.set(failure.failureId, failure);
  };
  for (const row of rows) {
    for (const failure of row.failures) consumeFailure(failure, row.run);
    addRun(result, diagnostics, row);
  }
  addFailures(result, failures, publications);
  if (!unpublishedOnly) return { observations: result, diagnostics };
  const published = new Map(publications.map(record => [record.sourceId, record]));
  const observations: NotificationObservation[] = [];
  for (const item of result) {
    const prior = published.get(notificationSourceId(LOCAL_OPERATOR_ACTOR_ID, item.source.identity));
    if (prior === undefined || canonicalJsonStringify(prior.event) !== canonicalJsonStringify(item.event)) observations.push(item);
  }
  return { observations, diagnostics };
}

type Changes = ReturnType<typeof readModelChanges>;
type Index = {
  rows: Map<string, Candidate>;
  pending: Set<string>;
  sources?: NotificationSourceRead & { publicationSeq: number };
  reads?: ViewReads;
};
const indexes = new WeakMap<ModelEntities, Index>();
const publicationCache = new WeakMap<ModelEntities, { reads: ViewReads; value: { seq: number; records: Publications } }>();

export function prepareNotificationSources(model: ModelEntities, database: AuthorityDatabase) {
  if (publicationCache.has(model)) return;
  publicationCache.set(model, observeView({ database, history: database }, () => ({
    seq: database.changes.capturedChangeKey().changeLogSeq,
    records: database.authority.notificationPublications.list(),
  })));
}

export function updateNotificationIndex(model: ModelEntities, changes: Changes) {
  const cached = publicationCache.get(model);
  if (cached && readsChanged(cached.reads, changes)) publicationCache.delete(model);
  const index = indexes.get(model);
  if (!index?.reads || !readsChanged(index.reads, changes)) return;
  for (const key of changes.changed.keys()) index.pending.add(key);
  delete index.sources;
}

function candidateOrder(a: Candidate, b: Candidate) {
  const left = a.run.envelope, right = b.run.envelope;
  return Number(right.priority === "interactive") - Number(left.priority === "interactive")
    || Date.parse(left.enqueuedAt) - Date.parse(right.enqueuedAt) || left.runId.localeCompare(right.runId);
}

function needsCandidate({ run, failures, receipts }: NonNullable<ReturnType<ModelEntities["runs"]["get"]>>) {
  const state = run.lifecycle;
  return failures.length > 0 || receipts.length > 0 || state.state === "parked-gate" || state.state === "parked-write"
    || (!run.envelope.dryRun && state.state === "terminal" && state.outcome === "done");
}

export function notificationCandidates(model: ModelEntities, database: AuthorityDatabase) {
  const index: Index = indexes.get(model) ?? { rows: new Map(), pending: new Set(model.runs.keys()) };
  indexes.set(model, index);
  if (index.reads) replayReads(index.reads);
  if (index.sources !== undefined) return index.sources;
  index.reads = currentReads();
  const receiptIds = [...index.pending].filter(id => (model.runs.get(id)?.receipts.length ?? 0) > 0);
  const receipts = receiptIds.length === 0 ? undefined : database.authority.evidenceReceipts.findByRuns(receiptIds);
  for (const id of index.pending) {
    const entity = model.runs.get(id);
    if (entity === undefined || !needsCandidate(entity)) index.rows.delete(id);
    else index.rows.set(id, { run: entity.run, failures: entity.failures, receipt: receipts?.get(id) });
  }
  index.pending.clear();
  const cached = publicationCache.get(model);
  if (!cached) throw new Error("notification-publications-unavailable");
  replayReads(cached.reads);
  const publications = cached.value;
  const candidates = projectCandidates([...index.rows.values()].sort(candidateOrder), publications.records, true);
  index.sources = { ...candidates, publicationSeq: publications.seq };
  return index.sources;
}

export function notificationCandidateCount(model: ModelEntities) {
  const index = indexes.get(model);
  if (index?.sources === undefined) throw new Error("notification-candidates-unavailable");
  return index.rows.size;
}
