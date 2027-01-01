import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import type { rebuildOcrReviewRecords, OcrReviewRevision } from "../../../models/ocr/review.js";
import type { RunRecord } from "../../../models/run/record.js";
import { delegationEvidenceOutput, type DelegationTerminalEvidence } from "../../../models/run/result.js";
import { I9SignerOutputSchema } from "../../../models/systems/i9/read-section2-signer.js";
import { checkpointLookupKey, checkpointRecordKey, type RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { childRunOutcomeSchema } from "../../../models/workflow/graph.js";
import { I9_LOOKUP_WORKFLOW_ID } from "../../../models/workflows/i9-lookup/input.js";
import { OcrPageReadingSchema } from "../../../models/workflows/ocr/page-accounting.js";
import { OcrInputSchema } from "../../../models/workflows/ocr/input.js";
import { WorksheetRowChoiceSchema } from "../../../models/processing/workbooks/reference-choice.js";
import { ReadOcrReviewSeed } from "../../../models/workflows/ocr/read-review-seed.js";
import { hydrateOcrReviewSeed, compactOcrReviewSeed, type OcrReviewSeed } from "../../../models/workflows/ocr/review-seed.js";
import { compactOcrResult } from "../../../models/workflows/ocr/result.js";
import { PersonLookupResultSchema } from "../../../models/workflows/person-lookup/result.js";
import { deriveStableUuid } from "../../../rules/identity/identifiers.js";
import { sha256Hex } from "../../../rules/validation/sha256.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { chooseOcrRoster } from "../../../rules/spreadsheets/ocr-roster.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { authenticateWorkbookReferenceExecution } from "../workbooks.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { readDelegationEvidence } from "../../storage/sqlite/delegation-authority.js";

function same(left: unknown, right: unknown): boolean { return canonicalJsonStringify(left) === canonicalJsonStringify(right); }

export function signerEvidenceMatchesCurrentDescriptor(evidence: DelegationTerminalEvidence,
  resolve: (workflowId: string) => AnyWorkflowDescriptor | undefined): boolean {
  return evidence.children.every(({ run: { envelope, lifecycle }, result }) => {
    if (envelope.workflow !== I9_LOOKUP_WORKFLOW_ID
      || lifecycle.state !== "terminal" || lifecycle.outcome !== "done") return true;
    const signer = I9SignerOutputSchema.safeParse(result.result.value);
    if (!signer.success || (signer.data.i9Status !== "signed" && signer.data.i9Status !== "unsigned")) return true;
    const target = resolve(envelope.workflow);
    return target?.id === envelope.workflow && target.version === envelope.descriptorVersion
      && target.contractFingerprint === envelope.contractFingerprint;
  });
}

export function assertOcrReviewChildrenCurrent(repositories: AuthorityRepositories, runId: string, seed: OcrReviewRevision["seed"],
  lookupNodes: readonly ("lookup-identities" | "lookup-signers")[]) {
  if (seed.review.sourceRunId !== undefined && seed.review.sourceRunId !== runId
    || repositories.runs.listChildren(runId).some(child => child.lifecycle.state !== "terminal")) throw new OcrReviewRefusedError();
  const pages = readDelegationEvidence(repositories, runId, "read-pages");
  const lookups = lookupNodes.map(nodeId => ({ nodeId, evidence: readDelegationEvidence(repositories, runId, nodeId) }));
  const identities = lookups.flatMap<OcrReviewRevision["seed"]["identities"][number]["outcome"]>(({ nodeId, evidence }) => {
    return nodeId === "lookup-identities"
      ? childRunOutcomeSchema(PersonLookupResultSchema).array().parse(delegationEvidenceOutput(evidence, PersonLookupResultSchema))
      : childRunOutcomeSchema(I9SignerOutputSchema).array().parse(delegationEvidenceOutput(evidence, I9SignerOutputSchema));
  });
  if (!same(delegationEvidenceOutput(pages, OcrPageReadingSchema), seed.review.accounting.outcomes)
    || !same(identities, seed.identities.map(entry => entry.outcome))) {
    throw new OcrReviewRefusedError();
  }
  for (const outcome of seed.review.accounting.outcomes) {
    if (outcome.state !== "done") continue;
    const stored = repositories.ocrExtractions.get(outcome.output.extractionId);
    if (stored === undefined || stored.binding !== "source-bound"
      || !same({ ...outcome.output, binding: "source-bound" }, stored)) throw new OcrReviewRefusedError();
  }
  return lookups.find(({ nodeId }) => nodeId === "lookup-signers")?.evidence;
}

export function readOcrReviewCheckpointSeed(repositories: AuthorityRepositories, ocrRun: RunRecord, checkpointValue: unknown): OcrReviewSeed {
  try {
    const input = OcrInputSchema.parse(ocrRun.input.parsed.value);
    const choice = input.rosterChoice === "not-required" ? undefined
      : WorksheetRowChoiceSchema.parse(authenticateWorkbookReferenceExecution(repositories, ocrRun)?.gate.result.value);
    return hydrateOcrReviewSeed(ReadOcrReviewSeed.output.parse(checkpointValue), extractionId => {
      const stored = repositories.ocrExtractions.get(extractionId);
      if (stored?.binding !== "source-bound") return undefined;
      const { binding: _binding, ...reading } = stored;
      return reading;
    }, chooseOcrRoster(input, choice), "retained");
  } catch (cause) { throw new OcrReviewRefusedError({ cause }); }
}

function retainedPageResultsMatch(repositories: AuthorityRepositories, runId: string, seed: OcrReviewSeed): boolean {
  return seed.accounting.outcomes.every(outcome => {
    if (outcome.state !== "done") return true;
    const settled = repositories.runResults.getInitialSettlement(outcome.runId);
    return settled !== undefined && settled.run.envelope.workflow === "ocr-page" && settled.run.envelope.parent?.runId === runId
      && settled.run.envelope.parent.edgeId === "ocr-pages" && settled.run.envelope.itemId === outcome.itemId
      && settled.result.runId === outcome.runId && same(settled.result.result.value, outcome.output);
  });
}

type CheckpointOrigin = Extract<OcrReviewRevision["origin"], { kind: "checkpoint" }>;

export function checkpointOrigin(checkpoint: RunCheckpointRecord) {
  return { kind: "checkpoint", key: checkpointRecordKey(checkpoint), digest: sha256Hex(canonicalJsonStringify(checkpoint)), checkpoint: timelineCheckpointReference(checkpoint) };
}

export function hasPublishedCheckpoint(repositories: AuthorityRepositories, owner: RunRecord, nodeId: string, checkpoint: RunCheckpointRecord) {
  const publication = repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded",
    checkpointLookupKey(checkpoint)), owner.envelope.runId);
  if (publication === undefined) return false;
  if (checkpoint.runId !== owner.envelope.runId || checkpoint.workflowId !== owner.envelope.workflow
    || checkpoint.itemId !== owner.envelope.itemId || checkpoint.nodeId !== nodeId || checkpoint.attempt !== owner.envelope.attempt) throw new OcrReviewRefusedError();
  verifyPublication(owner, checkpoint, publication, undefined);
  return true;
}

export function publishedCheckpoint(repositories: AuthorityRepositories, run: RunRecord, origin: CheckpointOrigin) {
  const { key, checkpoint: reference } = origin;
  const checkpoint = repositories.runCheckpoints.listByAttempt(run.envelope.workflow,
    run.envelope.itemId, reference.nodeId, run.envelope.attempt)
    .find(row => checkpointRecordKey(row) === key);
  const publication = checkpoint === undefined ? undefined : repositories.timelineEvents.get(deriveStableUuid("timeline-checkpoint-recorded",
    checkpointLookupKey(checkpoint)));
  return { checkpoint, publication };
}

export function matchesCompactSeed(repositories: AuthorityRepositories, run: RunRecord, record: OcrReviewRevision, value: unknown) {
  return same(value, compactOcrResult(record.seed))
    && same(readOcrReviewCheckpointSeed(repositories, run, compactOcrReviewSeed(record.seed.review)), record.seed.review)
    && retainedPageResultsMatch(repositories, run.envelope.runId, record.seed.review);
}

export function verifyPublication(run: RunRecord, checkpoint: NonNullable<ReturnType<typeof publishedCheckpoint>["checkpoint"]>,
  publication: ReturnType<typeof publishedCheckpoint>["publication"], previousCheckpoint: OcrReviewRevision | undefined) {
  const runId = run.envelope.runId;
  if (checkpoint.contractFingerprint !== run.envelope.contractFingerprint || checkpoint.descriptorVersion !== run.envelope.descriptorVersion) throw new OcrReviewRefusedError();
  if (publication?.payload.kind !== "checkpoint-recorded" || publication.workflow !== checkpoint.workflowId
    || publication.scope.kind !== "run" || publication.scope.runId !== runId || publication.occurredAt !== checkpoint.writtenAt
    || publication.payload.runId !== runId || publication.payload.workflow !== checkpoint.workflowId
    || publication.payload.attempt !== checkpoint.attempt || publication.payload.claimGeneration !== checkpoint.claimGeneration
    || !same(publication.payload.checkpoint, timelineCheckpointReference(checkpoint))) throw new OcrReviewRefusedError();
  verifyGeneration(previousCheckpoint, checkpoint.claimGeneration);
}

function verifyGeneration(previousCheckpoint: OcrReviewRevision | undefined, generation: number) {
  if (previousCheckpoint?.origin.kind === "checkpoint" && previousCheckpoint.origin.checkpoint.claimGeneration >= generation) throw new OcrReviewRefusedError();
}


type Rebuilt = ReturnType<typeof rebuildOcrReviewRecords>;
type History = { previous: OcrReviewRevision | undefined; previousCheckpoint: OcrReviewRevision | undefined; baseline: OcrReviewRevision["records"] };

export function replayReviews(latest: OcrReviewRevision, read: (revision: number, history: History) =>
  { record: OcrReviewRevision; rebuilt: Rebuilt } | { record: OcrReviewRevision; corrected: string | undefined }) {
  let previous: OcrReviewRevision | undefined;
  let previousCheckpoint: OcrReviewRevision | undefined;
  let baseline: OcrReviewRevision["records"] = [];
  const invalidated = new Map<string, Rebuilt["invalidatedCorrections"][number]>();
  for (let revision = 1; revision <= latest.revision; revision++) {
    const entry = read(revision, { previous, previousCheckpoint, baseline });
    if ("rebuilt" in entry) {
      const { rebuilt } = entry;
      for (const change of rebuilt.invalidatedCorrections) invalidated.set(change.recordId, change);
      const carried = new Set(previous?.records);
      const priorBaseline = new Map(baseline.map(entry => [entry.recordId, entry]));
      baseline = rebuilt.records.filter(entry => entry.provenance === undefined).map(entry => {
        if (!carried.has(entry)) return entry;
        const original = priorBaseline.get(entry.recordId);
        if (original === undefined) throw new OcrReviewRefusedError();
        return original;
      });
      previousCheckpoint = entry.record;
    } else if (entry.corrected !== undefined) invalidated.delete(entry.corrected);
    previous = entry.record;
  }
  if (!same(previous, latest)) throw new OcrReviewRefusedError();
  return [...invalidated.values()].map(({ recordId: _recordId, ...change }) => change);
}
