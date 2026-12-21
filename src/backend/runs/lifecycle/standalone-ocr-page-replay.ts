import type { RunRecord } from "../../../models/run/record.js";
import { deriveCheckpointOutputDigest, deriveCheckpointProvenanceDigest, type RunResultRecord } from "../../../models/run/result.js";
import { ExtractFormPage } from "../../../models/processing/ocr/extract-form-page.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { checkpointLookupKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { OcrPageWorkflowInputSchema } from "../../../models/workflows/ocr-page/input.js";
import { ReadOcrPageReading } from "../../../models/workflows/ocr-page/read-page-reading.js";
import { OcrInputSchema } from "../../../models/workflows/ocr/input.js";
import { OcrPageReadingSchema } from "../../../models/workflows/ocr/page-accounting.js";
import { ocrExtractionId } from "../../../models/workflows/ocr/source-manifest.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { taskImplFingerprint } from "../../../workflow-kit/fingerprints.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { verifyPublication } from "./ocr-review-checkpoints.js";

type PageNode = "extract" | "read-page-reading";
type StoredReading = NonNullable<ReturnType<AuthorityRepositories["ocrExtractions"]["get"]>>;

function same(left: unknown, right: unknown) {
  return canonicalJsonStringify(left) === canonicalJsonStringify(right);
}

function refuse() {
  return new RunContinuationRefusedError("standalone-ocr-page-replay-unproved");
}

function isStandaloneOcrRetry({ workflow, parent, retryOf, continuation, sourceBound }: RunRecord["envelope"]) {
  return workflow === "standalone-ocr" && parent === undefined && retryOf !== undefined
    && continuation === undefined && sourceBound === undefined;
}

export function standaloneOcrPageRetryRoot(runs: Pick<AuthorityRepositories["runs"], "get">, page: RunRecord) {
  const { envelope } = page;
  if (envelope.workflow !== "ocr-page" || envelope.parent?.edgeId !== "ocr-pages" || envelope.retryOf !== undefined) return;
  const parent = runs.get(envelope.parent.runId);
  if (parent?.envelope.workflow !== "ocr" || parent.envelope.parent?.edgeId !== "document-ocr") return;
  const root = runs.get(parent.envelope.parent.runId);
  if (root === undefined || !isStandaloneOcrRetry(root.envelope)
    || OcrInputSchema.parse(parent.input.parsed.value).approval !== "review-only") return;
  return root;
}

function priorPage(repositories: AuthorityRepositories, root: RunRecord, page: RunRecord) {
  const document = repositories.dependencies.groups(root.envelope.runId)
    .find(({ group }) => group.invocation.nodeId === "read-document" && group.invocation.edgeId === "document-ocr");
  const parent = document?.group.children[0]?.child;
  if (parent?.envelope.workflow !== "ocr" || OcrInputSchema.parse(parent.input.parsed.value).approval !== "review-only") return;
  const pages = repositories.dependencies.groups(parent.envelope.runId)
    .find(({ group }) => group.invocation.nodeId === "read-pages" && group.invocation.edgeId === "ocr-pages");
  return pages?.group.children.find(({ child }) => child.envelope.itemId === page.envelope.itemId);
}

function sourceCheckpoint(repositories: AuthorityRepositories, run: RunRecord, nodeId: PageNode) {
  return repositories.runCheckpoints.listByAttempt(run.envelope.workflow, run.envelope.itemId, nodeId, run.envelope.attempt)
    .filter(row => row.runId === run.envelope.runId && row.claimGeneration <= run.claimGeneration).at(-1);
}

function citesReading(result: RunResultRecord, checkpoint: RunCheckpointRecord) {
  return result.dependencies.some(dependency => dependency.state === "resolved" && dependency.nodeId === checkpoint.nodeId
    && dependency.checkpoint.runId === checkpoint.runId && dependency.checkpoint.attempt === checkpoint.attempt
    && dependency.checkpoint.claimGeneration === checkpoint.claimGeneration
    && dependency.outputDigest === deriveCheckpointOutputDigest(checkpoint.output)
    && dependency.provenanceDigest === deriveCheckpointProvenanceDigest(checkpoint.provenance));
}

function completedReading({ child, terminal }: NonNullable<ReturnType<typeof priorPage>>, page: RunRecord, stored: StoredReading) {
  if (terminal?.state !== "satisfied" || terminal.kind !== "ordinary") return;
  if (terminal.result.resultSchemaHash !== deriveSchemaHash(OcrPageReadingSchema, "output")) throw refuse();
  if (child.envelope.workflow !== page.envelope.workflow || child.envelope.descriptorVersion !== page.envelope.descriptorVersion
    || child.envelope.contractFingerprint !== page.envelope.contractFingerprint
    || child.envelope.configFingerprint !== page.envelope.configFingerprint || child.envelope.dryRun !== page.envelope.dryRun
    || !same(child.input.parsed, page.input.parsed)) throw refuse();
  const reading = OcrPageReadingSchema.parse(terminal.result.result.value);
  if (!same(stored, { ...reading, binding: "source-bound" })) throw refuse();
  return { reading, result: terminal.result };
}

function publishedPage(repositories: AuthorityRepositories, member: NonNullable<ReturnType<typeof priorPage>>,
  { page, stored, nodeId }: { page: RunRecord; stored: StoredReading; nodeId: PageNode }) {
  const completed = completedReading(member, page, stored);
  if (completed === undefined) return;
  const { child } = member, { reading, result } = completed;
  const checkpoint = sourceCheckpoint(repositories, child, nodeId);
  if (checkpoint === undefined) return;
  const event = repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded", checkpointLookupKey(checkpoint)), child.envelope.runId);
  verifyPublication(child, checkpoint, event, undefined);
  const contract = nodeId === "extract" ? ExtractFormPage : ReadOcrPageReading;
  if (event?.source.kind !== "native" || checkpoint.assertion !== undefined
    || checkpoint.output.schemaHash !== deriveSchemaHash(contract.output, "output") || checkpoint.implFingerprint !== taskImplFingerprint(contract)
    || nodeId === "read-page-reading" && !citesReading(result, checkpoint)
    || !same(checkpoint.output.value, nodeId === "extract" ? reading.extraction : reading)) throw refuse();
  return checkpoint;
}

export function readStandaloneOcrPageReplay(repositories: AuthorityRepositories,
  { root, page, nodeId }: { root: RunRecord; page: RunRecord; nodeId: PageNode }): RunCheckpointRecord | undefined {
  const own = sourceCheckpoint(repositories, page, nodeId);
  if (own !== undefined) return own;
  const input = OcrPageWorkflowInputSchema.parse(page.input.parsed.value);
  const stored = repositories.ocrExtractions.get(ocrExtractionId(input.page));
  if (stored === undefined) return;
  if (input.reading.kind !== "subscription" || !authenticateDescendantHome(repositories, page, "standalone-ocr")) throw refuse();
  let previous = root.envelope.retryOf;
  for (let depth = 0; previous !== undefined && depth < 32; depth++) {
    const source = repositories.runs.get(previous);
    if (source === undefined || repositories.deletedRuns.get(previous) !== undefined) throw refuse();
    const member = priorPage(repositories, source, page);
    if (member !== undefined) {
      const checkpoint = publishedPage(repositories, member, { page, stored, nodeId });
      if (checkpoint !== undefined) return checkpoint;
    }
    previous = source.envelope.retryOf;
  }
  throw refuse();
}
