import { checkPlanLaunch } from "../start/launch-modes.js";
import type { EvidenceSchemaReader } from "../../../models/storage/evidence-schema-admission.js";
import { parseRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import { hasProtectedWorkbookReference } from "../start/protected-input.js";
import type { RunRecoveryMode } from "../../../models/run/envelope.js";
import { assertWorkflowStart, workflowPreflightScope } from "../start/preflight-scope.js";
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
import { requireRerunSource, RerunRefusedError } from "../start/rerun-source.js";
import { RerunWarningRequestSchema, RerunWarningWireSchema, type RerunWarningWire } from "../../../models/dashboard/rerun-warning.js";
import { projectRerunPlanForOperator } from "../../../models/run/rerun.js";
import { StartPlanRecordSchema, derivePlannedInputFingerprint, type StartPlanRecord } from "../../../models/run/start-plan.js";
import { planStart, type ActiveStartConflict, type StartPlannerDeps } from "../start/plan.js";
import { applyStartStepSelection } from "../start/step-selection.js";
import { TargetNotFoundError } from "./refusals.js";
import { assertOcrStartReady, requiresOcrForStart } from "../start/ocr-readiness.js";
import { startSelection, assertRetainedCanaryInputs } from "./start-plan-selection.js";
import { standaloneOcrStartActorRefusal, standaloneOcrStartPdfRefusal, standaloneOcrStartReadingRefusal, type VerifyOcrRerunPdf } from "../start/standalone-ocr-rerun.js";

export type { StartPlanWire } from "../../../models/dashboard/start-plan.js";

export interface StartPlanServiceDeps {
  readonly inquiryReceipt?: import("../../systems/servicenow/driver-declaration.js").InquiryReceiptReader;
  readonly workbooks?: StartPlannerDeps["workbooks"];
  readonly preflight?: PreflightAdmission;
  readonly ocrProviderAvailable?: () => boolean;
  readonly verifyOcrRerunPdf?: VerifyOcrRerunPdf;
  readonly prepareOcrProvider?: (signal: AbortSignal) => Promise<void>;
  readonly recovery?: RunRecoveryMode;
  readonly protectedSecrets?: ProtectedSecretSource;
  readonly protectedSubmissionBindings?: readonly ProtectedInputBinding[];
  readonly admitTestSubject?: (ingress: StartPlanIngress, signal: AbortSignal) => Promise<Readonly<{
    ingress: StartPlanIngress;
    bindings: readonly ProtectedInputBinding[];
  }>>;
  readonly authority: {
    withAuthorityTransaction<Result>(work: (repositories: AuthorityRepositories) => Result): Result;
  };
  readonly authorityRead: StartPlannerDeps["authority"] & Readonly<{
    runLifecycle?: Readonly<{ evidenceSchemaHash: EvidenceSchemaReader }>;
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

function assertLaunchMode(descriptor: AnyWorkflowDescriptor, ingress: StartPlanIngress, deps?: StartPlanServiceDeps): void {
  const source = ingress.rerunSource;
  const inputs = source !== undefined && deps !== undefined
    ? () => deps.authority.withAuthorityTransaction(repositories => {
      const run = requireRerunSource(repositories, source);
      return ingress.submissions.length === 0 ? [run.input.parsed.value] : ingress.submissions;
    })
    : ingress.submissions;
  checkPlanLaunch(descriptor, ingress.dryRun, { inputs, testSubject: ingress.testSubject, reader: deps?.inquiryReceipt });
}

function assertTestSubjectWorkflow(ingress: StartPlanIngress, descriptor: AnyWorkflowDescriptor | undefined): void {
  if (descriptor === undefined) throw new TargetNotFoundError("Start workflow is not registered.");
  assertLaunchMode(descriptor, ingress);
  if (!ingress.dryRun && descriptorRuntimeNodes(descriptor).some(node => node.kind === "transaction" || node.kind === "child-run"
    || (node.kind === "task" && node.dryRun === "stop-before-publish"))) {
    throw new RerunRefusedError("invalid-value", "Release Person Lookup requires a transaction-free workflow.");
  }
}

function assertAdmission(runs: Pick<AuthorityRepositories["runs"], "admission">) {
  if (runs.admission().state !== "open") throw new RerunRefusedError("invalid-state", "Relay is pausing work to quit.");
}

function scopeFor(deps: StartPlanServiceDeps, input: unknown) {
  const ingress = StartPlanIngressSchema.parse(input);
  const descriptor = deps.descriptors.resolve(ingress.workflowId);
  if (descriptor === undefined) throw new TargetNotFoundError("Preflight workflow is not registered.");
  assertWorkflowStart(descriptor, ingress.dryRun, deps.inquiryReceipt);
  assertLaunchMode(descriptor, ingress, deps);
  assertAdmission(deps.authorityRead.authority.runs);
  const identity = deps.authority.withAuthorityTransaction(repositories => {
    assertAdmission(repositories.runs);
    repositories.runtimeConfig.requireSettingsCurrent();
    return selectNewRunIdentity(repositories, deps);
  });
  return workflowPreflightScope(descriptor, { ...identity, ...(ingress.requestedInstance === undefined ? {} : { resolvedInstance: ingress.requestedInstance }) });
}

function planSubmissions(deps: StartPlanServiceDeps, descriptor: AnyWorkflowDescriptor, ingress: StartPlanIngress,
  options: { testBindings: readonly ProtectedInputBinding[] | undefined; onActiveConflict: Parameters<StartPlanService["plan"]>[1] }) {
  const { source, submissions, stepOmissions } = startSelection(deps, ingress, descriptor);
  const { testBindings, onActiveConflict } = options;
  const protectedSubmissionBindings = testBindings ?? deps.protectedSubmissionBindings;
  const testSubject = ingress.testSubject ?? source?.testSubject;
  const record = planStart(
    {
      authority: deps.authorityRead, inquiryReceipt: deps.inquiryReceipt,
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
  return { record, source };
}

function build(deps: StartPlanServiceDeps, input: unknown, testBindings?: readonly ProtectedInputBinding[], onActiveConflict?: (conflict: ActiveStartConflict) => void) {
  const ingress = StartPlanIngressSchema.parse(input);
  const descriptor = deps.descriptors.resolve(ingress.workflowId);
  if (descriptor === undefined) {
    throw new TargetNotFoundError(`workflow ${ingress.workflowId} is not registered; nothing to plan`);
  }
  assertWorkflowStart(descriptor, ingress.dryRun, deps.inquiryReceipt);
  if (ingress.testSubject !== undefined && testBindings === undefined)
    throw new RerunRefusedError("invalid-value", "Test subjects require dry-run Start admission.");
  assertAdmission(deps.authorityRead.authority.runs);
  if (deps.preflight !== undefined) deps.preflight.assertReady(scopeFor(deps, input));

  assertLaunchMode(descriptor, ingress, deps);
  const { record, source } = planSubmissions(deps, descriptor, ingress, { testBindings, onActiveConflict });
  const canaryRun = source?.canaryRun;
  if (canaryRun !== undefined && source?.interruptedRun === undefined) {
    for (const planned of record.planned) assertRetainedCanaryInputs(descriptor, canaryRun, planned);
  }
  return { descriptor, ingress, record: deps.recovery === undefined ? record : StartPlanRecordSchema.parse({ ...record, recovery: deps.recovery }) };
}

type Draft = ReturnType<typeof build>;

function bind(deps: StartPlanServiceDeps, repositories: AuthorityRepositories, { descriptor, ingress, record }: Draft) {
  assertAdmission(repositories.runs);
  record = StartPlanRecordSchema.parse(selectNewRunIdentity(repositories, record));
  const actorRefusal = standaloneOcrStartActorRefusal(descriptor, record, deps.plannedBy);
  if (actorRefusal !== undefined) throw new RerunRefusedError("invalid-value", actorRefusal);
  repositories.runtimeConfig.requireSettingsCurrent();
  deps.preflight?.assertReady(workflowPreflightScope(descriptor, { ...record, resolvedInstance: record.resolvedInstance }));
  if (ingress.rerunSource !== undefined) {
    const rerun = buildRerunPlan(repositories, descriptor, ingress.rerunSource, { planned: record.planned,
      acknowledgment: ingress.warningAcknowledgment, stepOmissions: record.stepOmissions, schemaReader: deps.authorityRead.runLifecycle?.evidenceSchemaHash,
      ocr: { dryRun: record.dryRun, verify: deps.verifyOcrRerunPdf } });
    record = StartPlanRecordSchema.parse({ ...record, rerun, inputFingerprint: derivePlannedInputFingerprint(
      record.planned, record.ingressSchemaHash, record.canonicalInputSchemaHash, { ...record, rerun }) });
  } else if (ingress.warningAcknowledgment !== undefined) {
    throw new Error("warning acknowledgment requires a Rerun source");
  }
  const readingRefusal = standaloneOcrStartReadingRefusal(repositories, descriptor, record);
  if (readingRefusal !== undefined) throw new RerunRefusedError("invalid-value", readingRefusal);
  return record;
}

function store(deps: StartPlanServiceDeps, draft: Draft, prepared?: Pick<StartPlanRecord, "configFingerprint" | "configSnapshotId">): StartPlanWire {
  const record = deps.authority.withAuthorityTransaction((repositories) => {
    if (prepared !== undefined && !reviewedRunSettingsCurrent(repositories, prepared))
      throw new RerunRefusedError("schema-mismatch", "Runtime settings changed during Start checks. Plan again.");
    const plan = bind(deps, repositories, draft);
    assertOcrStartReady(repositories, draft.descriptor, plan, deps.ocrProviderAvailable);
    const pdfRefusal = standaloneOcrStartPdfRefusal(repositories, draft.descriptor, plan, deps.verifyOcrRerunPdf);
    if (pdfRefusal !== undefined) throw new RerunRefusedError("invalid-value", pdfRefusal);
    const stored = repositories.startPlans.create(plan);
    if (stored.state !== "inserted") {
      throw new Error(`start plan ${plan.startPlanId} collided with an existing plan; refusing to reuse it`);
    }
    return plan;
  })
  return planWire(record);
}

function planWire(record: StartPlanRecord): StartPlanWire {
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
        return { libraryId, version, ...("selectedRow" in retained.request && retained.request.selectedRow !== undefined ? { selectedRow: retained.request.selectedRow } : {}), worksheets, type };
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
}

function previewWarnings(deps: StartPlanServiceDeps, input: unknown): RerunWarningWire {
  const request = RerunWarningRequestSchema.parse(input);
  const descriptor = deps.descriptors.resolve(request.workflowId);
  if (descriptor === undefined) throw new TargetNotFoundError("Rerun workflow is not registered.");
  return deps.authority.withAuthorityTransaction((repositories) => RerunWarningWireSchema.parse({
    workflowId: descriptor.id,
    rerun: projectRerunPlanForOperator(previewRerunWarnings(repositories, descriptor, request.source, deps.authorityRead.runLifecycle?.evidenceSchemaHash)),
  }));
}

export function createStartPlanService(deps: StartPlanServiceDeps): StartPlanService {
  const prepare = async (input: unknown, signal: AbortSignal): Promise<void> => {
    assertAdmission(deps.authorityRead.authority.runs);
    if (deps.preflight === undefined) return;
    const scope = scopeFor(deps, input);
    await deps.preflight.prepare(scope, signal);
    deps.preflight.assertReady(scope);
  };
  return Object.freeze({
    previewWarnings: (input: unknown) => previewWarnings(deps, input),
    prepare,
    async prepareAndPlan(input: unknown, signal: AbortSignal): Promise<StartPlanWire> {
      const ingress = StartPlanIngressSchema.parse(input);
      let admitted: Awaited<ReturnType<NonNullable<StartPlanServiceDeps["admitTestSubject"]>>> | undefined;
      if (ingress.testSubject !== undefined) {
        assertAdmission(deps.authorityRead.authority.runs);
        if ((!ingress.dryRun && !isOrdinaryPersonLookupCanary(ingress)) || ingress.rerunSource !== undefined
          || ingress.submissions.length !== 1 || deps.admitTestSubject === undefined) {
          throw new RerunRefusedError("invalid-value", "A test subject requires one new dry-run submission.");
        }
        assertTestSubjectWorkflow(ingress, deps.descriptors.resolve(ingress.workflowId));
        admitted = await deps.admitTestSubject(ingress, signal);
      }
      await prepare(input, signal);
      const draft = build(deps, admitted?.ingress ?? input, admitted?.bindings);
      const checked = deps.prepareOcrProvider === undefined ? undefined : deps.authority.withAuthorityTransaction(repositories => {
        const plan = bind(deps, repositories, draft);
        return requiresOcrForStart(repositories, draft.descriptor, plan) ? plan : undefined;
      });
      if (checked !== undefined && deps.prepareOcrProvider !== undefined) {
        await deps.prepareOcrProvider(signal);
      }
      signal.throwIfAborted();
      return store(deps, draft, checked);
    },
    plan: (input: unknown, onActiveConflict?: (conflict: ActiveStartConflict) => void) => store(deps, build(deps, input, undefined, onActiveConflict)),
  });
}
