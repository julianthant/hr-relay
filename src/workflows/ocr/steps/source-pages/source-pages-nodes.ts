import { ExtractPdfPages } from "../../../../models/processing/extraction/extract-pdf-pages.js";
import { OCR_PAGE_WORKFLOW_ID, OcrPageWorkflowInputSchema } from "../../../../models/workflows/ocr-page/input.js";
import { OcrInputSchema } from "../../../../models/workflows/ocr/input.js";
import { ocrPersonLookupRequests, ocrSignerLookupRequests } from "../../../../models/workflows/ocr/lookup.js";
import { I9SignerOutputSchema } from "../../../../models/systems/i9/read-section2-signer.js";
import { I9LookupWorkflowInputSchema } from "../../../../models/workflows/i9-lookup/input.js";
import { OcrPageReadingSchema } from "../../../../models/workflows/ocr/page-accounting.js";
import { ReadOcrResult } from "../../../../models/workflows/ocr/read-result.js";
import { ReadOcrReviewSeed } from "../../../../models/workflows/ocr/read-review-seed.js";
import { ReadOcrSourcePages, ocrPageWorkInputs } from "../../../../models/workflows/ocr/read-source-pages.js";
import { buildOcrSourceManifest } from "../../../../models/workflows/ocr/source-manifest.js";
import { OcrApprovalReferenceSchema } from "../../../../models/workflows/ocr/result.js";
import { PersonLookupInput } from "../../../../models/workflows/person-lookup/input.js";
import { PersonLookupResultSchema } from "../../../../models/workflows/person-lookup/result.js";
import { WorkflowIdSchema } from "../../../../rules/identity/ids.js";
import { chooseOcrRoster } from "../../../../rules/spreadsheets/ocr-roster.js";
import type { WorkflowAuthor } from "../../../../workflow-kit/workflow-definition.js";
import { SOURCE_COUNT } from "./source-pages-manual.js";
import { OCR_SOURCE_PAGES_STEP } from "./source-pages-review.js";
import { buildRosterChoice } from "../../../../workflow-kit/approved-ocr-records.js";
import { reviewSeed } from "./source-pages-roster.js";

type OcrAuthor = WorkflowAuthor<typeof OcrInputSchema>;
type SourcePageNodes = ReturnType<typeof buildSourcePages>;
type ReadPageNodes = ReturnType<typeof buildPageNodes>;
type LookupNodes = ReturnType<typeof buildLookupNodes>;

const childPolicy = Object.freeze({
  onChildFailed: "allow-partial", cascadeCancel: "cascade",
  afterChildRetry: "resume-parent", visibility: "inline"
} as const);

export function buildSourcePages({ gate, group, task, result }: OcrAuthor) {
  const { choice, bound: rosterChoice } = buildRosterChoice<typeof OcrInputSchema>({ gate, task });
  const rendered = task({ id: "render-pages", contract: ExtractPdfPages, replay: "checkpoint" }, [], ({ input }) => ({ document: input.document }));
  const source = task({ id: "read-source-pages", contract: ReadOcrSourcePages, replay: "checkpoint" }, [rendered],
    ({ input, outputs }) => ({ request: input, rendered: outputs["render-pages"] }));
  return {
    rendered, source, rosterChoice, steps: [[group(OCR_SOURCE_PAGES_STEP, { manual: SOURCE_COUNT }), [choice, rosterChoice, rendered, source]]] as const,
    result: result(ReadOcrSourcePages.output, [source], ({ outputs }) => ReadOcrSourcePages.output.parse(outputs["read-source-pages"]))
  };
}

export function buildPageNodes({ task, delegate }: OcrAuthor, { rendered, source, rosterChoice }: SourcePageNodes) {
  const pages = delegate({
    id: "read-pages", label: "Read every original page",
    target: { id: WorkflowIdSchema.parse(OCR_PAGE_WORKFLOW_ID), input: OcrPageWorkflowInputSchema, result: OcrPageReadingSchema },
    edgeId: "ocr-pages", cardinality: "many", await: "terminal", join: "all-settled",
    policy: { ...childPolicy, visibility: "hidden-unless-failed" }
  }, [rendered, source, rosterChoice], {
    bind: ({ input, outputs }) => {
      const work = ocrPageWorkInputs(input, outputs["render-pages"]);
      if (work.manifest.fingerprint !== outputs["read-source-pages"].manifest.fingerprint) throw new Error("OCR source pages changed after they were bound.");
      return work.pages;
    },
    deriveChildItemId: (_input, context) => context.canonicalItemId,
  });
  const review = task({ id: "build-review", contract: ReadOcrReviewSeed, replay: "always-rerun" }, [rendered, source, pages, rosterChoice],
    ({ input, outputs }) => ({
      ...(input.sourceRunId === undefined ? {} : { sourceRunId: input.sourceRunId }), roster: chooseOcrRoster(input, outputs["read-roster-choice"].choice ?? undefined), formType: input.formType,
      ...(input.extractWithOcr === undefined ? {} : { extractWithOcr: input.extractWithOcr }),
      manifest: buildOcrSourceManifest(input.document, outputs["render-pages"]), readingId: input.readingId, outcomes: [...outputs["read-pages"]]
    }));
  return { pages, review };
}

export function buildLookupNodes({ delegate }: OcrAuthor, { rosterChoice }: SourcePageNodes, { pages, review }: ReadPageNodes) {
  const identities = delegate({
    id: "lookup-identities", label: "Verify proposed identities",
    target: { id: WorkflowIdSchema.parse("person-lookup"), input: PersonLookupInput, result: PersonLookupResultSchema },
    edgeId: "ocr-identities", cardinality: "many", await: "terminal", join: "all-settled", policy: childPolicy
  }, [review, pages, rosterChoice], {
    bind: ({ input, outputs }) => ocrPersonLookupRequests(reviewSeed(input, outputs)).map(request => request.input),
    sourceRecordIds: ({ input, outputs }) => ocrPersonLookupRequests(reviewSeed(input, outputs)).map(request => request.recordIds),
    deriveChildItemId: (_input, context) => context.canonicalItemId,
  });
  const signers = delegate({
    id: "lookup-signers", label: "Look up official signers",
    target: { id: WorkflowIdSchema.parse("i9-lookup"), input: I9LookupWorkflowInputSchema, result: I9SignerOutputSchema },
    edgeId: "ocr-signers", cardinality: "many", await: "terminal", join: "all-settled", policy: childPolicy
  }, [review, pages, rosterChoice], {
    bind: ({ input, outputs }) => ocrSignerLookupRequests(reviewSeed(input, outputs)).map(request => request.input),
    sourceRecordIds: ({ input, outputs }) => ocrSignerLookupRequests(reviewSeed(input, outputs)).map(request => request.recordIds),
    deriveChildItemId: (_input, context) => context.canonicalItemId,
  });
  return { identities, signers };
}

export function buildCompletionNodes({ task, gate }: OcrAuthor, { rosterChoice }: SourcePageNodes, { pages, review }: ReadPageNodes, { identities, signers }: LookupNodes) {
  const completed = task({ id: "read-result", contract: ReadOcrResult, replay: "always-rerun" }, [review, pages, identities, signers, rosterChoice],
    ({ input, outputs }) => ({ review: reviewSeed(input, outputs), outcomes: [...outputs["lookup-identities"], ...outputs["lookup-signers"]] }));
  const approval = gate({ id: "approve-records", label: "Approve selected records", resolvedBy: "operator",
    result: OcrApprovalReferenceSchema, when: { kind: "equals", of: { from: "input", path: "approval" }, value: "release" } }, [completed]);
  return { completed, approval };
}
