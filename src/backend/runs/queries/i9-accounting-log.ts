import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import type { DataObservationOrigin } from "../../../models/events/data-observation-origin.js";
import type { ObservedDataPointWire, SpanEventWire } from "../../../models/events/span-wire.js";
import type { RunRecord } from "../../../models/run/record.js";
import { delegationEvidenceOutput } from "../../../models/run/result.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { ReadApprovedOcrRecords } from "../../../models/processing/ocr/read-approved-records.js";
import { ReadI9CheckAccounting } from "../../../models/workflows/i9-check-start/read-accounting.js";
import { I9CheckStartCanonicalInput, i9CheckStartMatchKey } from "../../../models/workflows/i9-check/start.js";
import { compactOcrResult, OcrWorkflowResultSchema } from "../../../models/workflows/ocr/result.js";
import { compactOcrReviewSeed } from "../../../models/workflows/ocr/review-seed.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { descriptorRuntimeNodes } from "../../../workflow-kit/workflow.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { readDelegationEvidence } from "../../storage/sqlite/delegation-authority.js";
import { requireCurrentOcrApproval } from "../lifecycle/ocr-review-authority.js";
import { matchesCompactSeed } from "../lifecycle/ocr-review-checkpoints.js";
import type { RunDetailQueryDeps } from "./run-detail-types.js";
import type { RunLogScanEntry } from "./run-logs.js";

type Observation = Extract<SpanEventWire, { t: "data.observed" }>;
type Canonical = NonNullable<RunDetailQueryDeps["canonical"]>;
type Accounting = ReturnType<typeof ReadI9CheckAccounting.output.parse>;
type HeldPage = Accounting["heldPages"][number];
type Member = Accounting["people"][number];
type Document = ReturnType<typeof I9CheckStartCanonicalInput.parse>["documents"][number];
type ApprovedSource = ReturnType<typeof requireCurrentOcrApproval>;

const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
const summaryKeys = ["state", "verifiedCount", "refusedCount"] as const;
const accountingHash = deriveSchemaHash(ReadI9CheckAccounting.output, "output");
const holdLabels = {
  "unresolved-identity": "Unresolved identity", "incomplete-section": "Incomplete section",
  failed: "Page read failed", cancelled: "Page read cancelled", blocked: "Page read blocked",
  missing: "Page reading missing", ignored: "Outside the I-9 check",
} as const;
const refusalLabels = {
  failed: "Check failed", cancelled: "Check cancelled", blocked: "Check blocked",
  ambiguous: "Ambiguous UCPath match", "not-found": "No UCPath match", "identity-conflict": "Conflicting UCPath identity",
} satisfies Record<Extract<Member, { state: "refused" }>["outcome"], string>;

export function isI9AccountingObservation(entry: Extract<RunLogScanEntry, { kind: "observed" }>) {
  return !entry.historical && !entry.producer.presentationUnavailable
    && entry.event.nodeId === "read-accounting" && entry.event.taskId === ReadI9CheckAccounting.id;
}

function publishedFor(repositories: AuthorityRepositories, checkpoint: RunCheckpointRecord, event: Observation) {
  const publication = repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint)), event.runId);
  return publication?.payload.kind === "checkpoint-recorded" && publication.scope.kind === "run"
    && publication.scope.runId === event.runId && publication.workflow === event.workflow && publication.occurredAt === checkpoint.writtenAt
    && publication.payload.runId === event.runId && publication.payload.workflow === event.workflow
    && publication.payload.attempt === event.attempt && publication.payload.claimGeneration === checkpoint.claimGeneration
    && same(publication.payload.checkpoint, timelineCheckpointReference(checkpoint));
}

function matchesOrigin(origin: DataObservationOrigin | undefined, event: Observation, key: typeof summaryKeys[number]) {
  return origin !== undefined && origin.runId === event.runId && origin.attempt === event.attempt && origin.spanPath === event.spanPath
    && origin.nodeId === event.nodeId && origin.taskId === event.taskId && origin.field === key && origin.path.length === 0;
}

function matchesObservation(checkpoint: RunCheckpointRecord, event: Observation, output: Accounting) {
  return summaryKeys.every(key => {
    const origin = checkpoint.observationOrigins?.find(entry => entry.path.length === 1 && entry.path[0] === key)?.origin;
    const points = event.points.filter(point => point.direction === "read" && point.field === key);
    const value = points[0]?.values[0];
    return matchesOrigin(origin, event, key) && points.length === 1 && points[0]?.values.length === 1 && value?.key === key && value.state === "allowed"
      && value.classification === "safe-diagnostic" && value.transform === "allow" && value.value === output[key];
  });
}

function readAccounting(repositories: AuthorityRepositories, run: RunRecord, event: Observation, batchKey: string) {
  const { envelope } = run;
  const rows = repositories.runCheckpoints.listByAttempt(envelope.workflow, envelope.itemId, event.nodeId, event.attempt)
    .filter(row => row.runId === event.runId && row.workflowId === event.workflow && row.itemId === envelope.itemId
      && row.nodeId === event.nodeId && row.attempt === event.attempt && row.assertion === undefined
      && row.descriptorVersion === envelope.descriptorVersion && row.contractFingerprint === envelope.contractFingerprint
      && row.implFingerprint === taskImplFingerprint(ReadI9CheckAccounting) && row.output.schemaHash === accountingHash);
  const matching = rows.flatMap(row => {
    const parsed = ReadI9CheckAccounting.output.safeParse(row.output.value);
    return parsed.success && parsed.data.batchKey === batchKey && matchesObservation(row, event, parsed.data)
      && publishedFor(repositories, row, event) ? [parsed.data] : [];
  });
  return matching.length === 1 ? matching[0] : undefined;
}

function approvedSources(canonical: Canonical, run: RunRecord) {
  const { database: { authority: repositories }, reader, descriptors } = canonical;
  const evidence = readDelegationEvidence(repositories, run.envelope.runId, "read-documents");
  const { outcomes } = ReadApprovedOcrRecords.input.parse({
    delegationNodeId: "read-documents", outcomes: delegationEvidenceOutput(evidence, OcrWorkflowResultSchema),
  });
  const sources = new Map<string, ApprovedSource>();
  for (const outcome of outcomes) {
    if (outcome.state !== "done" || outcome.output.approvedSnapshot?.sourceRunId !== outcome.runId) continue;
    try {
      const approved = requireCurrentOcrApproval(repositories, reader, outcome.output.approvedSnapshot, id => descriptors.resolve(id));
      if (same(outcome.output.review, compactOcrReviewSeed(approved.revision.seed.review))
        && matchesCompactSeed(repositories, approved.run, approved.revision, compactOcrResult(approved.revision.seed))) {
        sources.set(outcome.runId, approved);
      }
    } catch (cause) {
      if (!(cause instanceof OcrReviewRefusedError)) throw cause;
    }
  }
  return sources;
}

function matchesPageEvidence(source: HeldPage["source"], review: ApprovedSource["revision"]["seed"]["review"]) {
  const { accounting, pages } = review;
  return accounting.manifest.document.id === source.documentId && accounting.manifest.document.sha256 === source.documentSha256
    && accounting.readingId === source.readingId && pages[source.sourcePage - 1]?.disposition === source.disposition;
}

function authenticatedPageKind(source: HeldPage["source"], approved: ApprovedSource | undefined) {
  if (approved === undefined || source.snapshotId !== approved.snapshot.snapshotId || source.revision !== approved.snapshot.revision
    || source.reviewDigest !== approved.snapshot.reviewDigest || source.child?.state !== "done") return undefined;
  const review = approved.revision.seed.review;
  if (!matchesPageEvidence(source, review)) return undefined;
  const outcome = review.accounting.outcomes[source.sourcePage - 1];
  if (outcome?.state !== "done" || outcome.runId !== source.child.runId || outcome.itemId !== source.child.itemId
    || outcome.output.extractionId !== source.child.extractionId || outcome.output.extraction.sourcePage !== source.sourcePage) return undefined;
  return outcome.output.extraction.pageKind;
}

function sectionFor(source: HeldPage["source"], approved: ApprovedSource | undefined) {
  const kind = authenticatedPageKind(source, approved);
  if (source.pageKind !== null && source.pageKind !== kind) return "Unknown";
  if (kind === "i9-section1") return "Section 1";
  if (kind === "i9-section2") return "Section 2";
  return "Unknown";
}

function hasUnverifiedMember(output: Accounting) {
  return output.people.some(member => member.state === "verified" &&
    (member.result.identity.status !== "found" || member.result.identity.eid !== member.eid
      || member.result.row.ucpathEmplId !== member.eid || member.result.row.foundInUcpath !== "Yes"));
}

function displayAccounting(canonical: Canonical, run: RunRecord, event: Observation) {
  const descriptor = canonical.descriptors.resolve(run.envelope.workflow);
  if (descriptor?.version !== run.envelope.descriptorVersion || descriptor.contractFingerprint !== run.envelope.contractFingerprint
    || !descriptorRuntimeNodes(descriptor).some(node => node.id === event.nodeId && node.kind === "task" && node.uses.id === event.taskId)) return undefined;
  if (run.input.parsed.schemaHash !== deriveSchemaHash(descriptor.canonicalInput, "output")) return undefined;
  const input = I9CheckStartCanonicalInput.safeParse(run.input.parsed.value);
  if (!input.success) return undefined;
  const output = readAccounting(canonical.database.authority, run, event, i9CheckStartMatchKey(input.data));
  if (output === undefined || hasUnverifiedMember(output)) return undefined;
  const sources = output.heldPages.length === 0 && output.people.length === 0
    ? new Map<string, ApprovedSource>() : approvedSources(canonical, run);
  return { output, documents: input.data.documents, sources };
}

function documentIndex(source: HeldPage["source"], documents: readonly Document[]) {
  return documents.findIndex(entry => entry.document.id === source.documentId
    && entry.document.sha256 === source.documentSha256 && entry.readingId === source.readingId);
}

function memberPageReference(member: Member, source: Member["sources"][number], documents: readonly Document[],
  sources: ReadonlyMap<string, ApprovedSource>) {
  const index = documentIndex(source, documents), approved = sources.get(source.ocrRunId);
  const section = sectionFor(source, approved);
  const record = approved?.snapshot.records.find(entry => entry.recordId === source.recordId && entry.assertedEid === member.eid);
  const original = approved?.revision.seed.review.records.find(entry => entry.recordId === source.recordId);
  const belongs = record !== undefined && (record.provenance === undefined ? original?.sourcePage === source.sourcePage
    : record.provenance.pages.some(page => page.sourcePage === source.sourcePage));
  return index < 0 || section === "Unknown" || !belongs ? "Source page unavailable"
    : `Document ${index + 1}, page ${source.sourcePage} (${section})`;
}

function memberFields(member: Member, index: number, documents: readonly Document[], sources: ReadonlyMap<string, ApprovedSource>) {
  const outcome = member.state === "verified" ? "Verified" : `Refused (${refusalLabels[member.outcome]})`;
  const references = member.sources.map(source => memberPageReference(member, source, documents, sources));
  return display("i9MemberAccounting", `Member ${index + 1}`, [outcome, ...references].join(" · "));
}

function heldPageFields(page: HeldPage, documents: readonly Document[], sources: ReadonlyMap<string, ApprovedSource>) {
  const { source } = page;
  const index = documentIndex(source, documents);
  return [
    display("i9DocumentOrdinal", "Document", index < 0 ? "Unknown" : index + 1),
    display("i9PageOrdinal", "Page", source.sourcePage),
    display("i9Section", "Section", index < 0 ? "Unknown" : sectionFor(source, sources.get(source.ocrRunId))),
    display("i9HoldReason", "Page accounting", page.reason === "missing-roster-row" ? "Missing roster row" : holdLabels[page.state]),
  ];
}

type DisplayFields = {
  i9Batch: "Complete" | "Partial" | "Unknown";
  i9VerifiedCount: number;
  i9RefusedCount: number;
  i9MemberAccounting: string;
  i9DocumentOrdinal: number | "Unknown";
  i9PageOrdinal: number;
  i9Section: ReturnType<typeof sectionFor>;
  i9HoldReason: (typeof holdLabels)[keyof typeof holdLabels] | "Missing roster row";
};

function display<Key extends keyof DisplayFields>(field: Key, label: string, value: DisplayFields[Key]) {
  const point: ObservedDataPointWire = { direction: "read", field,
    values: [{ key: field, value, state: "allowed", classification: "safe-diagnostic", transform: "allow" }] };
  return { direction: "read" as const, label, value: String(value), point };
}

export function i9AccountingLogFields(canonical: RunDetailQueryDeps["canonical"], run: RunRecord, event: Observation) {
  const accounting = canonical === undefined ? undefined
    : canonical.database.withAuthorityReadSnapshot(() => displayAccounting(canonical, run, event));
  if (accounting === undefined) return [display("i9Batch", "I-9 batch accounting", "Unknown")];
  const { output, documents, sources } = accounting;
  return [
    display("i9Batch", "I-9 batch accounting", output.state === "partial" ? "Partial" : "Complete"),
    display("i9VerifiedCount", "Verified members", output.verifiedCount),
    display("i9RefusedCount", "Refused members", output.refusedCount),
    ...output.people.map((member, index) => memberFields(member, index, documents, sources)),
    ...output.heldPages.flatMap(page => heldPageFields(page, documents, sources)),
  ];
}
