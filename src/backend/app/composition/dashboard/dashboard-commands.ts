import { emitFaultWithCauses } from "../../../logs/debug-events.js";
import { AssistantModelPreferenceSchema } from "../../../../models/config/assistant-model-preference.js";
import { servesWorkflowRuns } from "../../../../models/config/dashboard-workflow-sources.js";
import { createOcrStartReadiness } from "../../../runs/start/ocr-readiness.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { assistantWorkflowFacts, loadAssistantWorkflowFacts, type AssistantWorkflowFacts } from "../../../assistant/plugins/workflows/facts.js";
import type { assistantSurfaceCoverage, composeAssistant } from "./assistant.js";
import { CHATGPT_OCR_MODEL } from "../../../processing/providers/chatgpt-ocr-adapter.js";
import { createCommandKernel } from "../../../runs/commands/command-kernel.js";
import { createDashboardCommandService } from "../../../runs/commands/command-service.js";
import type { createOcrSourceService } from "../../../runs/commands/ocr-source-service.js";
import { createRunWorkerCapacity } from "../../../runs/commands/run-worker-capacity.js";
import { createStartPlanService } from "../../../runs/commands/start-plan-service.js";
import type { VerifyOcrRerunPdf } from "../../../runs/start/standalone-ocr-rerun.js";
import { inspectArtifactDeletionFile } from "../../../storage/artifacts/content-addressed-artifact-writer.js";
import { createApplicationLifecycle } from "../../../runs/lifecycle/application-lifecycle.js";
import { createRunWorkbookService } from "../../../runs/workbooks.js";
import type { createWorkbookLibraryService } from "../../../workbooks/workbook-library-service.js";
import { DESCRIPTORS, READABLE_WORKFLOW_MODULES } from "../../registries/workflow-registry.js";

import { listedWorkflow } from "./shell-reads.js";
import { composeExplorer } from "./explorer.js";
import { composeFailureResolution } from "./failure-resolution.js";
import { createCanaryStartAdmission } from "./canary-start.js";
import type { composeWriteSafety } from "./write-safety.js";
import type { SupervisedDashboard, prepareArtifacts } from "./dashboard-supervisor.js";

type Ready = SupervisedDashboard & { stopWorkerControl: import("./runtime-contracts.js").StartupCleanup } & ReturnType<typeof prepareArtifacts> & ReturnType<typeof composeWriteSafety> & { artifactReader: ReturnType<typeof import("../../../storage/artifacts/server-verified-artifact-reader.js").createServerVerifiedArtifactReader> };
type Deferred = {
  assistant(): ReturnType<typeof composeAssistant>;
  surface(): ReturnType<typeof assistantSurfaceCoverage>;
  workbooks(): ReturnType<typeof createWorkbookLibraryService>;
  ocr(): ReturnType<typeof createOcrSourceService>;
};

function applicationServices(ctx: Ready) {
  const { clock, setHash, workflowSources, repoRoot, database, readableDescriptors, input, reportSupervisorFault, startupCleanups, ocrAccount } = ctx;
  const explorerBoundary = composeExplorer({ clock, descriptorSetHash: setHash });
  const registered = DESCRIPTORS.filter(descriptor => servesWorkflowRuns(workflowSources[descriptor.id]));
  const assistantDescriptors = registered.filter(descriptor => listedWorkflow(descriptor));
  const factsSha256 = assistantWorkflowFacts(assistantDescriptors).sha256;
  let pinnedFacts: AssistantWorkflowFacts | undefined;
  const assistantFacts = () => {
    if (pinnedFacts === undefined) {
      const all = loadAssistantWorkflowFacts(repoRoot, registered);
      pinnedFacts = registered.length === assistantDescriptors.length ? all : assistantWorkflowFacts(assistantDescriptors);
    }
    return pinnedFacts;
  };
  let resolveQuit: () => void = () => undefined;
  const shutdownRequested = new Promise<void>(resolve => { resolveQuit = resolve; });
  const applicationLifecycle = createApplicationLifecycle({ database, model: ctx.readLanes.model,
    workflowRegistered: workflowId => readableDescriptors.resolve(workflowId) !== undefined,
    requestQuit: input.requestApplicationQuit ?? resolveQuit,
    ...(input.updateHost === undefined ? {} : { updateHost: input.updateHost }),
    onFailure: reportSupervisorFault,
  });
  startupCleanups.push(() => applicationLifecycle.dispose());
  const settingsChanges = new Set<() => void>();
  const publishSettingsChanged = () => { for (const listener of [...settingsChanges]) listener(); };
  const ocrReadiness = createOcrStartReadiness(ocrAccount, CHATGPT_OCR_MODEL);
  const verifyOcrRerunPdf: VerifyOcrRerunPdf = ref => {
    ctx.assertCurrent();
    inspectArtifactDeletionFile(ctx.admission, ref);
    ctx.assertCurrent();
  };
  return { explorerBoundary, assistantDescriptors, factsSha256, assistantFacts, shutdownRequested, applicationLifecycle, settingsChanges, publishSettingsChanged, ocrReadiness, verifyOcrRerunPdf };
}

type Application = Ready & ReturnType<typeof applicationServices>;

function preparePreference(ctx: Application) {
  const { assertCurrent, selectedModelProfileId, selectedModelEpoch, assertSelectedModelContext, assistantAccess, chatGptAccount } = ctx;
  const prepare: NonNullable<Parameters<typeof createCommandKernel>[0]["prepareAssistantModelPreference"]> = async request => {
    assertCurrent();
    if (request.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || request.target.profileId !== selectedModelProfileId
      || request.target.epoch !== selectedModelEpoch) throw new Error('assistant-model-selection-refused');
    const choice = Object.freeze(AssistantModelPreferenceSchema.parse(request.payload)), identity = canonicalJsonStringify(choice);
    const assertSelectionCurrent = (): true => {
      assertSelectedModelContext();
      if (request.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || request.target.profileId !== selectedModelProfileId
        || request.target.epoch !== selectedModelEpoch || canonicalJsonStringify(request.payload) !== identity) {
        throw new Error('assistant-model-selection-changed');
      }
      return true;
    };
    const prepared = await (assistantAccess ?? chatGptAccount).prepareAssistantModelPreference(choice, assertSelectionCurrent);
    assertSelectionCurrent();
    return prepared;
  };
  return prepare;
}

function commandKernel(ctx: Application, deferred: Deferred) {
  const { notificationInbox, trustReads, readableDescriptors, database, clock, runtimePreflight, ocrReadiness, workflowSources, factsSha256, lifecycle,
    assertCurrent, ids, appVersion, descriptors, writeResolution, workers, resolved, configSnapshotId, settingsBoundary, publishSettingsChanged, admission, samples } = ctx;
  const nativeKernel = createCommandKernel({
    commandNotices: notificationInbox,
    ensureReceipt: runId => trustReads.trust.ensureReceipt(runId),
    readableDescriptors,
    workbookRows: createRunWorkbookService({ database, clock,
      resolveDescriptor: workflowId => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === workflowId)?.descriptor }),
    applicationQuitAvailable: true,
    preflight: runtimePreflight.admission,
    ...ocrReadiness,
    verifyOcrRerunPdf: ctx.verifyOcrRerunPdf,
    assistantSurface: () => { const assistantSurface = deferred.surface(); if (assistantSurface === undefined) throw new Error("assistant-surface-unavailable"); return assistantSurface; },
    workflowSources,
    assistantFactsSha256: () => factsSha256,
    failureResolution: composeFailureResolution(database.authority).commands,
    lifecycle,
    authority: { runLifecycle: database.runLifecycle, withAuthorityTransaction: (work) => database.withAuthorityTransaction(repositories => { assertCurrent(); const result = work(repositories); assertCurrent(); return result; }),
      afterAuthorityCommit: publish => database.afterAuthorityCommit(publish) },
    clock,
    ids,
    appVersion,
    descriptors,
    writeResolution,
    workerRuntime: { pool: workers.seam },
    configIdentity: { configFingerprint: resolved.fingerprint, configSnapshotId },
    settings: settingsBoundary.executor,
    settingsCommitted: publishSettingsChanged,
    authorityProfileId: admission.profileBinding.profileId,
    authorityInstallationId: admission.profileBinding.installationId,
    prepareAssistantModelPreference: preparePreference(ctx),
    assistantRevalidate: command => { deferred.assistant().assertEffect(command.commandId, command); },
  });

  const kernel = samples?.guard(nativeKernel) ?? nativeKernel;
  return kernel;
}

function startPlanning(ctx: Application, deferred: Deferred) {
  const { ids, assertCurrent, runtimePreflight, ocrReadiness, protectedSecrets, database, descriptors, clock, input, resolved, configSnapshotId, samples, repoRoot } = ctx;
  const nativeStartPlans = createStartPlanService({
    workbooks: { createReferenceCapture: () => deferred.workbooks().createReferenceCapture() },
    admitTestSubject: (ingress, signal) => createCanaryStartAdmission({ repoRoot, workbooks: deferred.workbooks(),
      ocr: deferred.ocr(), mintReadingId: ids.uuid, assertCurrent })(ingress, signal),
    preflight: runtimePreflight.admission,
    ...ocrReadiness,
    verifyOcrRerunPdf: ctx.verifyOcrRerunPdf,
    protectedSecrets,
    authority: { withAuthorityTransaction: (work) => database.withAuthorityTransaction(repositories => { assertCurrent(); const result = work(repositories); assertCurrent(); return result; }) },
    authorityRead: database,
    descriptors,
    clock,
    ids,
    planTtlMs: input.startPlanTtlMs ?? 10 * 60 * 1000,
    configFingerprint: resolved.fingerprint,
    configSnapshotId,
    plannedBy: LOCAL_OPERATOR_ACTOR_ID,
  });
  const startPlans = samples?.guardStartPlans(nativeStartPlans) ?? nativeStartPlans;
  return startPlans;
}

export function dashboardCommands(ctx: Ready, deferred: Deferred) {
  const { database, workers, reportSupervisorFault, projection, notificationInbox, debugEvents, input, settingsProcesses, assertCurrent } = ctx;
  const application = applicationServices(ctx);
  const ready = { ...ctx, ...application };
  const { applicationLifecycle, publishSettingsChanged } = application;
  const kernel = commandKernel(ready, deferred);
  const startWorkerCapacity = createRunWorkerCapacity({ kernel, authority: database.authority, clock: ctx.clock, nextRosterSize: workers.nextRosterSize, ensureRunning: workers.ensureRunning,
    own: workers.own, reportDetachedFailure: reportSupervisorFault, startupPendingChanged: () => { projection.reconcileWorkerAuthority(); } });
  ctx.workerState.startupPending = startWorkerCapacity.startupPending;
  const commands = createDashboardCommandService({
    commandNotices: notificationInbox,
    quitAccepted: applicationLifecycle.quitAccepted,
    kernel, projection,
    reportProjectionFailure: error => emitFaultWithCauses(debugEvents, input.workerProcess?.faultSink, error, { category: "http", area: "command-publication", code: "COMMAND_QUEUE_PUBLICATION_FAILED", reason: "projection-failed" }),
    startWorkerCapacity,
    ...(settingsProcesses === undefined ? {} : { executeOrdinarySettings(command) {
      deferred.assistant().assertEffect(command.commandId, command);
      return settingsProcesses.execute(command, result => {
        assertCurrent();
        if (result.state === "applied") publishSettingsChanged();
      });
    } }),
  });
  const startPlans = startPlanning(ready, deferred);
  return { ...application, startWorkerCapacity, commands, startPlans };
}
export type CommandDashboard = Ready & ReturnType<typeof dashboardCommands>;
