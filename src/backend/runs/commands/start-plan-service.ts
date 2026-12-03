import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { parseRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import { z } from "zod";
import { sourceBrowserMode } from "../start/rerun-values.js";
import { hasProtectedWorkbookReference } from "../start/protected-input.js";
import { failureCorrectionSubmission, gateCorrectionSubmission } from "../start/failure-correction.js";
import { canonicalJsonStringify, JsonValueSchema } from "../../../rules/validation/canonical-json.js";
import type { RunRecoveryMode } from "../../../models/run/envelope.js";
import type { RunRecord } from "../../../models/run/record.js";
import { workflowPreflightScope } from "../start/preflight-scope.js";
import type { PreflightAdmission } from "../../../rules/preflight/preflight-admission.js";
import { reviewedRunSettingsCurrent, selectNewRunIdentity } from "../settings/run-settings.js";
import type { ProtectedInputBinding } from "../../../models/write-safety/protected-input.js";
import type { ProtectedSecretSource } from "../../../models/config/secrets.js";

import { StartPlanIngressSchema, StartPlanWireSchema, type StartPlanIngress, type StartPlanWire } from "../../../models/dashboard/start-plan.js";
import { descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../workflow-kit/workflow.js";
import { isOrdinaryPersonLookupCanary } from "../../../models/config/test-data.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { IdFactory } from "../../../rules/identity/identifiers.js";
import type { AuthorityRepositories } from "../../storage/sqlite/authority-repositories.js";
import { buildRerunPlan, previewRerunWarnings } from "../start/rerun.js";
import { validateRerunSourcePlan, RerunRefusedError } from "../start/rerun-source.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema, type RerunWarningWire } from "../../../models/dashboard/rerun-warning.js";
import { projectRerunPlanForOperator } from "../../../models/run/rerun.js";
import { StartPlanRecordSchema, derivePlannedInputFingerprint, type PlannedRun, type StartPlanRecord } from "../../../models/run/start-plan.js";
import { dryRunRefusalMessage, planStart, supportsDryRun, type ActiveStartConflict, type StartPlannerDeps } from "../start/plan.js";
import { StartStepOmissionRefusedError, applyStartStepSelection, resolveStartStepOmissions } from "../start/step-selection.js";
import { TargetNotFoundError } from "./refusals.js";
import { isInterruptedRerunSource } from "../start/recovery-plan.js";
import { assertOcrStartReady, requiresOcrForStart } from "../start/ocr-readiness.js";

export type { StartPlanWire } from "../../../models/dashboard/start-plan.js";

export interface StartPlanServiceDeps {
  readonly workbooks?: StartPlannerDeps["workbooks"];
  readonly preflight?: PreflightAdmission;
  readonly ocrProviderAvailable?: () => boolean;
  readonly prepareOcrProvider?: (signal: AbortSignal) => Promise<void>;
  readonly recovery?: RunRecoveryMode;
  readonly protectedSecrets?: ProtectedSecretSource;
  /** Internal test admission only; never accepted by the public ingress schema. */
  readonly protectedSubmissionBindings?: readonly ProtectedInputBinding[];
  readonly admitTestSubject?: (ingress: StartPlanIngress, signal: AbortSignal) => Promise<Readonly<{
    ingress: StartPlanIngress;
    bindings: readonly ProtectedInputBinding[];
  }>>;
  readonly authority: {
    withAuthorityTransaction<Result>(work: (repositories: AuthorityRepositories) => Result): Result;
  };
  readonly authorityRead: StartPlannerDeps["authority"] & Readonly<{
    evidenceSchemaHash?: EvidenceSchemaReader;
    authority: Readonly<{ runs: Pick<AuthorityRepositories["runs"], "admission"> }>;
  }>;
  readonly descriptors: { resolve(workflowId: string): AnyWorkflowDescriptor | undefined };
  readonly clock: Clock;
  readonly ids: IdFactory;
  readonly planTtlMs: number;
  readonly configFingerprint: string;
  readonly configSnapshotId: string;
  readonly plannedBy: string;
}

export interface StartPlanService {
  previewWarnings(input: unknown): RerunWarningWire;
  prepare?(input: unknown, signal: AbortSignal): Promise<void>;
  prepareAndPlan?(input: unknown, signal: AbortSignal): Promise<StartPlanWire>;
  plan(input: unknown, onActiveConflict?: (conflict: ActiveStartConflict) => void): StartPlanWire;
}

interface RerunInput {
  readonly input: RunRecord["input"]["parsed"];
  readonly testSubject: string | undefined;
  readonly submissions?: StartPlanIngress["submissions"];
  readonly interruptedRun?: RunRecord;
  readonly canaryRun?: RunRecord;
  readonly stepOmissions?: StartPlanRecord["stepOmissions"];
  readonly supersedeRunId?: string;
}

function assertRetainedCanaryInputs(descriptor: AnyWorkflowDescriptor, source: RunRecord, planned: PlannedRun): void {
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

function assertTestSubjectWorkflow(ingress: StartPlanIngress, descriptor: AnyWorkflowDescriptor | undefined): void {
  if (descriptor === undefined) throw new TargetNotFoundError("Start workflow is not registered.");
  if (ingress.dryRun && !supportsDryRun(descriptor)) throw new RerunRefusedError("invalid-value", dryRunRefusalMessage(descriptor));
  if (!ingress.dryRun && descriptorRuntimeNodes(descriptor).some(node => node.kind === "transaction" || node.kind === "child-run"
    || (node.kind === "task" && node.dryRun === "stop-before-publish"))) {
    throw new RerunRefusedError("invalid-value", "Release Person Lookup requires a transaction-free workflow.");
  }
}

export function createStartPlanService(deps: StartPlanServiceDeps): StartPlanService {
  const assertAdmission = (runs: Pick<AuthorityRepositories["runs"], "admission"> = deps.authorityRead.authority.runs) => {
    if (runs.admission().state !== "open") throw new RerunRefusedError("invalid-state", "Relay is pausing work to quit.");
  };
  const scopeFor = (input: unknown) => {
    const ingress = StartPlanIngressSchema.parse(input);
    assertAdmission();
    const descriptor = deps.descriptors.resolve(ingress.workflowId);
    if (descriptor === undefined) throw new TargetNotFoundError("Preflight workflow is not registered.");
    const identity = deps.authority.withAuthorityTransaction(repositories => {
      assertAdmission(repositories.runs);
      repositories.runtimeConfig.requireSettingsCurrent();
      return selectNewRunIdentity(repositories, deps);
    });
    return workflowPreflightScope(descriptor, { ...identity, ...(ingress.requestedInstance === undefined ? {} : { resolvedInstance: ingress.requestedInstance }) });
  };
  const build = (input: unknown, testBindings?: readonly ProtectedInputBinding[], onActiveConflict?: (conflict: ActiveStartConflict) => void) => {
    const ingress = StartPlanIngressSchema.parse(input);
    if (ingress.testSubject !== undefined && testBindings === undefined)
      throw new RerunRefusedError("invalid-value", "Test subjects require dry-run Start admission.");
    assertAdmission();
    if (deps.preflight !== undefined) deps.preflight.assertReady(scopeFor(input));
    const descriptor = deps.descriptors.resolve(ingress.workflowId);
    if (descriptor === undefined) {
      throw new TargetNotFoundError(`workflow ${ingress.workflowId} is not registered; nothing to plan`);
    }

    if (ingress.stepOmissions?.some(({ facts }) => Object.keys(facts).length > 0) === true && ingress.submissions.length !== 1) {
      // Typed facts (a last day worked, a transaction number) describe ONE
      // subject; a plan that fans out to several would assert them for all.
      // A step done by hand carries none, so it may be off for every subject.
      throw new StartStepOmissionRefusedError(
        "single-subject-only",
        `${descriptor.id} typed step values require exactly one submission; this plan carries ${String(ingress.submissions.length)}`,
      );
    }
    const sourceSelection = ingress.rerunSource?.selectedStepKeys;
    if (sourceSelection !== undefined && JSON.stringify(sourceSelection) !== JSON.stringify(ingress.selectedStepKeys)) {
      throw new Error("Rerun source selection must equal submitted selection");
    }
    const rerunSource = ingress.rerunSource;
    const source = rerunSource === undefined ? undefined : deps.authority.withAuthorityTransaction((repositories): RerunInput => {
      if (repositories.deletedRuns.get(rerunSource.runId) !== undefined) throw new RerunRefusedError("target-deleted", "Rerun source was deleted");
      const run = repositories.runs.get(rerunSource.runId);
      if (run === undefined) throw new RerunRefusedError("target-not-found", "Rerun source does not exist");
      const testSubject = validateRerunSourcePlan(repositories, run)?.testSubject;
      if (testSubject !== undefined && !ingress.dryRun)
        throw new RerunRefusedError("invalid-value", "A test subject can only be rerun as a dry run.");
      const retained = { input: run.input.parsed, testSubject, ...(testSubject === undefined ? {} : { canaryRun: run }) };
      if (isInterruptedRerunSource(repositories, run)) {
        if (run.version !== rerunSource.expectedVersion) throw new RerunRefusedError("source-stale", "Rerun source revision changed; replan");
        if (run.envelope.workflow !== descriptor.id || run.envelope.descriptorVersion !== descriptor.version
          || run.envelope.contractFingerprint !== descriptor.contractFingerprint)
          throw new RerunRefusedError("schema-mismatch", "Interrupted rerun requires the original workflow contract.");
        if (ingress.submissions.length !== 0 || (ingress.workbookReferences?.length ?? 0) > 0)
          throw new RerunRefusedError("invalid-value", "Interrupted rerun uses the original input and workbook references.");
        if (ingress.dryRun !== run.envelope.dryRun) throw new RerunRefusedError("invalid-value", "Interrupted rerun keeps the original dry-run setting.");
        if (ingress.stepOmissions !== undefined) throw new RerunRefusedError("invalid-value", "Interrupted rerun keeps the original manual values.");
        return { ...retained, stepOmissions: run.envelope.stepOmissions, interruptedRun: run };
      }
      if (ingress.submissions.length === 0) throw new RerunRefusedError("invalid-value", "Provide the input for this rerun.");
      const correction = rerunSource.failureCorrection;
      if (rerunSource.gateCorrection !== undefined) {
        return { ...retained, submissions: [gateCorrectionSubmission(descriptor, run, ingress, sourceBrowserMode(repositories, run))],
          stepOmissions: run.envelope.stepOmissions, supersedeRunId: run.envelope.runId };
      }
      if (correction === undefined) return retained;
      const submission = failureCorrectionSubmission(descriptor, run, repositories.failures.get(correction.failureId), ingress, sourceBrowserMode(repositories, run));
      return { ...retained, submissions: [submission], stepOmissions: run.envelope.stepOmissions };
    });
    const submissions = source?.submissions ?? ingress.submissions;
    const stepOmissions = source?.interruptedRun !== undefined ? source.stepOmissions : resolveStartStepOmissions(descriptor, ingress.selectedStepKeys,
      source?.stepOmissions ?? ingress.stepOmissions, submissions.length === 1 ? submissions[0] : undefined);
    if (rerunSource === undefined && ingress.selectedStepKeys?.length === 0 && !descriptor.stepOmissions.some(spec =>
      (spec.stop !== undefined || descriptor.timeline.length === 1
        && (spec.bindInput !== undefined || spec.off === "values" && Object.keys(spec.produces).length > 0))
      && stepOmissions?.some(entry => entry.workflow === undefined && entry.step === spec.step))) {
      throw new StartStepOmissionRefusedError("selection-invalid", "Select at least one step to start.");
    }
    if (rerunSource?.failureCorrection === undefined && rerunSource?.gateCorrection === undefined) {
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
    const protectedSubmissionBindings = testBindings ?? deps.protectedSubmissionBindings;
    const testSubject = ingress.testSubject ?? source?.testSubject;
    let record = planStart(
      {
        authority: deps.authorityRead,
        ...(deps.workbooks === undefined ? {} : { workbooks: deps.workbooks }),
        ...(deps.protectedSecrets === undefined ? {} : { protectedSecrets: deps.protectedSecrets }),
        clock: deps.clock,
        ids: deps.ids,
        planTtlMs: deps.planTtlMs,
      },
      {
        descriptor,
        ...(ingress.workbookReferences === undefined ? {} : { workbookReferences: ingress.workbookReferences }),
        ...(protectedSubmissionBindings === undefined ? {} : { protectedSubmissionBindings }),
        ...(source === undefined ? {} : source.interruptedRun === undefined ? { retainedInputs: [source.input] } : { interruptedRun: source.interruptedRun }),
        ...(source?.supersedeRunId === undefined ? {} : { supersedeRunId: source.supersedeRunId }),
        submissions: submissions.map(submission =>
          applyStartStepSelection(descriptor, submission, ingress.selectedStepKeys, stepOmissions)),
        ...(ingress.requestedInstance === undefined ? {} : { requestedInstance: ingress.requestedInstance }),
        dryRun: ingress.dryRun,
        ...(testSubject === undefined ? {} : { testSubject }),
        browserMode: ingress.browserMode,
        captureBrowserScreenshots: ingress.captureBrowserScreenshots,
        ...(stepOmissions === undefined ? {} : { stepOmissions }),
        priority: ingress.priority,
        shape: "single",
        configFingerprint:deps.configFingerprint,
        configSnapshotId:deps.configSnapshotId,
        plannedBy: deps.plannedBy,
      },
      onActiveConflict,
    );
    const canaryRun = source?.canaryRun;
    if (canaryRun !== undefined && source?.interruptedRun === undefined) {
      for (const planned of record.planned) assertRetainedCanaryInputs(descriptor, canaryRun, planned);
    }
    if (deps.recovery !== undefined) record = StartPlanRecordSchema.parse({ ...record, recovery: deps.recovery });
    return { descriptor, ingress, record };
  };
  type Draft = ReturnType<typeof build>;
  const bind = (repositories: AuthorityRepositories, { descriptor, ingress, record }: Draft) => {
    assertAdmission(repositories.runs);
    record = StartPlanRecordSchema.parse(selectNewRunIdentity(repositories, record));
    repositories.runtimeConfig.requireSettingsCurrent();
    deps.preflight?.assertReady(workflowPreflightScope(descriptor, { ...record, resolvedInstance: record.resolvedInstance }));
    if (ingress.rerunSource !== undefined) {
      const rerun = buildRerunPlan(repositories, descriptor, ingress.rerunSource, record.planned, ingress.warningAcknowledgment, record.stepOmissions, deps.authorityRead.evidenceSchemaHash?.bind(deps.authorityRead));
      record = StartPlanRecordSchema.parse({ ...record, rerun, inputFingerprint: derivePlannedInputFingerprint(
        record.planned, record.ingressSchemaHash, record.canonicalInputSchemaHash, rerun, record.stepOmissions, record.testSubject) });
    } else if (ingress.warningAcknowledgment !== undefined) {
      throw new Error("warning acknowledgment requires a Rerun source");
    }
    return record;
  };
  const store = (draft: Draft, prepared?: Pick<StartPlanRecord, "configFingerprint" | "configSnapshotId">): StartPlanWire => {
    const record = deps.authority.withAuthorityTransaction((repositories) => {
      if (prepared !== undefined && !reviewedRunSettingsCurrent(repositories, prepared))
        throw new RerunRefusedError("schema-mismatch", "Runtime settings changed during Start checks. Plan again.");
      const plan = bind(repositories, draft);
      assertOcrStartReady(repositories, draft.descriptor, plan, deps.ocrProviderAvailable);
      const stored = repositories.startPlans.create(plan);
      if (stored.state !== "inserted") {
        throw new Error(`start plan ${plan.startPlanId} collided with an existing plan; refusing to reuse it`);
      }
      return plan;
    });
    return StartPlanWireSchema.parse({
      wireVersion: 1,
      startPlanId: record.startPlanId,
      workflowId: record.workflowId,
      expectedVersion: record.version,
      expiresAt: record.expiresAt,
      dryRun: record.dryRun,
      ...(record.browserMode === undefined ? {} : { browserMode: record.browserMode }),
      ...(record.captureBrowserScreenshots === undefined
        ? {}
        : { captureBrowserScreenshots: record.captureBrowserScreenshots }),
      ...(record.stepOmissions === undefined
        ? {}
        : { omittedSteps: record.stepOmissions.map((entry) => entry.step) }),
      priority: record.priority,
      plannedBy: record.plannedBy,
      configSnapshotId: record.configSnapshotId,
      fingerprints: {
        descriptorFingerprint: record.descriptorFingerprint,
        configFingerprint: record.configFingerprint,
        ingressSchemaHash: record.ingressSchemaHash,
        canonicalInputSchemaHash: record.canonicalInputSchemaHash,
        inputFingerprint: record.inputFingerprint,
      },
      ...(record.rerun === undefined ? {} : { rerun: projectRerunPlanForOperator(record.rerun) }),
      planned: record.planned.map((planned) => ({
        ...(planned.supersedeTargets === undefined ? {} : { supersedeTargets: planned.supersedeTargets }),
        ...(record.testSubject !== undefined || hasProtectedWorkbookReference(planned.input.protectedBindings)
          || planned.workbookReferences === undefined ? {} : { workbookReferences: planned.workbookReferences.map(reference => {
          const retained = parseRunWorkbookReference(reference);
          const snapshot = retained.snapshot;
          const { libraryId, version, worksheets, type } = snapshot;
          const versionId = "versionId" in snapshot ? snapshot.versionId : undefined;
          const versionName = "versionName" in snapshot ? snapshot.versionName : undefined;
          return { libraryId, version, ...(versionId === undefined ? {} : { versionId }), ...(versionName === undefined ? {} : { versionName }), ...("selectedRow" in retained.request && retained.request.selectedRow !== undefined ? { selectedRow: retained.request.selectedRow } : {}), worksheets, type };
        }) }),
        ...(planned.outputs === undefined ? {} : { outputs: planned.outputs }),
        logicalKey: planned.itemId,
        title: planned.title,
        ...(planned.subtitle === undefined ? {} : { subtitle: planned.subtitle }),
        matchKey: planned.matchKey,
      })),
      refused: record.refused.map((refusal) => ({
        entry: refusal.entry,
        code: refusal.code,
        message: refusal.message,
      })),
    });
  };
  const prepare = async (input: unknown, signal: AbortSignal): Promise<void> => {
    assertAdmission();
    if (deps.preflight === undefined) return;
    const scope = scopeFor(input);
    await deps.preflight.prepare(scope, signal);
    deps.preflight.assertReady(scope);
  };
  return Object.freeze({
    previewWarnings(input: unknown): RerunWarningWire {
      const request = RerunWarningRequestSchema.parse(input);
      const descriptor = deps.descriptors.resolve(request.workflowId);
      if (descriptor === undefined) throw new TargetNotFoundError("Rerun workflow is not registered.");
      return deps.authority.withAuthorityTransaction((repositories) => RerunWarningWireSchema.parse({
        workflowId: descriptor.id,
        rerun: projectRerunPlanForOperator(previewRerunWarnings(repositories, descriptor, request.source, deps.authorityRead.evidenceSchemaHash?.bind(deps.authorityRead))),
      }));
    },
    prepare,
    async prepareAndPlan(input: unknown, signal: AbortSignal): Promise<StartPlanWire> {
      const ingress = StartPlanIngressSchema.parse(input);
      let admitted: Awaited<ReturnType<NonNullable<StartPlanServiceDeps["admitTestSubject"]>>> | undefined;
      if (ingress.testSubject !== undefined) {
        assertAdmission();
        if ((!ingress.dryRun && !isOrdinaryPersonLookupCanary(ingress)) || ingress.rerunSource !== undefined
          || ingress.submissions.length !== 1 || deps.admitTestSubject === undefined) {
          throw new RerunRefusedError("invalid-value", "A test subject requires one new dry-run submission.");
        }
        assertTestSubjectWorkflow(ingress, deps.descriptors.resolve(ingress.workflowId));
        admitted = await deps.admitTestSubject(ingress, signal);
      }
      await prepare(input, signal);
      const draft = build(admitted?.ingress ?? input, admitted?.bindings);
      const checked = deps.prepareOcrProvider === undefined ? undefined : deps.authority.withAuthorityTransaction(repositories => {
        const plan = bind(repositories, draft);
        return requiresOcrForStart(repositories, draft.descriptor, plan) ? plan : undefined;
      });
      if (checked !== undefined && deps.prepareOcrProvider !== undefined) {
        await deps.prepareOcrProvider(signal);
      }
      signal.throwIfAborted();
      return store(draft, checked);
    },
    plan: (input: unknown, onActiveConflict?: (conflict: ActiveStartConflict) => void) => store(build(input, undefined, onActiveConflict)),
  });
}
