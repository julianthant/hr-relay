import { OcrReviewRevisionSchema, operatorOcrRecordId, blankOperatorOcrFields, retainedBlankOperatorFields, validateOcrCorrection, type OcrReviewRevision } from "../../../models/ocr/review.js";
import type { CommandRequest } from "../../../rules/commands/commands.js";
import { IsoInstantSchema } from "../../../rules/identity/ids.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";

export function reviseOcrReview(current: OcrReviewRevision,
  request: Extract<CommandRequest, { family: "ocr-review" }>, createdAt: string): OcrReviewRevision {
  return applyOcrReviewCommand(current, request, createdAt);
}

export function applyOcrReviewCommand(current: OcrReviewRevision, request: Extract<CommandRequest, { family: "ocr-review" }>,
  createdAt: string, retained?: OcrReviewRevision): OcrReviewRevision {
  if (request.target.runId !== current.sourceRunId || request.target.expectedRevision !== current.revision
    || request.requestedBy !== "local-operator" || request.source !== "dashboard"
    || request.type !== "add-ocr-record" && !current.records.some(record => record.recordId === request.payload.recordId)) throw new OcrReviewRefusedError();
  let records: OcrReviewRevision["records"];
  if (request.type === "add-ocr-record") {
    try {
      const fields = retained === undefined ? blankOperatorOcrFields(current.seed, request.payload.pages, createdAt)
        : retainedBlankOperatorFields(current.seed.review.formType, retained.records[current.records.length].fields);
      records = [...current.records, { recordId: operatorOcrRecordId(current.seed, request.commandId),
        fields, assertedEid: null, discarded: true,
        provenance: { kind: "operator-added", commandId: request.commandId, createdAt: IsoInstantSchema.parse(createdAt), pages: request.payload.pages } }];
    } catch { throw new OcrReviewRefusedError(); }
  } else records = current.records.map(record => {
    if (record.recordId !== request.payload.recordId) return record;
    if (request.type !== "correct-ocr-record") {
      if (retained === undefined && request.type === "restore-ocr-record") assertOcrSelectionCurrent(current.seed, [record]);
      return { ...record, discarded: request.type === "discard-ocr-record" };
    }
    const { contactAddress: _priorAddress, ...prior } = record;
    const { pages, ...correction } = request.payload;
    if (pages !== undefined && record.provenance === undefined) throw new OcrReviewRefusedError();
    const corrected = { ...prior, ...correction, ...(record.provenance === undefined ? {} : {
      provenance: { ...record.provenance, pages: pages ?? record.provenance.pages } }) };
    if (retained === undefined) {
      try { validateOcrCorrection(current.seed, corrected); } catch (cause) { throw new OcrReviewRefusedError({ cause }); }
    }
    return corrected;
  });
  try {
    return OcrReviewRevisionSchema.parse({ ...current, id: `${current.sourceRunId}#${current.revision + 1}`,
      revision: current.revision + 1, origin: { kind: "command", commandId: request.commandId }, createdAt, records });
  } catch { throw new OcrReviewRefusedError(); }
}

export function assertOcrSelectionCurrent(seed: OcrReviewRevision["seed"], records: OcrReviewRevision["records"]): void {
  try {
    for (const record of records) validateOcrCorrection(seed, record);
  } catch (cause) { throw new OcrReviewRefusedError({ cause }); }
}
