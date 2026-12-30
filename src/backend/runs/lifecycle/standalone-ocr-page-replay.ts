import { ExtractFormPage } from "../../../models/processing/ocr/extract-form-page.js";
import type { RunRecordRefusal } from "../../../models/config/authority.js";
import { completionFromAuthorization } from "../../../models/run/completion.js";
import type { RunRecord } from "../../../models/run/record.js";
import { deriveCheckpointOutputDigest, deriveCheckpointProvenanceDigest, deriveTerminalFailureDigest, terminalEvidenceResult, type RunResultRecord } from "../../../models/run/result.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import type { RunCheckpointRecord } from "../../../models/workflow/checkpoint.js";
import { OcrPageWorkflowInputSchema } from "../../../models/workflows/ocr-page/input.js";
import { OcrInputSchema } from "../../../models/workflows/ocr/input.js";
import { timelineCheckpointReference } from "../../../models/events/timeline.js";
import { OcrPageReadingSchema } from "../../../models/workflows/ocr/page-accounting.js";
import { ocrExtractionId } from "../../../models/workflows/ocr/source-manifest.js";
import { lifecycleCommandId } from "../../../rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { OcrReviewRefusedError } from "../../processing/ocr/review-authority.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateDescendantHome } from "../../storage/sqlite/delegation-authority.js";
import { RunContinuationRefusedError } from "../../storage/sqlite/run-continuation.js";
import { runSettingsAvailable } from "../settings/run-settings.js";
import { claimFacts, checkpointPublication, failedExtractStep, UnprovedPageReading } from "./standalone-ocr-page-evidence.js";
import { StandaloneOcrRerunRefusedError, verifyInterruptedStandaloneOcrPdf, type VerifyOcrRerunPdf } from "../start/standalone-ocr-rerun.js";

type PageNode = "extract" | "read-page-reading";
type StoredReading = NonNullable<ReturnType<AuthorityRepositories["ocrExtractions"]["get"]>>;

const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);

const refuse = () => new RunContinuationRefusedError("standalone-ocr-page-replay-unproved");

export function standaloneOcrPageRoot(runs: Pick<AuthorityRepositories["runs"], "get">, page: RunRecord) {
  const { envelope } = page;
  if (envelope.workflow !== "ocr-page" || envelope.parent?.edgeId !== "ocr-pages") return;
  const parent = runs.get(envelope.parent.runId);
  if (parent?.envelope.workflow !== "ocr" || parent.envelope.parent?.edgeId !== "document-ocr") return;
  const root = runs.get(parent.envelope.parent.runId);
  if (root?.envelope.workflow !== "standalone-ocr" || root.envelope.parent !== undefined
    || OcrInputSchema.parse(parent.input.parsed.value).approval !== "review-only"
    || OcrPageWorkflowInputSchema.parse(page.input.parsed.value).reading.kind !== "subscription") return;
  return root;
}

export function standaloneOcrPageRetryRoot(runs: Pick<AuthorityRepositories["runs"], "get">, page: RunRecord) {
  const root = standaloneOcrPageRoot(runs, page);
  if (root === undefined) return;
  const { retryOf, continuation, sourceBound } = root.envelope;
  if (page.envelope.retryOf !== undefined || page.claimGeneration > 1
    || retryOf !== undefined && continuation === undefined && sourceBound === undefined) return root;
}

function documentPages(repositories: AuthorityRepositories, root: RunRecord) {
  const document = repositories.dependencies.groups(root.envelope.runId)
    .find(({ group }) => group.invocation.nodeId === "read-document" && group.invocation.edgeId === "document-ocr");
  const parent = document?.group.children[0]?.child;
  if (parent?.envelope.workflow !== "ocr" || OcrInputSchema.parse(parent.input.parsed.value).approval !== "review-only") return;
  return repositories.dependencies.groups(parent.envelope.runId)
    .find(({ group }) => group.invocation.nodeId === "read-pages" && group.invocation.edgeId === "ocr-pages");
}

type PageMember = NonNullable<ReturnType<typeof documentPages>>["group"]["children"][number];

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

function assertPageIdentity(child: RunRecord, page: RunRecord) {
  if (child.envelope.workflow !== page.envelope.workflow || child.envelope.itemId !== page.envelope.itemId
    || child.envelope.descriptorVersion !== page.envelope.descriptorVersion
    || child.envelope.contractFingerprint !== page.envelope.contractFingerprint
    || child.envelope.configFingerprint !== page.envelope.configFingerprint || child.envelope.dryRun !== page.envelope.dryRun
    || !same(child.input.parsed, page.input.parsed)) throw refuse();
}

function assertReadingBeforeFailure(repositories: AuthorityRepositories, child: RunRecord, finishedAt: string) {
  if (child.lifecycle.state !== "terminal" || child.lifecycle.outcome !== "failed") return;
  const proof = currentUnwrittenFailure(repositories, child);
  if (proof === undefined || Date.parse(finishedAt) > Date.parse(proof.failure.occurredAt)) throw refuse();
}

function previousPage(repositories: AuthorityRepositories, root: RunRecord, page: RunRecord) {
  return documentPages(repositories, root)?.group.children.find(({ child }) => child.envelope.itemId === page.envelope.itemId);
}

function verifiedExtraction(repositories: AuthorityRepositories, child: RunRecord, page: RunRecord, extract: RunCheckpointRecord) {
  assertPageIdentity(child, page);
  const input = OcrPageWorkflowInputSchema.parse(child.input.parsed.value);
  const reading = OcrPageReadingSchema.safeParse({ input: input.page, extractionId: ocrExtractionId(input.page), extraction: extract.output.value });
  if (input.reading.kind !== "subscription" || !reading.success || reading.data.extraction.source.kind !== "provider"
    || !authenticateDescendantHome(repositories, child, "standalone-ocr")) throw refuse();
  const publication = checkpointPublication(repositories, child, extract);
  assertReadingBeforeFailure(repositories, child, publication.step.finishedAt);
  return extract;
}

export function replayedStandaloneExtraction(repositories: AuthorityRepositories, page: RunRecord, reading: RunCheckpointRecord) {
  const root = standaloneOcrPageRetryRoot(repositories.runs, page);
  if (root === undefined) return;
  const { runId, attempt } = page.envelope;
  const eventId = lifecycleCommandId("timeline-checkpoint-replayed", { runId, nodeId: "extract", claimGeneration: reading.claimGeneration });
  const event = repositories.timelineEvents.get(eventId, runId);
  if (event?.source.kind !== "native" || event.payload.kind !== "checkpoint-replayed" || event.payload.attempt !== attempt
    || event.payload.runId !== runId || event.payload.claimGeneration !== reading.claimGeneration
    || Date.parse(event.occurredAt) > Date.parse(reading.writtenAt) || !authenticateDescendantHome(repositories, page, "standalone-ocr")) throw refuse();
  const extract = findReplayedExtraction(repositories, page, root);
  if (!same(event.payload.checkpoint, timelineCheckpointReference(extract))) throw refuse();
  return { extract, event: event.cursor, step: undefined };
}

function findReplayedExtraction(repositories: AuthorityRepositories, page: RunRecord, root: RunRecord) {
  let previous = root.envelope.retryOf;
  for (let depth = 0; previous !== undefined && depth < 32; depth++) {
    const source = retrySource(repositories, previous);
    const member = previousPage(repositories, source, page);
    if (member !== undefined) {
      const extract = sourceCheckpoint(repositories, member.child, "extract");
      if (extract !== undefined) return verifiedExtraction(repositories, member.child, page, extract);
    }
    previous = source.envelope.retryOf;
  }
  throw refuse();
}

function readingExtraction(repositories: AuthorityRepositories, child: RunRecord, reading: RunCheckpointRecord) {
  const extract = sourceCheckpoint(repositories, child, "extract");
  if (extract === undefined) return replayedStandaloneExtraction(repositories, child, reading);
  const publication = checkpointPublication(repositories, child, extract);
  if (extract.claimGeneration > reading.claimGeneration || Date.parse(publication.step.finishedAt) > Date.parse(reading.writtenAt)) throw refuse();
  return { extract, event: publication.event, step: publication.step };
}

function publishedReading(repositories: AuthorityRepositories, child: RunRecord, readingCheckpoint: RunCheckpointRecord, stored: StoredReading | undefined) {
  const origin = readingExtraction(repositories, child, readingCheckpoint);
  if (origin === undefined) throw refuse();
  const { extract } = origin;
  const input = OcrPageWorkflowInputSchema.parse(child.input.parsed.value);
  const parsed = OcrPageReadingSchema.safeParse(readingCheckpoint.output.value);
  if (!parsed.success) throw new UnprovedPageReading(child);
  const reading = parsed.data;
  if (input.reading.kind !== "subscription" || !same(input.page, reading.input)
    || stored === undefined || !same(stored, { ...reading, binding: "source-bound" }) || !same(extract.output.value, reading.extraction)
    || reading.extraction.source.kind !== "provider" || reading.extraction.source.providerId !== "chatgpt-subscription") throw refuse();
  const readingPublication = checkpointPublication(repositories, child, readingCheckpoint, extract);
  if (origin.event >= readingPublication.event
    || origin.step !== undefined && origin.step.finished >= readingPublication.step.started) throw refuse();
  assertReadingBeforeFailure(repositories, child, readingPublication.step.finishedAt);
  return { extract, "read-page-reading": readingCheckpoint, reading };
}

function disconnectedBeforeDispatch(failure: ReturnType<typeof unwrittenFailureRecord>) {
  return failure?.nodeId === "extract" && failure.taskId === ExtractFormPage.id && failure.code === "PROVIDER_UNAVAILABLE"
    && failure.causeChain.length === 2 && failure.causeChain[0]?.role === "primary"
    && failure.causeChain[0].code === failure.code && failure.causeChain[1]?.role === "secondary"
    && failure.causeChain[1].code === failure.code && failure.causeChain[1].ocrDispatch === "adapter-absent";
}

function assertNoPendingRead(repositories: AuthorityRepositories, child: RunRecord) {
  const { runId, traceId, attempt } = child.envelope;
  const steps = repositories.runStateFacts.list(runId).filter(({ fact }) =>
    "execution" in fact && fact.attempt === attempt && fact.execution.startsWith(`${traceId}/extract#`));
  if (steps.length === 0 && (child.claimGeneration === 0 || child.lifecycle.state === "claimed" && child.claimGeneration === 1)) return;
  if (child.claimGeneration !== 1 || steps.length !== 2) throw new UnprovedPageReading(child);
  const proof = currentUnwrittenFailure(repositories, child);
  if (proof === undefined || !disconnectedBeforeDispatch(proof.failure)
    || !failedExtractStep(child, proof, steps)) throw new UnprovedPageReading(child);
}

function unfinishedPage(repositories: AuthorityRepositories, { child, terminal }: PageMember, page: RunRecord, stored: StoredReading | undefined) {
  const extract = sourceCheckpoint(repositories, child, "extract");
  if (extract === undefined) {
    if (child.lifecycle.state !== "terminal") throw new UnprovedPageReading(child);
    assertNoPendingRead(repositories, child);
    return;
  }
  if (stored !== undefined || child.lifecycle.state !== "terminal" || terminal?.state === "satisfied") throw refuse();
  return { extract: verifiedExtraction(repositories, child, page, extract), "read-page-reading": undefined, reading: undefined };
}

function publishedPage(repositories: AuthorityRepositories, member: PageMember, page: RunRecord, stored: StoredReading | undefined) {
  const { child, terminal } = member;
  const checkpoint = sourceCheckpoint(repositories, child, "read-page-reading");
  if (checkpoint === undefined) return unfinishedPage(repositories, member, page, stored);
  assertPageIdentity(child, page);
  if (terminal?.state === "satisfied" && terminal.kind === "ordinary") {
    if (terminal.result.resultSchemaHash !== deriveSchemaHash(OcrPageReadingSchema, "output")
      || !citesReading(terminal.result, checkpoint)
      || !same(terminal.result.result.value, checkpoint.output.value)) throw refuse();
  } else if (child.lifecycle.state !== "terminal"
    || child.lifecycle.outcome !== "interrupted" && terminal?.state !== "cancelled" && terminal?.state !== "failed") return;
  return publishedReading(repositories, child, checkpoint, stored);
}

function assertReplacementSources(repositories: AuthorityRepositories, page: RunRecord, previous: string | undefined) {
  for (let depth = 0; previous !== undefined && depth < 32; depth++) {
    const source = retrySource(repositories, previous);
    assertPageIdentity(source, page);
    if (source.envelope.parent?.runId !== page.envelope.parent?.runId || source.lifecycle.state !== "terminal"
      || source.lifecycle.outcome !== "failed" || sourceCheckpoint(repositories, source, "extract") !== undefined
      || sourceCheckpoint(repositories, source, "read-page-reading") !== undefined) throw refuse();
    assertNoPendingRead(repositories, source);
    previous = source.envelope.retryOf;
  }
  if (previous !== undefined) throw refuse();
}

export function readStandaloneOcrPageReplay(repositories: AuthorityRepositories,
  { root, page, nodeId }: { root: RunRecord; page: RunRecord; nodeId: PageNode }): RunCheckpointRecord | undefined {
  const input = OcrPageWorkflowInputSchema.parse(page.input.parsed.value);
  const stored = repositories.ocrExtractions.get(ocrExtractionId(input.page));
  assertReplacementSources(repositories, page, page.envelope.retryOf);
  const ownReading = sourceCheckpoint(repositories, page, "read-page-reading");
  if (ownReading !== undefined) return publishedReading(repositories, page, ownReading, stored)[nodeId];
  const own = sourceCheckpoint(repositories, page, "extract");
  if (own !== undefined && page.envelope.retryOf !== undefined) {
    return nodeId === "extract" ? verifiedExtraction(repositories, page, page, own) : undefined;
  }
  const retained = retainedPageReading(repositories, root.envelope.retryOf, page);
  if (retained !== undefined) return retained[nodeId];
  if (nodeId !== "extract") return;
  if (own !== undefined) return verifiedExtraction(repositories, page, page, own);
  assertNoPendingRead(repositories, page);
}

function retainedPageReading(repositories: AuthorityRepositories, previous: string | undefined, page: RunRecord) {
  const input = OcrPageWorkflowInputSchema.parse(page.input.parsed.value);
  const stored = repositories.ocrExtractions.get(ocrExtractionId(input.page));
  for (let depth = 0; previous !== undefined && depth < 32; depth++) {
    const source = retrySource(repositories, previous);
    const member = previousPage(repositories, source, page);
    const reading = member === undefined ? undefined : publishedPage(repositories, member, page, stored);
    if (reading !== undefined) {
      if (!authenticateDescendantHome(repositories, page, "standalone-ocr")) throw refuse();
      return reading;
    }
    previous = source.envelope.retryOf;
  }
  if (stored !== undefined || previous !== undefined) throw refuse();
}

function retrySource(repositories: AuthorityRepositories, runId: string) {
  const source = repositories.runs.get(runId);
  if (source === undefined || repositories.deletedRuns.get(runId) !== undefined) throw refuse();
  return source;
}

function latestDocumentPages(repositories: AuthorityRepositories, run: RunRecord) {
  let previous: string | undefined = run.envelope.runId;
  for (let depth = 0; previous !== undefined && depth < 32; depth++) {
    const source = retrySource(repositories, previous);
    const pages = documentPages(repositories, source);
    if (pages !== undefined) return pages.group;
    previous = source.envelope.retryOf;
  }
  if (previous !== undefined) throw refuse();
}

function assertPageReplayAuthority(child: RunRecord, run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined) {
  if (descriptor === undefined || child.envelope.workflow !== descriptor.id || child.envelope.descriptorVersion !== descriptor.version
    || child.envelope.contractFingerprint !== descriptor.contractFingerprint
    || child.envelope.configFingerprint !== run.envelope.configFingerprint || child.envelope.dryRun !== run.envelope.dryRun) throw refuse();
}

function hasSettledRecordlessPages(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor | undefined) {
  const pages = latestDocumentPages(repositories, run);
  if (pages === undefined) return false;
  let allPagesWithoutRecords = pages.children.length > 0 && pages.parent.envelope.parent?.runId === run.envelope.runId;
  for (const { child, terminal } of pages.children) {
    assertPageReplayAuthority(child, run, descriptor);
    const replay = retainedPageReading(repositories, run.envelope.runId, child);
    if (terminal?.state !== "satisfied" || terminal.kind !== "ordinary") {
      allPagesWithoutRecords = false;
      continue;
    }
    if (replay?.reading === undefined || !same(terminal.result.result.value, replay.reading)) throw refuse();
    if (replay.reading.extraction.record !== null) allPagesWithoutRecords = false;
  }
  return allPagesWithoutRecords;
}

function unwrittenFailureRecord(repositories: AuthorityRepositories, envelope: RunRecord["envelope"], failureId: string) {
  const failure = repositories.failures.get(failureId);
  if (failure?.failureId !== failureId || failure.writeState !== "not-attempted"
    || failure.runId !== envelope.runId || failure.traceId !== envelope.traceId
    || failure.workflowId !== envelope.workflow || failure.attempt !== envelope.attempt) return;
  return failure;
}

function hasCurrentFailedResult(repositories: AuthorityRepositories, { envelope, completion }: RunRecord, failure: NonNullable<ReturnType<typeof unwrittenFailureRecord>>) {
  const result = repositories.runResults.get(envelope.runId);
  const evidence = result === undefined ? undefined : terminalEvidenceResult(result);
  return evidence?.kind === "failed-evidence" && evidence.failureDigest === deriveTerminalFailureDigest(failure)
    && same(completionFromAuthorization(evidence.authorization), completion)
    && evidence.authorization.runId === envelope.runId && evidence.authorization.workflowId === envelope.workflow
    && evidence.authorization.attempt === envelope.attempt && evidence.authorization.descriptorVersion === envelope.descriptorVersion
    && evidence.authorization.contractFingerprint === envelope.contractFingerprint;
}

function currentUnwrittenFailure(repositories: AuthorityRepositories, run: RunRecord) {
  const { envelope, lifecycle, completion } = run;
  if (lifecycle.state !== "terminal" || lifecycle.outcome !== "failed" || lifecycle.failureId === undefined
    || completion?.kind !== "failed" || completion.failureId !== lifecycle.failureId
    || Number(completion.claim.claimGeneration) !== Number(run.claimGeneration)) return;
  const failure = unwrittenFailureRecord(repositories, envelope, lifecycle.failureId);
  if (failure === undefined || !hasCurrentFailedResult(repositories, run, failure)) return;
  const { claim, steps } = claimFacts(repositories, run, run.claimGeneration);
  if (claim.workerId === completion.claim.workerId && Date.parse(failure.occurredAt) >= Date.parse(claim.at)
    && Date.parse(failure.occurredAt) <= Date.parse(lifecycle.endedAt)) return { failure, claim, steps, endedAt: lifecycle.endedAt };
}

function retryRuntimeCurrent(repositories: AuthorityRepositories, envelope: RunRecord["envelope"]): boolean {
  const active = repositories.runtimeConfig.get();
  if (active === undefined || active.configFingerprint !== envelope.configFingerprint || !runSettingsAvailable(repositories, envelope)) return false;
  const { generation, settingsRevision, settingsFingerprint, configFingerprint } = active;
  return repositories.runtimeConfig.matchesClaim({ generation, settingsRevision, settingsFingerprint, configFingerprint });
}

function retryRefusal(message: string): RunRecordRefusal {
  return { reason: "illegal-transition", from: "terminal", to: "queued", message };
}

function assertPageRetryEvidence(repositories: AuthorityRepositories, run: RunRecord, root: RunRecord,
  resolveDescriptor: ((workflowId: string) => AnyWorkflowDescriptor | undefined) | undefined) {
  if (!authenticateDescendantHome(repositories, run, "standalone-ocr")) throw refuse();
  assertPageReplayAuthority(run, root, resolveDescriptor?.("ocr-page"));
  assertReplacementSources(repositories, run, run.envelope.runId);
  const input = OcrPageWorkflowInputSchema.parse(run.input.parsed.value);
  if (repositories.ocrExtractions.get(ocrExtractionId(input.page)) !== undefined) throw refuse();
}

function retryEvidenceRefusal(repositories: AuthorityRepositories, run: RunRecord, root: RunRecord,
  resolveDescriptor: ((workflowId: string) => AnyWorkflowDescriptor | undefined) | undefined): RunRecordRefusal | undefined {
  try {
    if (run !== root) {
      assertPageRetryEvidence(repositories, run, root, resolveDescriptor);
      return;
    }
    const failed = run.lifecycle.state === "terminal" && run.lifecycle.outcome === "failed";
    if (failed) {
      const proof = currentUnwrittenFailure(repositories, run);
      if (proof === undefined) return { reason: "policy-refused" };
      if (proof.failure.code === "RUN_INTERRUPTED_BY_CRASH") return retryRefusal("Open Rerun to review unfinished steps");
    }
    const allPagesWithoutRecords = hasSettledRecordlessPages(repositories, run, resolveDescriptor?.("ocr-page"));
    if (failed && allPagesWithoutRecords) return retryRefusal("No records found · Use Rerun");
  } catch (error) {
    if (error instanceof UnprovedPageReading) return retryRefusal(error.message);
    if (error instanceof RunContinuationRefusedError || error instanceof OcrReviewRefusedError) return { reason: "policy-refused" };
    throw error;
  }
}

export function standaloneOcrRetryRefusal(repositories: AuthorityRepositories, run: RunRecord,
  resolveDescriptor: ((workflowId: string) => AnyWorkflowDescriptor | undefined) | undefined): RunRecordRefusal | undefined {
  const { envelope, lifecycle } = run;
  if (envelope.workflow !== "standalone-ocr" || envelope.parent !== undefined) return;
  const outcome = lifecycle.state === "terminal" ? lifecycle.outcome : undefined;
  if (outcome === "interrupted") return retryRefusal("Open Rerun to review unfinished steps");
  if (outcome === "done") return retryRefusal("Use Rerun to confirm a new reading");
  if (outcome !== "failed" && outcome !== "cancelled") return { reason: "policy-refused" };
  if (!retryRuntimeCurrent(repositories, envelope)) return { reason: "runtime-stale" };
  const item = { workflow: envelope.workflow, itemId: envelope.itemId };
  if (repositories.runs.nextItemAttempt(item) !== envelope.attempt + 1) return { reason: "policy-refused" };
  if (repositories.runs.listByItem(item).some(attempt => attempt.lifecycle.state === "terminal" && attempt.lifecycle.outcome === "done")) {
    return retryRefusal("Use Rerun to confirm a new reading");
  }
  return retryEvidenceRefusal(repositories, run, run, resolveDescriptor);
}

export function admitStandaloneOcrRetry(repositories: AuthorityRepositories, run: RunRecord,
  resolve: ((workflowId: string) => AnyWorkflowDescriptor | undefined) | undefined, verifyPdf: VerifyOcrRerunPdf | undefined): RunRecordRefusal | undefined {
  const root = run.envelope.workflow === "standalone-ocr" ? run : standaloneOcrPageRoot(repositories.runs, run);
  if (root === undefined) return;
  const refusal = root === run ? standaloneOcrRetryRefusal(repositories, run, resolve) : retryEvidenceRefusal(repositories, run, root, resolve);
  if (refusal !== undefined) return refusal;
  const descriptor = resolve?.(root.envelope.workflow);
  if (descriptor === undefined) return { reason: "policy-refused" };
  try {
    verifyInterruptedStandaloneOcrPdf(repositories, root, descriptor, verifyPdf && (ref => {
      try { verifyPdf(ref); }
      catch (error) {
        if (error instanceof Error && error.message === `artifact ${ref.id} content digest does not match ${ref.sha256}`) throw new StandaloneOcrRerunRefusedError();
        throw error;
      }
    }));
  } catch (error) {
    if (!(error instanceof StandaloneOcrRerunRefusedError)) throw error;
    return retryRefusal("Could not verify the original PDF");
  }
}
