import { basename } from "node:path";
import { z } from "zod";
import type { ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { bindRunWorkbookReference, parseCurrentRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import type { StartPlanIngress } from "../../../models/dashboard/start-plan.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { PlannedRun, StartPlanRecord } from "../../../models/run/start-plan.js";
import { deriveSchemaHash } from "../../../models/validation/schema-bound-value.js";
import { retainedRunProtectedBindings } from "../../../models/write-safety/protected-input.js";
import { OCR_ROSTER_TYPE_ID } from "../../../models/workflows/ocr/roster.js";
import { StandaloneOcrCanonicalInput, StandaloneOcrCanonicalValue } from "../../../models/workflows/standalone-ocr/input.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import { deriveItemId } from "../../../rules/identity/logical-item.js";
import { bindOcrRoster } from "../../../rules/spreadsheets/ocr-roster.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { descriptorRuntimeNodes, workflowPlanning, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateRootRun } from "../../storage/sqlite/delegation-root-authority.js";
import { WorkbookLibraryError } from "../../workbooks/workbook-library-error.js";
import { createWorkbookReferenceCapture } from "../../workbooks/workbook-library-service.js";
import { RerunRefusedError } from "./rerun-source.js";

export type VerifyOcrRerunPdf = (ref: ArtifactRef) => void;
type CanonicalInput = ReturnType<typeof StandaloneOcrCanonicalValue.parse>;

export class StandaloneOcrRerunRefusedError extends RerunRefusedError {
  constructor(message = "Completed Standalone OCR requires the original PDF, form, mode and active roster references.") {
    super("invalid-value", message);
  }
}

const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
const unavailable = (): never => { throw new StandaloneOcrRerunRefusedError(); };

function readEvidence<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      throw new Error("Standalone OCR evidence could not be decoded.", { cause: error });
    }
    throw error;
  }
}

export function isCompletedStandaloneOcr(descriptor: AnyWorkflowDescriptor, run: RunRecord): boolean {
  return descriptor.canonicalInput === StandaloneOcrCanonicalInput && run.envelope.workflow === descriptor.id
    && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done";
}

export function assertCompletedStandaloneOcrSelection(descriptor: AnyWorkflowDescriptor, run: RunRecord,
  ingress: StartPlanIngress, source: NonNullable<StartPlanIngress["rerunSource"]>) {
  if (!isCompletedStandaloneOcr(descriptor, run)) return;
  if (run.version !== source.expectedVersion) throw new RerunRefusedError("source-stale", "Rerun source revision changed; replan");
  if (ingress.submissions.length !== 1 || ingress.dryRun !== run.envelope.dryRun || ingress.stepOmissions !== undefined
    || source.failureCorrection !== undefined || source.gateCorrection !== undefined
    || (source.copiedFrom !== undefined && source.copiedFrom.length > 0))
    throw new RerunRefusedError("invalid-value", "Completed Standalone OCR requires one new review attempt in its original mode.");
}

function sameWorkbookReferences(planned: PlannedRun["workbookReferences"], retained: RunRecord["input"]["workbookReferences"]) {
  if (planned === undefined) return retained === undefined || retained.length === 0;
  if (retained === undefined) return planned.length === 0;
  return same(planned, retained);
}

function sourceEntry(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor) {
  if (descriptor.canonicalInput !== StandaloneOcrCanonicalInput || run.envelope.parent !== undefined
    || descriptor.version !== run.envelope.descriptorVersion || descriptor.contractFingerprint !== run.envelope.contractFingerprint
    || run.input.parsed.schemaHash !== deriveSchemaHash(descriptor.canonicalInput, "output")
    || retainedRunProtectedBindings(run).length !== 0) return unavailable();
  const { plan, command } = authenticateRootRun(repositories, run);
  const entry = plan.planned.find(({ itemId }) => itemId === run.envelope.itemId);
  if (command.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || plan.testSubject !== undefined || plan.dryRun !== run.envelope.dryRun
    || entry === undefined || !same(entry.input, run.input.parsed)
    || !sameWorkbookReferences(entry.workbookReferences, run.input.workbookReferences)) return unavailable();
  return StandaloneOcrCanonicalValue.parse(run.input.parsed.value);
}

function missingPdf(error: unknown, document: ArtifactRef) {
  return error instanceof Error && "code" in error && error.code === "ENOENT" && "syscall" in error && error.syscall === "open"
    && "path" in error && typeof error.path === "string" && basename(error.path) === `${document.sha256}.artifact`;
}

function verifyPdf(repositories: AuthorityRepositories, { document, fileName }: CanonicalInput, verify: VerifyOcrRerunPdf | undefined,
  retained: boolean) {
  const upload = repositories.ocrReviews.source(document.id);
  if (verify === undefined || upload === undefined) return unavailable();
  if (upload.uploadedBy !== LOCAL_OPERATOR_ACTOR_ID || upload.fileName !== fileName || !same(upload.artifact, document)) {
    if (retained) throw new Error("Standalone OCR retained PDF upload binding is inconsistent.");
    return unavailable();
  }
  try {
    verify(document);
  } catch (error) {
    if (missingPdf(error, document)) return unavailable();
    throw error;
  }
}

export function verifyInterruptedStandaloneOcrPdf(repositories: AuthorityRepositories, run: RunRecord,
  descriptor: AnyWorkflowDescriptor, verify: VerifyOcrRerunPdf | undefined) {
  readEvidence(() => verifyPdf(repositories, sourceEntry(repositories, run, descriptor), verify, true));
}

function verifyPlannedPdfs(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor,
  plan: StartPlanRecord, verify: VerifyOcrRerunPdf | undefined) {
  if (plan.rerun !== undefined) {
    const source = repositories.runs.get(plan.rerun.source.runId);
    if (source === undefined) return unavailable();
    if (isCompletedStandaloneOcr(descriptor, source)) return;
    if (plan.rerun.continuation !== undefined) return verifyInterruptedStandaloneOcrPdf(repositories, source, descriptor, verify);
    if (plan.planned.length !== 1) return unavailable();
    return assertStandaloneOcrRerunPlan(repositories, source, descriptor, { entry: plan.planned[0], dryRun: plan.dryRun, verify });
  }
  for (const { input } of plan.planned) verifyPdf(repositories, StandaloneOcrCanonicalValue.parse(input.value), verify, false);
}

export function standaloneOcrStartActorRefusal(descriptor: AnyWorkflowDescriptor, plan: StartPlanRecord, actor: string) {
  if (descriptor.canonicalInput === StandaloneOcrCanonicalInput && (actor !== LOCAL_OPERATOR_ACTOR_ID || actor !== plan.plannedBy))
    return "Standalone OCR requires the local operator who reviewed this plan.";
}

export function standaloneOcrStartPdfRefusal(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor,
  plan: StartPlanRecord, verify: VerifyOcrRerunPdf | undefined): string | undefined {
  if (descriptor.canonicalInput !== StandaloneOcrCanonicalInput || plan.planned.length === 0) return;
  try {
    readEvidence(() => verifyPlannedPdfs(repositories, descriptor, plan, verify));
  } catch (error) {
    if (!(error instanceof StandaloneOcrRerunRefusedError)) throw error;
    return plan.rerun === undefined
      ? "The uploaded PDF could not be verified. Select an available PDF and open Start again."
      : "The original uploaded PDF could not be verified. Open Rerun again when the PDF is available.";
  }
}

function rosterMetadata(repositories: AuthorityRepositories, run: RunRecord, input: CanonicalInput) {
  const references = run.input.workbookReferences;
  if (input.rosterMode === "none") {
    if ((references !== undefined && references.length > 0) || input.roster !== null || input.rosterChoice !== "not-required") return unavailable();
    return [];
  }
  if (input.roster === null || references === undefined || references.length === 0) return unavailable();
  const capture = createWorkbookReferenceCapture(repositories.workbooks);
  const metadata = references.map(bound => {
    const retained = parseCurrentRunWorkbookReference(bound);
    if (retained === undefined || !("mode" in retained.request) || retained.request.typeId !== OCR_ROSTER_TYPE_ID) return unavailable();
    const { request } = retained;
    let snapshot;
    try {
      snapshot = capture({ ...request, kind: "selected-source", keyFieldId: "eid", writableFields: [], keys: [] });
    } catch (error) {
      if (error instanceof WorkbookLibraryError && (error.code === "WORKBOOK_NOT_FOUND" || error.code === "WORKBOOK_VERSION_CONFLICT"
        || error.code === "WORKBOOK_INVALID" && error.cause === undefined)) return unavailable();
      throw error;
    }
    if (!same(bindRunWorkbookReference(request, snapshot), bound)) return unavailable();
    return { typeId: request.typeId, libraryId: snapshot.libraryId, sheetId: request.sheetId, version: snapshot.version };
  });
  const { roster, conflicts } = bindOcrRoster(references, input.roster.readAt);
  if (!same(roster, input.roster) || input.rosterChoice !== (conflicts.size > 0 ? "required" : "not-required")) return unavailable();
  return metadata;
}

export function standaloneOcrSourceEvidence(repositories: AuthorityRepositories, run: RunRecord,
  descriptor: AnyWorkflowDescriptor, verify: VerifyOcrRerunPdf | undefined) {
  return readEvidence(() => {
    const input = sourceEntry(repositories, run, descriptor);
    verifyPdf(repositories, input, verify, true);
    return { input, spreadsheets: rosterMetadata(repositories, run, input) };
  });
}

function originalInput({ readingId: _readingId, roster, ...input }: CanonicalInput) {
  return { ...input, roster: roster === null ? null : { ...roster, readAt: null } };
}

function readingUsed(repositories: AuthorityRepositories, workflows: readonly string[], matchKey: string) {
  const items = workflows.map(workflow => ({ workflow, itemId: deriveItemId(workflow, matchKey) }));
  return items.some(item => repositories.runs.listByItem(item).length > 0)
    || repositories.deletedRuns.list().some(deleted => items.some(item =>
      item.workflow === deleted.workflow && item.itemId === deleted.itemId));
}

const USED_READING = "This reading ID was already used for this PDF and form.";

export function standaloneOcrStartReadingRefusal(repositories: AuthorityRepositories, descriptor: AnyWorkflowDescriptor,
  plan: StartPlanRecord): string | undefined {
  if (descriptor.canonicalInput !== StandaloneOcrCanonicalInput || plan.rerun?.continuation !== undefined || plan.planned.length === 0) return;
  const reader = descriptorRuntimeNodes(descriptor).find(node => node.kind === "child-run" && node.edgeId === "document-ocr");
  if (reader?.kind !== "child-run") throw new Error("Standalone OCR admission requires its document reader.");
  const source = plan.rerun === undefined ? undefined : repositories.runs.get(plan.rerun.source.runId);
  const planning = workflowPlanning(descriptor);
  const completedKey = source !== undefined && isCompletedStandaloneOcr(descriptor, source)
    ? planning.matchKey(StandaloneOcrCanonicalValue.parse(source.input.parsed.value)) : undefined;
  if (plan.planned.some(({ input }) => {
    const matchKey = planning.matchKey(input.value);
    return matchKey === completedKey || readingUsed(repositories, [descriptor.id, reader.target.id], matchKey);
  })) {
    return `${USED_READING} Reopen ${plan.rerun === undefined ? "Start" : "Rerun"} to start a fresh reading.`;
  }
}

export function assertStandaloneOcrRerunPlan(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor,
  { entry, dryRun, verify }: { entry: PlannedRun; dryRun: StartPlanRecord["dryRun"]; verify?: VerifyOcrRerunPdf | undefined }) {
  const { input } = standaloneOcrSourceEvidence(repositories, run, descriptor, verify);
  const next = StandaloneOcrCanonicalValue.safeParse(entry.input.value);
  const { protectedBindings } = entry.input;
  if (!next.success || dryRun !== run.envelope.dryRun || (protectedBindings !== undefined && protectedBindings.length > 0)
    || !same(originalInput(next.data), originalInput(input))
    || !sameWorkbookReferences(entry.workbookReferences, run.input.workbookReferences)) return unavailable();
}
