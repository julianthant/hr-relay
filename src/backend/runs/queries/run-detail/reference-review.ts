import { dateEvidence } from "../../../../rules/work-study/eligibility.js";
import { AssignmentSchema, DATE_REVIEW, WorkStudyDateDecision } from "../../../../models/systems/ucpath/read-work-study-assignment.js";
import type { IdentityGateAnswerResolution } from "../../commands/operator-command-ingress.js";
import type { CommandRequest, GateArmAnswerRequest } from "../../../../rules/commands/commands.js";
import { parseCommand } from "../../../../rules/commands/parse-command.js";
import { retainedRunProtectedBindings } from "../../../../models/write-safety/protected-input.js";
import type { z } from "zod";
import { ONBOARDING_WRITE_REVIEW_GATE } from "../../../../models/workflows/onboarding/read-write-plan.js";
import { CompareReferenceFields, REFERENCE_CHECK_ID, ReferenceReviewSchema, referenceComparisonForGate, type ReferenceMismatch } from "../../../../models/processing/workbooks/reference-fields.js";
import { spreadsheetField } from "../../../../models/fields/workbook-fields.js";
import { findGateDecision } from "../../../../models/trust/gate-decisions.js";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunDetailQueryDeps } from "../run-detail-types.js";
import { requireTrustRun } from "../../trust/run-reader.js";
import { deriveSchemaHash } from "../../../../models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { RunDecisionWire } from "../../../../models/dashboard/run-decision.js";
import { REFERENCE_CHECK_REVIEW_TEXT } from "../../decisions/decision-catalog.js";
import { projectDecision, rowActionOption } from "../../decisions/project-decision.js";
import { hasProtectedWorkbookReference } from "../../start/protected-input.js";
import { runCanaryValueTest } from "../../projections/served-run-projection.js";
import { references } from "../../workbook-references.js";
import { parseCurrentRunWorkbookReference } from "../../../../models/dashboard/workbooks.js";
import { historicalWorkbookSelection } from "../../../../models/dashboard/workbooks-historical.js";
import { currentWorkbookAtRevision } from "../../../workbooks/workbook-library-service.js";
import { WorkbookLibraryError } from "../../../workbooks/workbook-library-error.js";

import { hireReviewCheckpoint, hireReviewFacts, hireReviewDecision, resolveHireAnswer } from "./hire-review.js";

export function reviewBeforeWriteDecision(deps: RunDetailQueryDeps, authority: RunRecord, gateId: string): RunDecisionWire | undefined {
  const arms = findGateDecision(authority.envelope.workflow, gateId)?.arms;
  if (gateId === DATE_REVIEW && arms !== undefined) {
    const job = hireReviewCheckpoint(deps, authority, "active-status", { schema: AssignmentSchema, ownAttempt: true });
    if (!job?.correction) return undefined;
    return referenceReviewDecision(deps, authority, arms, { gateId, title: "Use the verified hire date?",
      context: "PayPath rejected the requested date before submission. Cancel to stop without filing.",
      strip: { label: "Effective date", value: job.requestedDate, outcome: job.hireDate } });
  }
  const comparison = referenceComparisonForGate(gateId);
  if (comparison !== undefined && arms !== undefined) {
    return referenceDecision(deps, authority, { gateId, comparison, arms });
  }
  if (gateId !== ONBOARDING_WRITE_REVIEW_GATE || arms === undefined) return undefined;
  const review = hireReviewFacts(deps, authority);
  return review === undefined ? undefined
    : hireReviewDecision(review.mode, review.match, review.plan.employee, {
      arms, gateId, expectedVersion: authority.version,
      protectedRoster: hasProtectedWorkbookReference(retainedRunProtectedBindings(authority)),
    });
}

function referenceDecision(deps: RunDetailQueryDeps, authority: RunRecord,
  { gateId, comparison, arms }: { gateId: string; comparison: string; arms: Parameters<typeof referenceReviewDecision>[2] }) {
  const check = hireReviewCheckpoint(deps, authority, comparison, { schema: CompareReferenceFields.output, ownAttempt: true });
  const privateValue = runCanaryValueTest(authority, id => deps.authority.getRun(id));
  const show = (value: string) => privateValue(value) ? "Protected value" : value;
  if (check === undefined) return undefined;
  const mismatch = check.mismatches[0];
  if (mismatch !== undefined) {
    const source = referenceWorkbookName(deps, authority, mismatch.source);
    return referenceReviewDecision(deps, authority, arms, { gateId, ...referenceMismatchDetail({ ...mismatch, source }, check.mismatches.length, show) });
  }
  const lines = referenceLines(check, authority, show);
  if (lines.length === 0) return undefined;
  return referenceReviewDecision(deps, authority, arms, { gateId, title: REFERENCE_CHECK_REVIEW_TEXT.title, context: lines.join("\n") });
}

function referenceLines(check: z.infer<typeof CompareReferenceFields.output>, authority: RunRecord, show: (value: string) => string) {
  const lines = (check.missingRows ?? []).map(sheet => `Not in ${show(sheet)}`);
  if (check.missingKey !== undefined) {
    lines.push(`${spreadsheetField(check.missingKey).label} is unavailable. The selected worksheets could not be checked.`);
  }
  if (check.captured === null && check.review === true && lines.length === 0) {
    const typed = authority.envelope.stepOmissions?.find(entry => entry.workflow === undefined && entry.step === REFERENCE_CHECK_ID)?.facts.referenceResult;
    if (typed === "Unconfirmed" || typed === "Not checked") lines.push(`Reference spreadsheet result: ${typed}`);
  }
  return lines;
}

function referenceMismatchDetail(mismatch: ReferenceMismatch, count: number, show: (value: string) => string) {
  const label = spreadsheetField(mismatch.field).label;
  return {
    title: count === 1 ? `${label} differs from the spreadsheet` : `${String(count)} values differ from the spreadsheet`,
    context: `${show(mismatch.source)} › ${show(mismatch.sheet)}, row ${String(mismatch.row)}`,
    strip: { label, value: show(mismatch.actual), outcome: `Spreadsheet: ${show(mismatch.expected) || "Blank"}` },
  };
}

function referenceWorkbookName(deps: RunDetailQueryDeps, run: RunRecord, source: string): string {
  if (!/^[0-9a-f]{64}\//u.test(source)) return source;
  const binding = references(run).find(({ digest, value }) =>
    value.snapshot.worksheets.some(({ sheetId }) => source === `${digest}/${sheetId}`));
  const workbooks = deps.canonical?.database.authority.workbooks;
  if (binding === undefined || workbooks === undefined) throw new WorkbookLibraryError("WORKBOOK_NOT_FOUND");
  const { libraryId, version } = binding.value.snapshot;
  if (parseCurrentRunWorkbookReference(binding.bound) !== undefined) return currentWorkbookAtRevision(workbooks, libraryId, version).workbook.name;
  const versionId = historicalWorkbookSelection(binding.bound);
  const name = versionId === undefined ? undefined : workbooks.runVersion(libraryId, versionId)?.workbook.name;
  if (name === undefined) throw new WorkbookLibraryError("WORKBOOK_NOT_FOUND");
  return name;
}

function referenceReviewDecision(deps: RunDetailQueryDeps, authority: RunRecord, arms: readonly Readonly<{ value: string; label: string; hint?: string }>[],
  { gateId, ...detail }: Readonly<{ gateId: string } & Pick<RunDecisionWire, "title" | "context" | "strip">>): RunDecisionWire {
  const send = (arm: string) => ({ via: "gate-arm" as const, gateNodeId: gateId, expectedVersion: authority.version, arm });
  return projectDecision("review-before-write", [
    ...arms.map(arm => ({ id: arm.value, label: arm.label, hint: arm.hint, send: send(arm.value) })),
    ...rowActionOption("cancel-run", "cancel", deps.projection.queueSurface(authority.envelope.runId)?.actions),
  ], detail);
}

function resolveReferenceReviewAnswer(deps: RunDetailQueryDeps, answer: GateArmAnswerRequest, journaled: CommandRequest | undefined): IdentityGateAnswerResolution {
  const refused = (code: "invalid-state" | "command-divergent", message: string) => ({ state: "refused" as const, code, message });
  if (journaled !== undefined) {
    return journaled.family === "gate" && journaled.type === "resolve-gate" && canonicalJsonStringify(journaled.target) === canonicalJsonStringify(answer.target)
      && answer.payload.arm === "continue" && answer.payload.rowId === undefined
      ? { state: "accepted", request: journaled }
      : refused("command-divergent", "command-divergent: this command was already used for a different answer");
  }
  const authority = requireTrustRun(deps.runReader, answer.target.runId);
  const gateId = String(answer.target.gateId);
  if (authority.lifecycle.state !== "parked-gate" || authority.lifecycle.gateId !== gateId
    || authority.version !== answer.target.expectedVersion || answer.payload.arm !== "continue" || answer.payload.rowId !== undefined) return refused("invalid-state", REFERENCE_CHECK_REVIEW_TEXT.stale);
  const { commandId, requestedAt, requestedBy, source, target } = answer;
  if (gateId === DATE_REVIEW) {
    const job = hireReviewCheckpoint(deps, authority, "active-status", { schema: AssignmentSchema, ownAttempt: true });
    if (!job?.correction) return refused("invalid-state", "The verified hire date is unavailable.");
    return { state: "accepted", request: parseCommand({ commandId, requestedAt, requestedBy, source, family: "gate", type: "resolve-gate", target,
      payload: { result: { schemaHash: deriveSchemaHash(WorkStudyDateDecision, "output"), value: { decision: "continue", evidenceDigest: dateEvidence(job) } } } }) };
  }
  return { state: "accepted", request: parseCommand({ commandId, requestedAt, requestedBy, source, family: "gate", type: "resolve-gate",
    target, payload: { result: { schemaHash: deriveSchemaHash(ReferenceReviewSchema, "output"), value: { decision: "continue" } } } }) };
}

export function resolveGateArmAnswer(deps: RunDetailQueryDeps, answer: GateArmAnswerRequest, journaled: CommandRequest | undefined): IdentityGateAnswerResolution {
  if (String(answer.target.gateId) === DATE_REVIEW || referenceComparisonForGate(answer.target.gateId) !== undefined)
    return resolveReferenceReviewAnswer(deps, answer, journaled);
  return resolveHireAnswer(deps, answer, journaled);
}
