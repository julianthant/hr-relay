import type { ArtifactRef } from "../../../models/artifacts/artifacts.js";
import { bindRunWorkbookReference, parseCurrentRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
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
import { workflowPlanning, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { authenticateRootRun } from "../../storage/sqlite/delegation-root-authority.js";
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

export function isCompletedStandaloneOcr(run: RunRecord): boolean {
  return run.envelope.workflow === "standalone-ocr" && run.lifecycle.state === "terminal" && run.lifecycle.outcome === "done";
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
    || !same(entry.workbookReferences ?? [], run.input.workbookReferences ?? [])) return unavailable();
  return StandaloneOcrCanonicalValue.parse(run.input.parsed.value);
}

function verifyPdf(repositories: AuthorityRepositories, { document }: CanonicalInput, verify: VerifyOcrRerunPdf | undefined) {
  const upload = repositories.ocrReviews.source(document.id);
  if (verify === undefined || upload?.uploadedBy !== LOCAL_OPERATOR_ACTOR_ID || !same(upload.artifact, document)) return unavailable();
  verify(document);
}

function rosterMetadata(repositories: AuthorityRepositories, run: RunRecord, input: CanonicalInput) {
  const references = run.input.workbookReferences ?? [];
  if (input.rosterMode === "none") {
    if (references.length !== 0 || input.roster !== null || input.rosterChoice !== "not-required") return unavailable();
    return [];
  }
  if (input.roster === null || references.length === 0) return unavailable();
  const capture = createWorkbookReferenceCapture(repositories.workbooks);
  const metadata = references.map(bound => {
    const retained = parseCurrentRunWorkbookReference(bound);
    if (retained === undefined || !("mode" in retained.request) || retained.request.typeId !== OCR_ROSTER_TYPE_ID) return unavailable();
    const { request } = retained;
    const snapshot = capture({ ...request, kind: "selected-source", keyFieldId: "eid", writableFields: [], keys: [] });
    if (!same(bindRunWorkbookReference(request, snapshot), bound)) return unavailable();
    return { typeId: request.typeId, libraryId: snapshot.libraryId, sheetId: request.sheetId, version: snapshot.version };
  });
  const { roster, conflicts } = bindOcrRoster(references, input.roster.readAt);
  if (!same(roster, input.roster) || input.rosterChoice !== (conflicts.size > 0 ? "required" : "not-required")) return unavailable();
  return metadata;
}

export function completedStandaloneOcrEvidence(repositories: AuthorityRepositories, run: RunRecord,
  descriptor: AnyWorkflowDescriptor, verify: VerifyOcrRerunPdf | undefined) {
  try {
    const input = sourceEntry(repositories, run, descriptor);
    verifyPdf(repositories, input, verify);
    return { input, spreadsheets: rosterMetadata(repositories, run, input) };
  } catch {
    return unavailable();
  }
}

function originalInput({ readingId: _readingId, roster, ...input }: CanonicalInput) {
  return { ...input, roster: roster === null ? null : { ...roster, readAt: null } };
}

function readingUsed(repositories: AuthorityRepositories, matchKey: string) {
  const items = ["standalone-ocr", "ocr"].map(workflow => ({ workflow, itemId: deriveItemId(workflow, matchKey) }));
  return items.some(item => repositories.runs.listByItem(item).length > 0)
    || repositories.deletedRuns.list().some(deleted => items.some(item =>
      item.workflow === deleted.workflow && item.itemId === deleted.itemId));
}

const USED_READING = "This reading ID was already used for this PDF and form.";

export function standaloneOcrStartReadingRefusal(repositories: AuthorityRepositories, plan: StartPlanRecord): string | undefined {
  if (plan.workflowId === "standalone-ocr" && plan.rerun === undefined
    && plan.planned.some(({ matchKey }) => readingUsed(repositories, matchKey))) {
    return `${USED_READING} Reopen Start to start a fresh reading.`;
  }
}

export function assertCompletedStandaloneOcrPlan(repositories: AuthorityRepositories, run: RunRecord, descriptor: AnyWorkflowDescriptor,
  { entry, dryRun, verify }: { entry: PlannedRun; dryRun: StartPlanRecord["dryRun"]; verify?: VerifyOcrRerunPdf | undefined }) {
  const { input } = completedStandaloneOcrEvidence(repositories, run, descriptor, verify);
  const next = StandaloneOcrCanonicalValue.safeParse(entry.input.value);
  if (!next.success || dryRun !== run.envelope.dryRun || (entry.input.protectedBindings?.length ?? 0) > 0
    || !same(originalInput(next.data), originalInput(input))
    || !same(entry.workbookReferences ?? [], run.input.workbookReferences ?? [])) return unavailable();
  if (next.data.readingId === input.readingId || readingUsed(repositories, workflowPlanning(descriptor).matchKey(next.data))) {
    throw new StandaloneOcrRerunRefusedError(`${USED_READING} Reopen Rerun to start a fresh reading.`);
  }
}
