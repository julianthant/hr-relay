import type { z } from "zod";
import { OcrInputSchema } from "../../../../models/workflows/ocr/input.js";
import { OcrWorkflowResultSchema } from "../../../../models/workflows/ocr/result.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { sha256Hex } from "../../../../rules/validation/sha256.js";
import type { WorkflowAuthor, WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep, inheritStepProof } from "../../../../workflow-kit/workflow-definition.js";
import { MANUAL_PAGE_READINGS, UNGROUPED_RECORDS, UNVERIFIED_IDENTITIES, UNVERIFIED_SIGNERS, WITHHOLD_RELEASE } from "./source-pages-manual.js";
import { buildCompletionNodes, buildLookupNodes, buildPageNodes, buildSourcePages } from "./source-pages-nodes.js";
import { APPROVAL_GROUP, IDENTITY_LOOKUPS_GROUP, OCR_SOURCE_PAGES_STEP, PAGE_READINGS_GROUP, REVIEW_RECORDS_GROUP, SIGNER_LOOKUPS_GROUP } from "./source-pages-review.js";

export { buildRosterChoice } from "./source-pages-roster.js";
export { approvedRecordHasEid, buildApprovedOcrRecords } from "./source-pages-approved.js";

export function buildOcr(author: WorkflowAuthor<typeof OcrInputSchema>) {
  const { group, result } = author;
  const sourcePages = buildSourcePages(author);
  const pageNodes = buildPageNodes(author, sourcePages);
  const { pages, review } = pageNodes;
  const lookups = buildLookupNodes(author, sourcePages, pageNodes);
  const { identities, signers } = lookups;
  const { completed, approval } = buildCompletionNodes(author, sourcePages, pageNodes, lookups);
  return {
    steps: [
      ...sourcePages.steps,
      [group(PAGE_READINGS_GROUP, { manual: MANUAL_PAGE_READINGS }), [pages]],
      [group(REVIEW_RECORDS_GROUP, { manual: UNGROUPED_RECORDS }), [review]],
      [group(IDENTITY_LOOKUPS_GROUP, { manual: UNVERIFIED_IDENTITIES }), [identities]],
      [group(SIGNER_LOOKUPS_GROUP, { manual: UNVERIFIED_SIGNERS }), [signers, completed]],
      [group(APPROVAL_GROUP, { manual: WITHHOLD_RELEASE }), [approval]],
    ] as const, result: result(OcrWorkflowResultSchema, [completed, approval, review], ({ outputs }): z.input<typeof OcrWorkflowResultSchema> => {
      const readResult = outputs["read-result"], seed = outputs["build-review"];
      if (readResult === undefined) return { review: { state: "omitted", step: seed === undefined ? "review-records" : "signer-lookups" },
        identities: [], approvedSnapshot: null };
      if (seed === undefined || sha256Hex(canonicalJsonStringify(seed)) !== readResult.review.digest) {
        throw new Error("OCR result does not match its review checkpoint.");
      }
      return { review: seed, identities: readResult.identities, approvedSnapshot: outputs["approve-records"] ?? null };
    })
  };
}

export const ocrSourcePagesDefinition = defineStep({
  group: OCR_SOURCE_PAGES_STEP, build: buildOcr,
  proof: {
    id: "ocr-source-pages", order: 19,
    build: (parent: WorkflowDefinition<typeof OcrInputSchema>) => ({
      ...inheritStepProof(parent),
      code: "os", label: "OCR source pages", summary: "Proves complete source-page rendering and manual source bindings.", steps: buildSourcePages,
    }),
  },
});
