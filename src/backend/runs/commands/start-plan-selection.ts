import { parseRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import { z } from "zod";
import { sourceBrowserMode } from "../start/rerun-values.js";
import { hasProtectedWorkbookReference } from "../start/protected-input.js";
import { failureCorrectionSubmission, gateCorrectionSubmission } from "../start/failure-correction.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { RunRecord } from "../../../models/run/record.js";
import { type StartPlanIngress } from "../../../models/dashboard/start-plan.js";
import { type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { validateRerunSourcePlan, RerunRefusedError } from "../start/rerun-source.js";
import { type PlannedRun, type StartPlanRecord } from "../../../models/run/start-plan.js";
import { StartStepOmissionRefusedError, resolveStartStepOmissions } from "../start/step-selection.js";
import { isInterruptedRerunSource } from "../start/recovery-plan.js";
import type { StartPlanServiceDeps } from "./start-plan-service.js";
import { isCompletedStandaloneOcr } from "../start/standalone-ocr-rerun.js";

interface RerunInput {
  readonly input: RunRecord["input"]["parsed"];
  readonly testSubject: string | undefined;
  readonly submissions?: StartPlanIngress["submissions"];
  readonly interruptedRun?: RunRecord;
  readonly canaryRun?: RunRecord;
  readonly stepOmissions?: StartPlanRecord["stepOmissions"];
  readonly supersedeRunId?: string;
}

export function assertRetainedCanaryInputs(descriptor: AnyWorkflowDescriptor, source: RunRecord, planned: PlannedRun): void {
  const pdf = descriptor.surfaces.uploadRun?.pdfInput;
  const batchPdf = pdf !== undefined && "documentsField" in pdf;
  if (pdf !== undefined) {
    const fields = batchPdf ? [pdf.documentsField] : [pdf.documentField, pdf.fileNameField, pdf.readingIdField, "reading"];
    const input = z.record(z.string(), JsonValueSchema);
    const prior = input.parse(source.input.parsed.value), next = input.parse(planned.input.value);
    if (fields.some(field => canonicalJsonStringify(prior[field] ?? null) !== canonicalJsonStringify(next[field] ?? null)))
      throw new RerunRefusedError("invalid-value", "A test subject rerun keeps the original PDF inputs.");
  }
  if (batchPdf || hasProtectedWorkbookReference(source.input.parsed.protectedBindings)) {
    const required = (references: RunRecord["input"]["workbookReferences"]) => (references ?? [])
      .filter(reference => parseRunWorkbookReference(reference).request.typeId === descriptor.workbookReference?.id);
    if (canonicalJsonStringify(required(source.input.workbookReferences)) !== canonicalJsonStringify(required(planned.workbookReferences)))
      throw new RerunRefusedError("invalid-value", "A test subject rerun keeps the original workbook references.");
  }
}

function assertInterruptedSource(run: RunRecord, rerunSource: NonNullable<StartPlanIngress["rerunSource"]>,
  descriptor: AnyWorkflowDescriptor, ingress: StartPlanIngress) {
  if (run.version !== rerunSource.expectedVersion) throw new RerunRefusedError("source-stale", "Rerun source revision changed; replan");
  if (run.envelope.workflow !== descriptor.id || run.envelope.descriptorVersion !== descriptor.version
    || run.envelope.contractFingerprint !== descriptor.contractFingerprint)
    throw new RerunRefusedError("schema-mismatch", "Interrupted rerun requires the original workflow contract.");
  if (ingress.submissions.length !== 0 || (ingress.workbookReferences?.length ?? 0) > 0)
    throw new RerunRefusedError("invalid-value", "Interrupted rerun uses the original input and workbook references.");
  if (ingress.dryRun !== run.envelope.dryRun) throw new RerunRefusedError("invalid-value", "Interrupted rerun keeps the original dry-run setting.");
  if (ingress.stepOmissions !== undefined) throw new RerunRefusedError("invalid-value", "Interrupted rerun keeps the original manual values.");
}

function assertCompletedOcrSelection(run: RunRecord, ingress: StartPlanIngress, source: NonNullable<StartPlanIngress["rerunSource"]>) {
  if (run.version !== source.expectedVersion) throw new RerunRefusedError("source-stale", "Rerun source revision changed; replan");
  if (ingress.submissions.length !== 1 || ingress.dryRun !== run.envelope.dryRun || ingress.stepOmissions !== undefined
    || source.failureCorrection !== undefined || source.gateCorrection !== undefined || (source.copiedFrom?.length ?? 0) > 0)
    throw new RerunRefusedError("invalid-value", "Completed Standalone OCR requires one new review attempt in its original mode.");
}

function rerunInput(deps: StartPlanServiceDeps, ingress: StartPlanIngress, descriptor: AnyWorkflowDescriptor) {
  const rerunSource = ingress.rerunSource;
  return rerunSource === undefined ? undefined : deps.authority.withAuthorityTransaction((repositories): RerunInput => {
    if (repositories.deletedRuns.get(rerunSource.runId) !== undefined) throw new RerunRefusedError("target-deleted", "Rerun source was deleted");
    const run = repositories.runs.get(rerunSource.runId);
    if (run === undefined) throw new RerunRefusedError("target-not-found", "Rerun source does not exist");
    if (descriptor.id === "standalone-ocr" && isCompletedStandaloneOcr(run)) assertCompletedOcrSelection(run, ingress, rerunSource);
    const testSubject = validateRerunSourcePlan(repositories, run)?.testSubject;
    if (testSubject !== undefined && !ingress.dryRun)
      throw new RerunRefusedError("invalid-value", "A test subject can only be rerun as a dry run.");
    const retained = { input: run.input.parsed, testSubject, ...(testSubject === undefined ? {} : { canaryRun: run }) };
    if (isInterruptedRerunSource(repositories, run)) {
      assertInterruptedSource(run, rerunSource, descriptor, ingress);
      return { ...retained, stepOmissions: run.envelope.stepOmissions, interruptedRun: run };
    }
    if (ingress.submissions.length === 0) throw new RerunRefusedError("invalid-value", "Provide the input for this rerun.");
    const correction = rerunSource.failureCorrection;
    if (rerunSource.gateCorrection !== undefined) {
      return { ...retained, submissions: [gateCorrectionSubmission(descriptor, run, ingress, sourceBrowserMode(repositories, run))],
        stepOmissions: run.envelope.stepOmissions, supersedeRunId: run.envelope.runId };
    }
    if (correction === undefined) return retained;
    const submission = failureCorrectionSubmission(descriptor, run, repositories.failures.get(correction.failureId), { request: ingress, sourceBrowserMode: sourceBrowserMode(repositories, run) });
    return { ...retained, submissions: [submission], stepOmissions: run.envelope.stepOmissions };
  });
}

function assertCorrectionInputs(ingress: StartPlanIngress, descriptor: AnyWorkflowDescriptor, source: RerunInput | undefined) {
  for (const submission of ingress.submissions) for (const correction of [...descriptor.failureCorrections ?? [], ...descriptor.gateCorrections ?? []]) {
    if (descriptor.surfaces?.inputRun?.parser.rules.some(rule => rule.emit === correction.inputField)) continue;
    const object = z.record(z.string(), JsonValueSchema).safeParse(submission);
    const prior = source === undefined ? undefined : z.record(z.string(), JsonValueSchema).parse(source.input.value);
    if (object.success && Object.hasOwn(object.data, correction.inputField)
      && prior?.[correction.inputField] !== object.data[correction.inputField]) {
      throw new RerunRefusedError("invalid-value", "This input can only be entered through its correction action");
    }
  }
}

export function startSelection(deps: StartPlanServiceDeps, ingress: StartPlanIngress, descriptor: AnyWorkflowDescriptor) {
  assertSubmittedSelection(ingress, descriptor);
  const rerunSource = ingress.rerunSource;
  const source = rerunInput(deps, ingress, descriptor);
  const submissions = source?.submissions ?? ingress.submissions;
  const stepOmissions = source?.interruptedRun !== undefined ? source.stepOmissions : resolveStartStepOmissions(descriptor, ingress.selectedStepKeys,
    source?.stepOmissions ?? ingress.stepOmissions, submissions.length === 1 ? submissions[0] : undefined);
  assertSelection(ingress, descriptor, stepOmissions);
  if (rerunSource?.failureCorrection === undefined && rerunSource?.gateCorrection === undefined) {
    assertCorrectionInputs(ingress, descriptor, source);
  }
  return { source, submissions, stepOmissions };
}

function assertSelection(ingress: StartPlanIngress, descriptor: AnyWorkflowDescriptor, stepOmissions: ReturnType<typeof resolveStartStepOmissions>) {
  if (ingress.rerunSource === undefined && ingress.selectedStepKeys?.length === 0 && !descriptor.stepOmissions.some(spec =>
    (spec.stop !== undefined || descriptor.timeline.length === 1
      && (spec.bindInput !== undefined || spec.off === "values" && Object.keys(spec.produces).length > 0))
    && stepOmissions?.some(entry => entry.workflow === undefined && entry.step === spec.step))) {
    throw new StartStepOmissionRefusedError("selection-invalid", "Select at least one step to start.");
  }
}

function assertSubmittedSelection(ingress: StartPlanIngress, descriptor: AnyWorkflowDescriptor) {
  if (ingress.stepOmissions?.some(({ facts }) => Object.keys(facts).length > 0) === true && ingress.submissions.length !== 1) {
    throw new StartStepOmissionRefusedError(
      "single-subject-only",
      `${descriptor.id} typed step values require exactly one submission; this plan carries ${String(ingress.submissions.length)}`,
    );
  }
  const sourceSelection = ingress.rerunSource?.selectedStepKeys;
  if (sourceSelection !== undefined && JSON.stringify(sourceSelection) !== JSON.stringify(ingress.selectedStepKeys)) {
    throw new Error("Rerun source selection must equal submitted selection");
  }
}
