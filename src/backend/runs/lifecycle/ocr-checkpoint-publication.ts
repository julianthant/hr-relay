import type { RunRecordService } from "./run-record-service.js";
import { runClaim, type RunRecord } from "../../../models/run/record.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { OcrPageWorkflowInputSchema } from "../../../models/workflows/ocr-page/input.js";
import { OcrInputSchema } from "../../../models/workflows/ocr/input.js";
import { OcrPageReadingSchema } from "../../../models/workflows/ocr/page-accounting.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { authenticateRootRun } from "../../storage/sqlite/delegation-root-authority.js";
import { AdmittedExtractionSchema } from "../../../models/ocr/extraction.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { ExtractFormPage } from "../../../models/processing/ocr/extract-form-page.js";
import { ReadManualOcrReading } from "../../../models/workflows/ocr-page/read-manual-reading.js";
import { ReadOcrPageReading } from "../../../models/workflows/ocr-page/read-page-reading.js";
import { ReadOcrResult } from "../../../models/workflows/ocr/read-result.js";
import { ReadOcrSourcePages, ocrPageWorkInputs } from "../../../models/workflows/ocr/read-source-pages.js";
import { ExtractPdfPages, ExtractPdfPagesOutputSchema } from "../../../models/processing/extraction/extract-pdf-pages.js";
import { publishOcrReview, authenticateOcrOperator } from "./ocr-review-authority.js";
import { TaskError } from "../../../workflow-kit/errors.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";

export class OcrPublicationRefusedError extends Error {
  readonly code = "OCR_PUBLICATION_REFUSED";
  constructor(detail?: string) {
    super(detail === undefined ? "OCR_PUBLICATION_REFUSED" : `OCR_PUBLICATION_REFUSED: ${detail}`);
    this.name = "OcrPublicationRefusedError";
  }
}

function same(left: unknown, right: unknown): boolean {
  return canonicalJsonStringify(left) === canonicalJsonStringify(right);
}

function boundOcrPages(repositories: AuthorityRepositories, parent: RunRecord, request: Parameters<typeof ocrPageWorkInputs>[0], resolve?: ResolveDescriptor) {
  const latest = (nodeId: string) => repositories.runCheckpoints.listByAttempt(parent.envelope.workflow, parent.envelope.itemId,
    nodeId, parent.envelope.attempt).filter(row => row.runId === parent.envelope.runId).at(-1);
  const rendered = latest("render-pages"), source = latest("read-source-pages");
  if (rendered === undefined || source === undefined
    || rendered.contractFingerprint !== parent.envelope.contractFingerprint || source.contractFingerprint !== parent.envelope.contractFingerprint
    || rendered.output.schemaHash !== deriveSchemaHash(ExtractPdfPagesOutputSchema, "output")
    || source.output.schemaHash !== deriveSchemaHash(ReadOcrSourcePages.output, "output")
    || resolve !== undefined && (rendered.implFingerprint !== declaredImplFingerprint(resolve, parent, "render-pages", ExtractPdfPages)
      || source.implFingerprint !== declaredImplFingerprint(resolve, parent, "read-source-pages", ReadOcrSourcePages))) throw new OcrPublicationRefusedError();
  let work;
  try { work = ocrPageWorkInputs(request, ExtractPdfPagesOutputSchema.parse(rendered.output.value)); } catch { throw new OcrPublicationRefusedError(); }
  if (work.manifest.fingerprint !== ReadOcrSourcePages.output.parse(source.output.value).manifest.fingerprint) throw new OcrPublicationRefusedError();
  return work.pages;
}

export function admitOcrRunResources(repositories: AuthorityRepositories, reader: Pick<RunRecordService, "read">, captured: RunRecord): void {
  if (!["ocr", "ocr-page"].includes(captured.envelope.workflow)) return;
  const existence = reader.read(captured.envelope.runId);
  if (existence.state !== "present" || existence.disposition !== "live"
    || !same(existence.run.envelope, captured.envelope) || !same(existence.run.input, captured.input)
    || existence.run.claimGeneration !== captured.claimGeneration || existence.run.cancelRequested === true) throw new OcrPublicationRefusedError();
  const run = existence.run, actor = authenticateOcrOperator(repositories, reader, run);
  const parent = run.envelope.workflow === "ocr" ? existence
    : run.envelope.parent === undefined ? undefined : reader.read(run.envelope.parent.runId);
  if (parent?.state !== "present" || parent.disposition !== "live" || parent.run.envelope.workflow !== "ocr") throw new OcrPublicationRefusedError();
  assertPageResources(repositories, run, parent.run, actor);
}

function assertPageResources(repositories: AuthorityRepositories, run: RunRecord, parent: RunRecord, actor: string) {
  const request = OcrInputSchema.parse(parent.input.parsed.value);
  const upload = repositories.ocrReviews.source(request.document.id);
  if (upload === undefined || !same(upload.artifact, request.document) || upload.uploadedBy !== actor
    || request.sourceRunId !== undefined && request.sourceRunId !== parent.envelope.runId
    || request.reading.kind === "manual" && request.reading.actorId !== actor) throw new OcrPublicationRefusedError();
  if (run.envelope.workflow === "ocr-page") {
    const page = OcrPageWorkflowInputSchema.parse(run.input.parsed.value);
    if (boundOcrPages(repositories, parent, request).filter(entry => same(entry, page)).length !== 1
      || page.reading.kind !== request.reading.kind || page.reading.kind === "manual" && page.reading.actorId !== actor) throw new OcrPublicationRefusedError();
  }
}

type ResolveDescriptor = (workflowId: string) => AnyWorkflowDescriptor | undefined;

function declaredImplFingerprint(resolve: ResolveDescriptor, run: RunRecord, nodeId: string, trusted: Readonly<{ id: string }>) {
  const descriptor = resolve(run.envelope.workflow);
  if (descriptor === undefined || descriptor.contractFingerprint !== run.envelope.contractFingerprint) throw new OcrPublicationRefusedError();
  const node = descriptorRuntimeNodes(descriptor).find(entry => String(entry.id) === nodeId);
  if (node?.kind !== "task" || String(node.uses.id) !== String(trusted.id)) throw new OcrPublicationRefusedError();
  return taskImplFingerprint(node.uses);
}

type Reader = Pick<RunRecordService, "read">;
type Publication = { schemaHash: string; implFingerprint: string };

function liveRun(reader: Reader, runId: string) {
  const existence = reader.read(runId);
  if (existence.state !== "present" || existence.disposition !== "live") throw new OcrPublicationRefusedError();
  return existence.run;
}

function publicationRun(repositories: AuthorityRepositories, reader: Reader, captured: RunRecord, checkpoint: RunCheckpointRecord) {
  const run = liveRun(reader, captured.envelope.runId), claim = runClaim(run), capturedClaim = runClaim(captured);
  admitOcrRunResources(repositories, reader, captured);
  const stored = repositories.runCheckpoints.get({ workflowId: checkpoint.workflowId, itemId: checkpoint.itemId,
    nodeId: checkpoint.nodeId, attempt: checkpoint.attempt, claimGeneration: checkpoint.claimGeneration });
  if (claim === undefined || capturedClaim === undefined || claim.workerId !== capturedClaim.workerId
    || claim.claimGeneration !== capturedClaim.claimGeneration
    || run.lifecycle.state !== "running" || run.cancelRequested === true
    || !same(run.envelope, captured.envelope) || !same(run.input, captured.input)) throw new OcrPublicationRefusedError();
  return { run, stored };
}

function assertStoredCheckpoint(run: RunRecord, stored: RunCheckpointRecord | undefined, checkpoint: RunCheckpointRecord, binding: { publication: Publication; captured: RunRecord }) {
  const { publication, captured } = binding;
  if (checkpoint.runId !== run.envelope.runId || checkpoint.workflowId !== run.envelope.workflow
  || checkpoint.itemId !== run.envelope.itemId || checkpoint.attempt !== run.envelope.attempt
  || Number(checkpoint.claimGeneration) !== Number(run.claimGeneration) || run.claimGeneration !== captured.claimGeneration
  || checkpoint.descriptorVersion !== run.envelope.descriptorVersion
  || checkpoint.contractFingerprint !== run.envelope.contractFingerprint || stored === undefined || !same(stored, checkpoint)
  || checkpoint.output.schemaHash !== publication.schemaHash
  || checkpoint.implFingerprint !== publication.implFingerprint) throw new OcrPublicationRefusedError();
}

function pageActor(repositories: AuthorityRepositories, run: RunRecord, parent: RunRecord, reader: Reader) {
  let root = parent;
  const ancestors = new Set<string>();
  while (root.envelope.parent !== undefined) {
    if (ancestors.size >= 16 || ancestors.has(root.envelope.runId)) throw new OcrPublicationRefusedError();
    ancestors.add(root.envelope.runId);
    root = liveRun(reader, root.envelope.parent.runId);
  }
  if (!authenticateDescendantHome(repositories, run, root.envelope.workflow)) throw new OcrPublicationRefusedError();
  return authenticateRootRun(repositories, root).command.requestedBy;
}

function assertReadingSource(input: ReturnType<typeof OcrPageWorkflowInputSchema.parse>, request: ReturnType<typeof OcrInputSchema.parse>,
  reading: ReturnType<typeof OcrPageReadingSchema.parse>, { manual, actor }: { manual: boolean; actor: string }) {
  if (input.reading.kind === "manual") {
    if (!manual || request.reading.kind !== "manual"
      || request.reading.actorId !== actor || input.reading.actorId !== actor
      || reading.extraction.source.kind !== "operator" || reading.extraction.source.actorId !== actor
      || !same(input.reading.extraction, reading.extraction)) throw new OcrPublicationRefusedError();
  } else if (manual || request.reading.kind !== "subscription"
    || reading.extraction.source.kind !== "provider" || reading.extraction.source.providerId !== "chatgpt-subscription") {
    throw new OcrPublicationRefusedError();
  }
}

function publishPage(repositories: AuthorityRepositories, run: RunRecord, checkpoint: RunCheckpointRecord,
  { reader, resolve, manual }: { reader: Reader; resolve: ResolveDescriptor; manual: boolean }) {
  const input = OcrPageWorkflowInputSchema.parse(run.input.parsed.value);
  const reading = OcrPageReadingSchema.parse(checkpoint.output.value);
  if (!same(input.page, reading.input) || run.envelope.parent === undefined) throw new OcrPublicationRefusedError();
  const parent = liveRun(reader, run.envelope.parent.runId);
  if (parent.envelope.workflow !== "ocr") throw new OcrPublicationRefusedError();
  const request = OcrInputSchema.parse(parent.input.parsed.value);
  if (boundOcrPages(repositories, parent, request, resolve).filter(page => same(page, input)).length !== 1) throw new OcrPublicationRefusedError();
  assertReadingSource(input, request, reading, { manual, actor: pageActor(repositories, run, parent, reader) });
  if (input.reading.kind === "subscription") {
    const extracted = repositories.runCheckpoints.listByAttempt(run.envelope.workflow, run.envelope.itemId,
      "extract", run.envelope.attempt).filter(row => row.runId === run.envelope.runId).at(-1);
    if (extracted === undefined || extracted.contractFingerprint !== run.envelope.contractFingerprint
      || extracted.output.schemaHash !== deriveSchemaHash(AdmittedExtractionSchema, "output")
      || extracted.implFingerprint !== declaredImplFingerprint(resolve, run, "extract", ExtractFormPage)
      || !same(AdmittedExtractionSchema.parse(extracted.output.value), reading.extraction)) throw new OcrPublicationRefusedError();
  }
  repositories.ocrExtractions.insert(reading);
}

export function createOcrCheckpointPublication(reader: Pick<RunRecordService, "read">, captured: RunRecord,
  resolve: ResolveDescriptor): (repositories: AuthorityRepositories, checkpoint: RunCheckpointRecord) => void {
  const { workflow, contractFingerprint, descriptorVersion } = captured.envelope;
  if (workflow !== "ocr" && workflow !== "ocr-page") return () => undefined;
  const descriptor = resolve(workflow);
  if (descriptor?.id !== workflow || descriptor.contractFingerprint !== contractFingerprint || descriptor.version !== descriptorVersion) {
    throw new OcrPublicationRefusedError(`${workflow} publication requires the run's registered descriptor`);
  }
  const nodes = descriptorRuntimeNodes(descriptor);
  const contracts = workflow === "ocr" ? [ReadOcrResult] : [ReadManualOcrReading, ReadOcrPageReading];
  const publications = new Map(contracts.map(contract => {
    const matches = nodes.filter(node => node.kind === "task" && node.uses.id === contract.id);
    const [node] = matches;
    if (node?.kind !== "task" || matches.length !== 1) {
      throw new OcrPublicationRefusedError(`${workflow} publication requires exactly one node for ${contract.id}`);
    }
    return [String(node.id), { task: contract.id, schemaHash: deriveSchemaHash(contract.output, "output"),
      implFingerprint: taskImplFingerprint(node.uses) }] as const;
  }));
  return (repositories: AuthorityRepositories, checkpoint: RunCheckpointRecord): void => {
    const publication = publications.get(checkpoint.nodeId);
    if (publication === undefined) return;
    const review = publication.task === ReadOcrResult.id;
    const manual = publication.task === ReadManualOcrReading.id;
    try {
      const { run, stored } = publicationRun(repositories, reader, captured, checkpoint);
      assertStoredCheckpoint(run, stored, checkpoint, { publication, captured });
      if (review) { publishOcrReview(repositories, reader, run, checkpoint); return; }
      publishPage(repositories, run, checkpoint, { reader, resolve, manual });
    } catch (cause) {
      const code = review ? "OCR_REVIEW_REFUSED" : "OCR_PUBLICATION_REFUSED";
      throw new TaskError(publication.task, code, ERROR_CATALOG[code].text, { cause });
    }
  };
}
