import type { z } from "zod";
import type { ReviewPageSchema } from "../../models/dashboard/run-detail.js";
import { blankOperatorOcrFields, ocrSnapshotDigest, operatorOcrRecordId } from "../../models/ocr/review.js";
import type { CommandRequest, DashboardCommandRequest } from "../../rules/commands/commands.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { checkedCommandResult } from "../client/commands/shared-commands.js";
import { unslottedReads, type DashboardClient } from "../client/index.js";

type OcrRequest = Extract<CommandRequest, { family: "ocr-review" }>;
type OcrReview = NonNullable<z.infer<typeof ReviewPageSchema.shape.ocr>>;
type OcrRecord = OcrReview["revision"]["records"][number];

const same = (left: unknown, right: unknown): boolean => canonicalJsonStringify(left) === canonicalJsonStringify(right);
export const sameOcrIntent = (recorded: DashboardCommandRequest, sent: DashboardCommandRequest): boolean => same({ ...recorded, requestedAt: sent.requestedAt }, sent);

function approvalLanded(review: OcrReview, commandId: string, approved: unknown): boolean {
  const snapshot = review.approvedSnapshots.find(snapshot => snapshot.snapshotId === commandId);
  return snapshot !== undefined && same(approved, { snapshotId: snapshot.snapshotId,
    sourceRunId: snapshot.sourceRunId, revision: snapshot.revision, digest: ocrSnapshotDigest(snapshot) });
}

function addedRecordMatches({ revision: { seed } }: OcrReview, request: Extract<OcrRequest, { type: "add-ocr-record" }>, record: OcrRecord | undefined): boolean {
  const provenance = record?.provenance, { pages } = request.payload;
  return record !== undefined && provenance !== undefined && record.discarded && record.assertedEid === null
    && provenance.commandId === request.commandId && same(provenance.pages, pages)
    && record.contactAddress === undefined && same(record.fields, blankOperatorOcrFields(seed, pages, provenance.createdAt));
}

function recordLanded(review: OcrReview, request: OcrRequest): boolean {
  const recordId = request.type === "add-ocr-record" ? operatorOcrRecordId(review.revision.seed, request.commandId) : request.payload.recordId;
  const record = review.revision.records.find(record => record.recordId === recordId);
  if (request.type === "add-ocr-record") return addedRecordMatches(review, request, record);
  if (request.type !== "correct-ocr-record") return record?.discarded === (request.type === "discard-ocr-record");
  return record !== undefined && same({ recordId: record.recordId, fields: record.fields, assertedEid: record.assertedEid,
    ...(record.contactAddress === undefined ? {} : { contactAddress: record.contactAddress }),
    ...(request.payload.pages === undefined ? {} : { pages: record.provenance?.pages }) }, request.payload);
}

function revisionLanded(review: OcrReview, request: OcrRequest): boolean {
  const { revision, origin } = review.revision, next = request.target.expectedRevision + 1;
  if (revision > next) return true;
  return revision === next && origin.kind === "command" && origin.commandId === request.commandId && recordLanded(review, request);
}

export async function verifyOcrReviewEffect(client: DashboardClient, request: DashboardCommandRequest) {
  if (!(request.family === "ocr-review" || request.family === "gate" && request.type === "resolve-gate" && request.payload.ocrApproval !== undefined)) throw new Error("RUN_REVIEW_COMMAND_MISMATCH");
  const recorded = await client.ocrCommandResult(request.target.runId, request.commandId);
  if (recorded.state !== "recorded" || !sameOcrIntent(recorded.request, request)
    || checkedCommandResult(request, recorded.result).state !== "applied") return { state: "mismatch" as const, evidence: recorded };
  const section = await (unslottedReads(client) ?? client).runSection(request.target.runId, "review");
  if (section.section !== "review" || section.payload.runId !== request.target.runId || section.payload.ocr === undefined) return { state: "mismatch" as const, evidence: section };
  const page = section.payload, review = section.payload.ocr;
  const landed = request.family === "gate" ? approvalLanded(review, request.commandId, request.payload.result.value) : revisionLanded(review, request);
  return landed ? { state: "matched" as const, evidence: page } : { state: "mismatch" as const, evidence: page };
}
