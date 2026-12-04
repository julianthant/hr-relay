import { runPanelLeafOrigins } from "./run-panel-leaf-origins.js";
import { ActivityPopulationSelectionSchema, ActivityPopulationSelectedReadSchema,
  ActivityPopulationExportSchema, ActivityReportSelectionSchema } from "../../../../src/models/dashboard/activity.js";
import { ChatGptAccountStatusSchema, ChatGptSignInStartResultSchema, ChatGptSignInCompletionSchema, ChatGptCancelResultSchema, ChatGptOcrTestResultSchema } from "../../../../src/models/dashboard/chatgpt-account.js";
import { CalendarWireSchema } from "../../../../src/models/dashboard/calendar.js";
import { ProfileFirstRunCheckSchema } from "../../../../src/models/profiles/public-profile.js";

import { RunSearchIndexRecordSchema, RunSearchDeclarationSchema, RunSearchGramSchema, RunSearchActorLinkSchema } from "../../../../src/models/dashboard/search-index.js";
import { ArtifactResourceWireSchema, CapturePointerWireSchema } from "../../../../src/models/dashboard/artifacts.js";
import { FrontendBootstrapWireSchema } from "../../../../src/models/dashboard/bootstrap.js";
import { NativePathPickerResponseSchema } from "../../../../src/models/dashboard/native-path-picker.js";
import { DiagnosticBundleWireSchema } from "../../../../src/models/dashboard/diagnostic-bundle.js";
import { WorkflowExplorerWireSchema } from "../../../../src/models/dashboard/explorer.js";
import { RunPanelBatchSchema } from "../../../../src/models/dashboard/run-panel-batch.js";
import { CrossDateSearchPageSchema } from "../../../../src/models/dashboard/search.js";
import { EditableSettingsWireSchema } from "../../../../src/models/dashboard/settings-editor.js";
import { StorageDoctorWireSchema, StorageDoctorLatestWireSchema } from "../../../../src/models/dashboard/storage.js";
import { ClearRunHistoryRequestSchema, ClearRunHistoryResultSchema } from "../../../../src/models/dashboard/run-history.js";
import { DashboardStreamEnvelopeSchema } from "../../../../src/models/dashboard/subscription.js";
import { OperatorXlsxExportEvidenceSchema } from "../../../../src/models/dashboard/xlsx-export.js";
import { LedgerEntrySchema } from "../../../../src/rules/runs/ledger.js";
import { NotificationProjectionSchema, NotificationTriggerEventSchema } from "../../../../src/rules/notifications/notification-triggers.js";
import { NotificationRecordSchema } from "../../../../src/models/notifications/notifications.js";
import { DiagnosticBundleSchema } from "../../../../src/models/trust/diagnostic.js";
import { RunEvidenceReceiptSchema } from "../../../../src/models/trust/evidence.js";
import { FailureRecordSchema } from "../../../../src/models/trust/failure.js";
import { queueStreamCatalog } from "./redaction-surface-audit/queue-stream-surfaces.js";
import { runStartCatalog } from "./redaction-surface-audit/run-start-surfaces.js";
import { runDetailCatalog } from "./redaction-surface-audit/run-detail-surfaces.js";
import { assistantCatalog } from "./redaction-surface-audit/assistant-surfaces.js";
import { commandResultCatalog } from "./redaction-surface-audit/command-result-surfaces.js";
import { workbookIntakeCatalog } from "./redaction-surface-audit/workbook-intake-surfaces.js";
import { decidableLeaves } from "./redaction-surface-audit/schema-leaves.js";
import { SurfaceLeafOriginSchema, type LeafOrigin, type RedactionSurface, type SurfaceLeafOrigin } from "./redaction-surface-audit/surface-contract.js";

export { ASSISTANT_PART_LEAF_ORIGINS } from "./redaction-surface-audit/assistant-surfaces.js";
export { auditSurfaceOrigins } from "./redaction-surface-audit/origin-audit.js";
export { auditRedactedProducers, redactedProducerSites, REDACTED_NAME_WAIVERS } from "./redaction-surface-audit/redacted-name-audit.js";
export { decidableLeaves, surfaceLeaves } from "./redaction-surface-audit/schema-leaves.js";
export type { RedactionSurface, SurfaceLeafOrigin } from "./redaction-surface-audit/surface-contract.js";
export { ALL_CANARY_NAMES, canariesIn, REDACTION_CANARIES, UNIVERSAL_CANARY_NAMES } from "./redaction-surface-audit/redaction-canaries.js";
export { auditD331ServedLeafDispositions, D331_SERVED_LEAF_DISPOSITIONS } from "./redaction-surface-audit/served-settings-audit.js";
export { scannedSurfaceModules, SURFACE_MODULE_DISPOSITIONS } from "./redaction-surface-audit/surface-module-inventory.js";

export const REDACTION_SURFACES: readonly RedactionSurface[] = Object.freeze([
  ...workbookIntakeCatalog.surfaces.workbookAndLibrary,
  ...runStartCatalog.surfaces.plannedOutput,
  ...workbookIntakeCatalog.surfaces.workbookOperations,
  ...commandResultCatalog.surfaces,

  ...runStartCatalog.surfaces.rerunPreview,
  ...runDetailCatalog.surfaces.detailAndBatch,
  ...queueStreamCatalog.surfaces.queueDayAndStream,
  { id: "wire/bootstrap", egress: "operator-loopback", module: "src/models/dashboard/bootstrap.ts", schema: FrontendBootstrapWireSchema },
  ...workbookIntakeCatalog.surfaces.referenceWrite,
  { id: "wire/diagnostic-bundle", egress: "operator-loopback", module: "src/models/dashboard/diagnostic-bundle.ts", schema: DiagnosticBundleWireSchema },
  { id: "wire/activity-report", egress: "operator-loopback", module: "src/models/dashboard/activity.ts", schema: ActivityReportSelectionSchema },
  { id: "wire/activity-population", egress: "operator-loopback", module: "src/models/dashboard/activity.ts", schema: ActivityPopulationSelectionSchema },
  { id: "wire/activity-population-selected", egress: "operator-loopback", module: "src/models/dashboard/activity.ts", schema: ActivityPopulationSelectedReadSchema },
  { id: "wire/activity-population-export", egress: "operator-loopback", module: "src/models/dashboard/activity.ts", schema: ActivityPopulationExportSchema },
  { id: "wire/calendar", egress: "operator-loopback", module: "src/models/dashboard/calendar.ts", schema: CalendarWireSchema },
  { id: "wire/cross-date-search", egress: "operator-loopback", module: "src/models/dashboard/search.ts", schema: CrossDateSearchPageSchema },
  ...queueStreamCatalog.surfaces.actionDescriptor,
  { id: "wire/artifact-resource", egress: "operator-loopback", module: "src/models/dashboard/artifacts.ts", schema: ArtifactResourceWireSchema },

  { id: "wire/capture-pointer", egress: "operator-loopback", module: "src/models/dashboard/artifacts.ts", schema: CapturePointerWireSchema },
  { id: "wire/storage-doctor", egress: "operator-loopback", module: "src/models/dashboard/storage.ts", schema: StorageDoctorWireSchema },
  { id: "request/clear-run-history", egress: "operator-loopback", module: "src/models/dashboard/run-history.ts", schema: ClearRunHistoryRequestSchema },
  { id: "wire/clear-run-history-result", egress: "operator-loopback", module: "src/models/dashboard/run-history.ts", schema: ClearRunHistoryResultSchema },
  { id: "wire/storage-doctor-latest", egress: "operator-loopback", module: "src/models/dashboard/storage.ts", schema: StorageDoctorLatestWireSchema },
  { id: "wire/editable-settings", egress: "operator-loopback", module: "src/models/dashboard/settings-editor.ts", schema: EditableSettingsWireSchema },
  ...assistantCatalog.surfaces,
  { id: "wire/profile-first-run-check", egress: "operator-loopback", module: "src/models/profiles/public-profile.ts", schema: ProfileFirstRunCheckSchema },
  { id: "wire/chatgpt-ocr-test", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptOcrTestResultSchema },
  { id: "wire/chatgpt-account", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptAccountStatusSchema },
  { id: "wire/chatgpt-start", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptSignInStartResultSchema },
  { id: "wire/chatgpt-completion", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptSignInCompletionSchema },
  { id: "wire/chatgpt-cancel", egress: "operator-loopback", module: "src/models/dashboard/chatgpt-account.ts", schema: ChatGptCancelResultSchema },
  { id: "wire/native-path-picker", egress: "operator-loopback", module: "src/models/dashboard/native-path-picker.ts", schema: NativePathPickerResponseSchema },
  { id: "wire/workflow-explorer", egress: "operator-loopback", module: "src/models/dashboard/explorer.ts", schema: WorkflowExplorerWireSchema },
  ...workbookIntakeCatalog.surfaces.intakeSession,
  { id: "durable/failure-record", egress: "durable-authority", module: "src/models/trust/failure.ts", schema: FailureRecordSchema },
  { id: "durable/evidence-receipt", egress: "durable-authority", module: "src/models/trust/evidence.ts", schema: RunEvidenceReceiptSchema },
  { id: "durable/notification-record", egress: "durable-authority", module: "src/models/notifications/notifications.ts", schema: NotificationRecordSchema },
  { id: "durable/diagnostic-bundle", egress: "durable-authority", module: "src/models/trust/diagnostic.ts", schema: DiagnosticBundleSchema },
  { id: "durable/run-search-index", egress: "durable-authority", module: "src/models/dashboard/search-index.ts", schema: RunSearchIndexRecordSchema },
  { id: "durable/run-search-declaration", egress: "durable-authority", module: "src/models/dashboard/search-index.ts", schema: RunSearchDeclarationSchema },
  { id: "durable/run-search-gram", egress: "durable-authority", module: "src/models/dashboard/search-index.ts", schema: RunSearchGramSchema },
  { id: "durable/run-search-actor-link", egress: "durable-authority", module: "src/models/dashboard/search-index.ts", schema: RunSearchActorLinkSchema },
  { id: "durable/operator-xlsx-export", egress: "durable-authority", module: "src/models/dashboard/xlsx-export.ts", schema: OperatorXlsxExportEvidenceSchema },
  ...runStartCatalog.surfaces.startPlan,
  { id: "file/ledger-entry", egress: "durable-file", module: "src/rules/runs/ledger.ts", schema: LedgerEntrySchema },

  { id: "os/notification-projection", egress: "os-notification", module: "src/rules/notifications/notification-triggers.ts", schema: NotificationProjectionSchema },
  { id: "os/notification-trigger-event", egress: "os-notification", module: "src/rules/notifications/notification-triggers.ts", schema: NotificationTriggerEventSchema },
] satisfies readonly RedactionSurface[]);




const ROUTE_LEAF_ORIGINS: readonly SurfaceLeafOrigin[] = Object.freeze(
  SurfaceLeafOriginSchema.array().parse([
    ...[
      "options[].choices[].label", "options[].choices[].value", "options[].id", "options[].initial", "options[].initial.by", "options[].initial.otherwise",
      "options[].initial.values", "options[].label", "options[].when[]", "sessions[].when[]", "sources", "steps[].blocks[].id",
      "steps[].blocks[].initial", "steps[].blocks[].initial.by", "steps[].blocks[].initial.otherwise", "steps[].blocks[].initial.values", "steps[].blocks[].label", "steps[].blocks[].outcomes[].label",
      "steps[].blocks[].outcomes[].then", "steps[].blocks[].outcomes[].value", "steps[].blocks[].outcomes[].when[]", "steps[].blocks[].rows[].id", "steps[].blocks[].rows[].label", "steps[].blocks[].rows[].source",
      "steps[].blocks[].rows[].value", "steps[].blocks[].rows[].value.by", "steps[].blocks[].rows[].value.otherwise", "steps[].blocks[].rows[].value.values", "steps[].blocks[].rows[].when[]", "steps[].blocks[].target",
      "steps[].blocks[].title", "steps[].blocks[].when[]", "steps[].checks[].text", "steps[].checks[].when[]", "steps[].description[].text", "steps[].description[].when[]",
      "steps[].blocks[].workflowId", "steps[].blocks[].each", "steps[].blocks[].columns[]", "steps[].blocks[].rows[].cells[]", "steps[].blocks[].other.label", "steps[].blocks[].other.placeholder",
      "steps[].blocks[].question.title", "steps[].blocks[].question.context",
      "steps[].id", "steps[].title", "steps[].when[]",
    ].map(path => ({ surface: "wire/workflow-explorer", path: `workflows[].reviewSpec.${path}`, origin: "repository-authored" })),
    ...runDetailCatalog.origins.decisionsAndAnswers,
    ...queueStreamCatalog.origins.recordMembersAndParents,
    { surface: 'wire/bootstrap', path: 'workflows[].start.requiredWorkbookFields[]', origin: 'repository-authored' },
    ...['id', 'keyFieldId', 'writableFields[]'].map(path => ({ surface: 'wire/bootstrap', path: `workflows[].start.workbookReference.${path}`, origin: 'repository-authored' as const })),
    ...['id', 'keyFieldId'].map(path => ({ surface: 'wire/bootstrap', path: `workflows[].start.workbookCheck.${path}`, origin: 'repository-authored' as const })),
    ...runStartCatalog.origins.declaredWorkbookReference,
    { surface: 'wire/bootstrap', path: 'workflows[].start.readiness.fixAction.requiredFields[]', origin: 'repository-authored' },
    { surface: 'wire/bootstrap', path: 'workflows[].start.readiness.reason', origin: 'repository-authored' },
    ...workbookIntakeCatalog.origins.compatibilityAndReferenceWrite,
    ...runStartCatalog.origins.plannedOutput,
    ...workbookIntakeCatalog.origins.libraryAndPlanReferences,
  ...runDetailCatalog.origins.ocrReview,
  ...commandResultCatalog.origins.ocr,
    ...queueStreamCatalog.origins.sharedActionTargets,
    ...runDetailCatalog.origins.referenceChoices,
    ...workbookIntakeCatalog.origins.runDetailReceipts,
    ...runDetailCatalog.origins.workbookOperations,
    ...runStartCatalog.origins.recoveryAndCorrection,
    ...workbookIntakeCatalog.origins.referenceWorksheets,
    ...runDetailCatalog.origins.previewAndLogRows,
  ...queueStreamCatalog.origins.attemptHistory,
  {"surface": "wire/workflow-explorer", "path": "workflows[].definitionPreview.groups[].description", "origin": "repository-authored"},
  {"surface": "wire/workflow-explorer", "path": "workflows[].definitionPreview.groups[].operatorFields[].example", "origin": "repository-authored"},
  {"surface": "wire/workflow-explorer", "path": "workflows[].definitionPreview.groups[].operatorFields[].label", "origin": "repository-authored"},
  {"surface": "wire/workflow-explorer", "path": "workflows[].timeline[].description", "origin": "repository-authored"},
  {"surface": "wire/workflow-explorer", "path": "workflows[].timeline[].operatorFields[].example", "origin": "repository-authored"},
  {"surface": "wire/workflow-explorer", "path": "workflows[].timeline[].operatorFields[].label", "origin": "repository-authored"},
  ...runDetailCatalog.origins.nativeSpanPaths,
  { surface: "wire/activity-population", path: "population[].title", origin: "captured-hr-value" },
  { surface: "wire/activity-population", path: "population[].workflowId", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.categories[].category.reason", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.durations.longestMs.reason", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.durations.medianMs.reason", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.people.reason", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.volume.buckets[].endExclusive", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.volume.buckets[].start", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.volume.interval.endExclusive", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.volume.interval.start", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.volume.timeZone", origin: "external-text" },
  { surface: "wire/activity-population", path: "report.workflows[].registration.label", origin: "repository-authored" },
  { surface: "wire/activity-population", path: "report.workflows[].registration.reason", origin: "repository-authored" },
  ...['wire/activity-population', 'wire/activity-population-selected', 'wire/activity-population-export', 'wire/activity-report'].flatMap(surface => {
    const prefix = surface === 'wire/activity-report' ? '' : surface === 'wire/activity-population' ? 'report.' : 'selection.report.';
    return [
      'days[].typicalTime.medianMs.reason',
      'failures[].registration.label', 'failures[].registration.reason', 'failures[].sentence',
      'typicalMedian.medianMs.reason',
      'workflows[].days[].typicalTime.medianMs.reason',
      'workflows[].failedAt[].reason', 'workflows[].failedAt[].title',
      'workflows[].typicalMedian.medianMs.reason',
      'workflows[].typicalTime.meanMs.reason',
    ].map(path => ({ surface, path: `${prefix}${path}`, origin: 'repository-authored' as const }));
  }),
  { surface: "wire/activity-population", path: "successfulTiming[].workflowId", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "browse.identity.browse.query", origin: "operator-authored" },
  { surface: "wire/activity-population-selected", path: "browse.identity.browse.workflow", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "browse.rows[].title", origin: "captured-hr-value" },
  { surface: "wire/activity-population-selected", path: "browse.rows[].workflowId", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "browse.run.title", origin: "captured-hr-value" },
  { surface: "wire/activity-population-selected", path: "browse.run.workflowId", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.population[].title", origin: "captured-hr-value" },
  { surface: "wire/activity-population-selected", path: "selection.population[].workflowId", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.categories[].category.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.durations.longestMs.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.durations.medianMs.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.people.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.volume.buckets[].endExclusive", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.volume.buckets[].start", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.volume.interval.endExclusive", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.volume.interval.start", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.volume.timeZone", origin: "external-text" },
  { surface: "wire/activity-population-selected", path: "selection.report.workflows[].registration.label", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.report.workflows[].registration.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-selected", path: "selection.successfulTiming[].workflowId", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "csv", origin: "captured-hr-value" },
  { surface: "wire/activity-population-export", path: "filename", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.population[].title", origin: "captured-hr-value" },
  { surface: "wire/activity-population-export", path: "selection.population[].workflowId", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.categories[].category.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.durations.longestMs.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.durations.medianMs.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.people.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.volume.buckets[].endExclusive", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.volume.buckets[].start", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.volume.interval.endExclusive", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.volume.interval.start", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.volume.timeZone", origin: "external-text" },
  { surface: "wire/activity-population-export", path: "selection.report.workflows[].registration.label", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.report.workflows[].registration.reason", origin: "repository-authored" },
  { surface: "wire/activity-population-export", path: "selection.successfulTiming[].workflowId", origin: "repository-authored" },
  { surface: "wire/stream-envelope", path: "publication.notification.context.subject", origin: "captured-hr-value" },
  { surface: "wire/stream-envelope", path: "publication.notification.context.workflow", origin: "repository-authored" },
  { surface: "wire/stream-envelope", path: "publication.notification.summary", origin: "repository-authored" },
  { surface: "wire/stream-envelope", path: "publication.notification.title", origin: "repository-authored" },

  ...workbookIntakeCatalog.origins.workbookOperations,
  ...commandResultCatalog.origins.intakeAndWorker,

  ...queueStreamCatalog.origins.workerAuthority,
  ...runDetailCatalog.origins.causalProvenance,
  { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.groups[].operatorFields[].display.cases[].text", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.groups[].operatorFields[].display.cases[].value", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].timeline[].operatorFields[].display.cases[].text", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].timeline[].operatorFields[].display.cases[].value", origin: "repository-authored" },
  ...assistantCatalog.origins,
  { surface: "wire/chatgpt-ocr-test", path: "model", origin: "external-text" },
  { surface: "wire/profile-first-run-check", path: "report.results[].summary", origin: "local-filesystem-name" },
  { surface: "wire/profile-first-run-check", path: "report.results[].availableFor[]", origin: "repository-authored" },
  { surface: "wire/profile-first-run-check", path: "report.results[].impact", origin: "repository-authored" },
  { surface: "wire/profile-first-run-check", path: "report.results[].remediation", origin: "repository-authored" },
  { surface: "wire/chatgpt-ocr-test", path: "message", origin: "repository-authored" },
  { surface: "wire/chatgpt-account", path: "account.account.message", origin: "repository-authored" },
  { surface: "wire/chatgpt-account", path: "account.account.name", origin: "external-text" },
  { surface: "wire/chatgpt-account", path: "account.message", origin: "repository-authored" },
  { surface: "wire/chatgpt-account", path: "account.name", origin: "external-text" },
  { surface: "wire/chatgpt-start", path: "message", origin: "repository-authored" },
  { surface: "wire/chatgpt-completion", path: "account.message", origin: "repository-authored" },
  { surface: "wire/chatgpt-completion", path: "account.name", origin: "external-text" },
  { surface: "wire/chatgpt-completion", path: "message", origin: "repository-authored" },
  { surface: "wire/chatgpt-cancel", path: "message", origin: "repository-authored" },
  ...runDetailCatalog.origins.failureDisplay,
  { surface: "wire/stream-envelope", path: "rows[].value.value[].context.subject", origin: "captured-hr-value" },
  { surface: "wire/stream-envelope", path: "rows[].value.value[].context.workflow", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.groups[].key", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.groups[].label", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.reason", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "serverClock.zone", origin: "external-text" },
  { surface: "wire/activity-report", path: "volume.timeZone", origin: "external-text" },
  { surface: "wire/activity-report", path: "volume.interval.start", origin: "repository-authored" },
  { surface: "wire/activity-report", path: "volume.interval.endExclusive", origin: "repository-authored" },
  { surface: "wire/activity-report", path: "volume.buckets[].start", origin: "repository-authored" },
  { surface: "wire/activity-report", path: "volume.buckets[].endExclusive", origin: "repository-authored" },

  ...runDetailCatalog.origins.detailAndSections,


  { surface: "wire/editable-settings", path: "deployment", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "protectedSettings.readback.entries", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "protectedSettings.entries.ucpathPassword.value", origin: "protected-value" },
  { surface: "wire/editable-settings", path: "protectedSettings.entries.ucpathUserId.value", origin: "protected-value" },
  { surface: "wire/editable-settings", path: "protectedSettings.rows[].label", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "protectedSettings.rows[].purpose", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].catalogKey", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].control.fields[].name", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].path", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].defaultValue[]", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].activeValue", origin: "operator-authored" },
  { surface: "wire/native-path-picker", path: "path", origin: "external-text" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].activeValue[]", origin: "operator-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].effectiveValue[]", origin: "operator-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].settingsValue[]", origin: "operator-authored" },
  { surface: "wire/editable-settings", path: "sections[].description", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].label", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].defaultValue", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].description", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].effectiveValue", origin: "operator-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].hazard", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].label", origin: "repository-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].settingsValue", origin: "operator-authored" },
  { surface: "wire/editable-settings", path: "sections[].leaves[].unit", origin: "repository-authored" },
  ...runDetailCatalog.origins.producerAndReceipt,
  ...queueStreamCatalog.origins.streamReadError,
  ...runDetailCatalog.origins.resolutionAndProof,


  { surface: "os/notification-trigger-event", path: "summary", origin: "repository-authored" },
  ...queueStreamCatalog.origins.queueAndDay,
  ...runStartCatalog.origins.rerunAndPlan,
  ...queueStreamCatalog.origins.dayAndStream,

  { surface: "wire/bootstrap", path: "actor.label", origin: "operator-authored" },
  { surface: "wire/bootstrap", path: "featureAvailability[].availability.reason", origin: "repository-authored" },

  { surface: "wire/bootstrap", path: "preflight[].blocks[]", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "preflight[].detail", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "preflight[].label", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "preflight[].remediation", origin: "repository-authored" },

  { surface: "wire/bootstrap", path: "workflows[].availability.reason", origin: "repository-authored" },
  // WorkflowCodeSchema limits values to lowercase short codes, so no free-text disposition is required.
  { surface: "wire/bootstrap", path: "workflows[].label", origin: "repository-authored" },

  { surface: "wire/bootstrap", path: "workflows[].start.summary", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.fields[].label", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.fields[].description", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.fields[].options[].label", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.fields[].options[].value", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.fields[].placeholder", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.pdfInput.fixed", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.successMessage.segments[].plural", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.successMessage.segments[].singular", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.successMessage.segments[].text", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.title.segments[].plural", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.title.segments[].singular", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.uploadRun.title.segments[].text", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.placeholder", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.workbookRows.typeId", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.parser.split.delimiters[]", origin: "repository-authored" },
  ...["workflows[].start.inputRun.parser", "workflows[].start.inputRun.typedInput.modes[].parser.spec"].flatMap(parser =>
    ["constants", "rules[].constants"].map(key => ({ surface: "wire/bootstrap", path: `${parser}.${key}[].value.text`, origin: "repository-authored" as const }))),
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.parser.unmatched", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].parser.missingRefusal", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].parser.shapeRefusal", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].parser.spec.unmatched", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.controls[].label", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.controls[].refusal", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.controls[].modes[]", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.description", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.initialMode", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modeLabel", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].defaults[].value.text", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].display.missing", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].display.separator", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].inputLabel", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].label", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].parser.delimiter", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].parser.missing", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].parser.spec.split.delimiters[]", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].placeholder", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.typedInput.modes[].value", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.examples[].label", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.examples[].note", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.inputRun.examples[].text", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.steps[].label", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.steps[].control.inputField", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.steps[].control.reason", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.steps[].control.stop", origin: "repository-authored" },

  { surface: "wire/bootstrap", path: "workflows[].start.steps[].control.form.fields[].label", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.steps[].control.form.fields[].help", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.steps[].control.form.fields[].values[]", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.steps[].control.form.fields[].requiredWhen.equals", origin: "repository-authored" },
  { surface: "wire/bootstrap", path: "workflows[].start.steps[].control.form.fields[].replaces.nodeId", origin: "repository-authored" },
  ...["label", "stop", "members[].workflow", "members[].nodes[]", "target.workflow", "selection.inputField",
    "manual.form.fields[].label", "manual.form.fields[].help", "manual.form.fields[].values[]", "manual.form.fields[].requiredWhen.equals", "manual.form.fields[].replaces.nodeId",
  ].map(path => ({ surface: "wire/bootstrap", path: `workflows[].start.rows[].${path}`, origin: "repository-authored" as const })),

  { surface: "wire/activity-report", path: "categories[].category.reason", origin: "repository-authored" },
  { surface: "wire/activity-report", path: "durations.longestMs.reason", origin: "repository-authored" },
  { surface: "wire/activity-report", path: "durations.medianMs.reason", origin: "repository-authored" },
  { surface: "wire/activity-report", path: "people.reason", origin: "repository-authored" },
  { surface: "wire/activity-report", path: "workflows[].registration.label", origin: "repository-authored" },
  { surface: "wire/activity-report", path: "workflows[].registration.reason", origin: "repository-authored" },


  { surface: "wire/cross-date-search", path: "nextCursor.reason", origin: "repository-authored" },
  { surface: "wire/cross-date-search", path: "nextCursor.value", origin: "repository-authored" },
  { surface: "wire/cross-date-search", path: "snapshot.token", origin: "repository-authored" },
  { surface: "wire/cross-date-search", path: "results[].metadata.actor.value", origin: "captured-hr-value" },
  { surface: "wire/cross-date-search", path: "results[].metadata.subject.value", origin: "captured-hr-value" },
  { surface: "wire/cross-date-search", path: "results[].displayTitle", origin: "captured-hr-value" },
  { surface: "wire/cross-date-search", path: "results[].registration.categoryId", origin: "repository-authored" },
  { surface: "wire/cross-date-search", path: "results[].registration.code", origin: "repository-authored" },
  { surface: "wire/cross-date-search", path: "results[].registration.label", origin: "repository-authored" },
  { surface: "wire/cross-date-search", path: "results[].registration.reason", origin: "repository-authored" },
  { surface: "wire/cross-date-search", path: "results[].endedAt.reason", origin: "repository-authored" },
  { surface: "wire/cross-date-search", path: "results[].retryOf.reason", origin: "repository-authored" },
  { surface: "wire/cross-date-search", path: "results[].runNumber.reason", origin: "repository-authored" },


  { surface: "wire/action-descriptor", path: "confirm.body", origin: "repository-authored" },
  { surface: "wire/action-descriptor", path: "confirm.confirmLabel", origin: "repository-authored" },
  { surface: "wire/action-descriptor", path: "confirm.title", origin: "repository-authored" },
  { surface: "wire/action-descriptor", path: "detail", origin: "repository-authored" },
  { surface: "wire/action-descriptor", path: "key", origin: "repository-authored" },
  { surface: "wire/action-descriptor", path: "label", origin: "repository-authored" },
  { surface: "wire/action-descriptor", path: "navigate.runId", origin: "repository-authored" },

  { surface: "wire/artifact-resource", path: "message", origin: "repository-authored" },
  { surface: "wire/artifact-resource", path: "reason", origin: "repository-authored" },



  { surface: "wire/capture-pointer", path: "dimensions.reason", origin: "repository-authored" },

  { surface: "wire/storage-doctor", path: "authorityUpgrades.cause.summary", origin: "repository-authored" },
  { surface: "wire/storage-doctor", path: "recovery.cause.summary", origin: "repository-authored" },
  { surface: "wire/storage-doctor", path: "protectedSettings.cause.summary", origin: "repository-authored" },
  { surface: "wire/storage-doctor", path: "authority.cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor", path: "backup.cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor", path: "backup.latest.generationGap.reason", origin: "repository-authored" },
  { surface: "wire/storage-doctor", path: "backup.latest.restoreEligibility.reason", origin: "repository-authored" },
  { surface: "wire/storage-doctor", path: "counts.cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor", path: "spanAuthority.cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor", path: "spanAuthority.problems[].summary", origin: "external-text" },
  { surface: "wire/storage-doctor", path: "restoreCandidates[].cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor", path: "restoreCandidates[].generationGap.reason", origin: "repository-authored" },
  { surface: "wire/storage-doctor", path: "restoreCandidates[].restoreEligibility.reason", origin: "repository-authored" },
  { surface: "wire/storage-doctor", path: "service.message", origin: "repository-authored" },
  { surface: "wire/storage-doctor", path: "service.reason", origin: "repository-authored" },

  { surface: "wire/storage-doctor", path: "spanAuthority.problems[].recordKey", origin: "repository-authored" },

  { surface: "wire/storage-doctor-latest", path: "report.authorityUpgrades.cause.summary", origin: "repository-authored" },
  { surface: "wire/storage-doctor-latest", path: "report.recovery.cause.summary", origin: "repository-authored" },
  { surface: "wire/storage-doctor-latest", path: "report.protectedSettings.cause.summary", origin: "repository-authored" },
  { surface: "wire/storage-doctor-latest", path: "report.authority.cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor-latest", path: "report.backup.cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor-latest", path: "report.backup.latest.generationGap.reason", origin: "repository-authored" },
  { surface: "wire/storage-doctor-latest", path: "report.backup.latest.restoreEligibility.reason", origin: "repository-authored" },
  { surface: "wire/storage-doctor-latest", path: "report.counts.cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor-latest", path: "report.spanAuthority.cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor-latest", path: "report.spanAuthority.problems[].summary", origin: "external-text" },
  { surface: "wire/storage-doctor-latest", path: "report.restoreCandidates[].cause.summary", origin: "external-text" },
  { surface: "wire/storage-doctor-latest", path: "report.restoreCandidates[].generationGap.reason", origin: "repository-authored" },
  { surface: "wire/storage-doctor-latest", path: "report.restoreCandidates[].restoreEligibility.reason", origin: "repository-authored" },
  { surface: "wire/storage-doctor-latest", path: "report.service.message", origin: "repository-authored" },
  { surface: "wire/storage-doctor-latest", path: "report.service.reason", origin: "repository-authored" },
  { surface: "wire/storage-doctor-latest", path: "report.spanAuthority.problems[].recordKey", origin: "repository-authored" },

  { surface: "wire/workflow-explorer", path: "workflows[].actions[]", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].category", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].edges[].label", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].enqueue", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].icon", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].inputSubject.value", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].label", origin: "operator-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].timeline[].label", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].coveragePoints[].detail", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].coveragePoints[].id", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].details[].key", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].details[].label", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].editableFields[].label", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].label", origin: "repository-authored" },

  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].purpose.text", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].purpose.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].summary.text", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].summary.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].shape.branches[].id", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].shape.cases[].name", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].shape.edgeId", origin: "repository-authored" },

  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].shape.condition.value", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].shape.condition.of.typeId", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].shape.statusKey", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].binding.note", origin: "repository-authored" },

  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].fields[].options[]", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].fields[].recorded.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].binding.storeNamespace", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].contractSource.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].implSource.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].subject.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].subject.reviewedReasonId", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].title", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].ui[].catalogId", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].ui[].driverSource", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].ui[].label", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].ui[].verifiedAt", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].writeSafety.recoveryAbsence.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].nodes[].tasks[].writeSafety.unverifiableByPage.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].scenarios[].source.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].sources.descriptor.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].sources.module.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].surfaces.inputRun.placeholder", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].surfaces.intake.reason", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].systems[]", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].verdicts[].key", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].verdicts[].label", origin: "repository-authored" },
  { surface: "wire/workflow-explorer", path: "workflows[].verdicts[].tone", origin: "repository-authored" },












  ...workbookIntakeCatalog.origins.intakeSession,


  { surface: "wire/diagnostic-bundle", path: "contents[].key", origin: "repository-authored" },
  { surface: "wire/diagnostic-bundle", path: "contents[].detail", origin: "repository-authored" },
  { surface: "wire/diagnostic-bundle", path: "contents[].mediaType", origin: "repository-authored" },
  { surface: "wire/diagnostic-bundle", path: "redaction.warnings[]", origin: "repository-authored" },

  { surface: "durable/failure-record", path: "debug.stack", origin: "external-text",
    exception: "Thrown Error stack is processed by failureDebugDetails in src/backend/runtime/execution/run-failure.ts using sanitizeDebugText before failure terminalization writes durable authority; credentials and regulated identifiers are removed." },
  { surface: "durable/failure-record", path: "debug.causes[]", origin: "external-text",
    exception: "Thrown cause messages are processed by failureDebugDetails in src/backend/runtime/execution/run-failure.ts using sanitizeDebugText before failure terminalization writes durable authority; credentials and regulated identifiers are removed." },
  { surface: "durable/failure-record", path: "causeChain[].summary", origin: "external-text",
    exception: "each cause's own thrown message, same reason as `summary` and dropped by the same advisory declaration." },
  { surface: "durable/failure-record", path: "page.titleRedacted", origin: "declared-redacted" },
  { surface: "durable/failure-record", path: "page.urlRedacted", origin: "declared-redacted" },
  { surface: "durable/failure-record", path: "remediation[].message", origin: "external-text",
    exception: "composed beside a closed `kind`, but it may quote the thrown message, so it is held to the untrusted class rather than assumed authored." },
  { surface: "durable/failure-record", path: "subject.expected.displayRedacted", origin: "declared-redacted" },
  { surface: "durable/failure-record", path: "subject.observed.displayRedacted", origin: "declared-redacted" },
  { surface: "durable/failure-record", path: "summary", origin: "external-text",
    exception: "ref operator-trust SS2.1 / D142: `error.message` verbatim is what tells the operator WHY, and the charter requires a thrown message to name the offending value. It is durable and operator-visible on purpose; the advisory drops it because that surface leaves the machine." },

  { surface: "durable/evidence-receipt", path: "decisions[].reason", origin: "repository-authored" },
  { surface: "durable/evidence-receipt", path: "input[].source.eventId", origin: "captured-hr-value" },
  { surface: "durable/evidence-receipt", path: "input[].source.sourceId", origin: "captured-hr-value" },
  { surface: "durable/evidence-receipt", path: "observations[].source.eventId", origin: "captured-hr-value" },
  { surface: "durable/evidence-receipt", path: "observations[].source.sourceId", origin: "captured-hr-value" },
  { surface: "durable/evidence-receipt", path: "output[].source.eventId", origin: "captured-hr-value" },
  { surface: "durable/evidence-receipt", path: "output[].source.sourceId", origin: "captured-hr-value" },
  { surface: "durable/evidence-receipt", path: "input[].reason", origin: "repository-authored" },
  { surface: "durable/evidence-receipt", path: "observations[].reason", origin: "repository-authored" },
  { surface: "durable/evidence-receipt", path: "output[].reason", origin: "repository-authored" },
  { surface: "durable/evidence-receipt", path: "warnings[].summary", origin: "external-text",
    exception: "src/backend/runs/provenance/evidence-receipt.ts copies `failure.summary` into the uncertainty warning; the receipt inherits the failure record's exception, not a second one." },

  { surface: "durable/notification-record", path: "summary", origin: "repository-authored" },
  { surface: "durable/notification-record", path: "title", origin: "repository-authored" },

  { surface: "durable/diagnostic-bundle", path: "redaction.warnings[]", origin: "repository-authored" },

  // The operator query is retained only in insert-only evidence; workbook cells exclude this possible identifier.
  { surface: "durable/run-search-index", path: "metadata.actor.value", origin: "captured-hr-value" },
  { surface: "durable/run-search-index", path: "metadata.subject.value", origin: "captured-hr-value" },
  { surface: "durable/run-search-gram", path: "token", origin: "captured-hr-value" },
  { surface: "durable/run-search-actor-link", path: "sourceId", origin: "repository-authored" },
  { surface: "durable/operator-xlsx-export", path: "download.contentDisposition", origin: "repository-authored" },
  { surface: "durable/operator-xlsx-export", path: "selection.query.q", origin: "captured-hr-value" },
  { surface: "durable/operator-xlsx-export", path: "selection.query.facets.subject", origin: "captured-hr-value" },
  { surface: "durable/operator-xlsx-export", path: "workbook.sheetNames[]", origin: "repository-authored" },

  { surface: "file/ledger-entry", path: "payload.idempotencyKey", origin: "captured-hr-value",
    exception: "the permanent key IS the external transaction's natural identity (ref write-safety SS3); a redacted key names no transaction and the dedupe fence could not be re-derived from it." },
  { surface: "file/ledger-entry", path: "payload.proof.value", origin: "captured-hr-value",
    exception: "the schema-bound proof the external system returned is the whole content of a filed-transaction record (ref write-safety SS6). A ledger of digests proves nothing was filed. It never leaves `.tracker/ledger/`." },


  { surface: "os/notification-projection", path: "summary", origin: "repository-authored" },
  { surface: "os/notification-projection", path: "title", origin: "repository-authored" },
  ]),
);

/** A publication's `listed` row is the notification wire its `publication.notification` is, and its `target` is what
 * `GET /notifications/{id}/target` serves: a recovery or command result carries the command request and result it names. */
const PUBLICATION_LEAF_ORIGINS: readonly SurfaceLeafOrigin[] = (() => {
  const carried = new Set(decidableLeaves(DashboardStreamEnvelopeSchema).map(({ path }) => path));
  const listed = ROUTE_LEAF_ORIGINS.flatMap(entry => entry.surface === "wire/stream-envelope" && entry.path.startsWith("publication.notification.")
    ? [{ ...entry, path: `listed.${entry.path.slice("publication.notification.".length)}` }] : []);
  const target: readonly (readonly [string, LeafOrigin])[] = [
    ["days", "repository-authored"],
    ["request.reason", "operator-authored"],
    ["request.payload.reason", "operator-authored"],
    ["request.payload.patch", "operator-authored"],
    ["request.payload.displayName", "operator-authored"],
    ["request.payload.correctedValue", "captured-hr-value"],
    ["request.payload.entries.ucpathPassword.set", "protected-value"],
    ["request.payload.entries.ucpathUserId.set", "protected-value"],
    ["request.payload.fields.answers[].raw", "captured-hr-value"],
    ["request.payload.fields.answers[].reason", "captured-hr-value"],
    ["request.payload.fields.answers[].value", "captured-hr-value"],
    ["request.payload.ocrApproval.selectedRecordIds[]", "repository-authored"],
    ["request.payload.result.value", "captured-hr-value"],
    ["request.payload.rowId", "captured-hr-value"],
    ["request.payload.sheet", "captured-hr-value"],
    ["request.payload.sheetId", "captured-hr-value"],
    ["request.target.key", "captured-hr-value"],
    ["request.target.typeId", "captured-hr-value"],
    ["request.target.libraryId", "repository-authored"],
    ["request.target.operationId", "repository-authored"],
    ["result.entries", "protected-value"],
    ["result.message", "captured-hr-value"],
    ["result.workerStartup.detail", "external-text"],
    ["result.workerStartup.message", "repository-authored"],
    ["results[].detail", "repository-authored"],
    ["results[].workerStartup.detail", "external-text"],
    ["results[].workerStartup.message", "repository-authored"],
  ];
  return [...listed, ...target.map(([path, origin]) => ({ surface: "wire/stream-envelope", path: `target.${path}`, origin }))]
    .filter(entry => carried.has(entry.path));
})();

export const SURFACE_LEAF_ORIGINS: readonly SurfaceLeafOrigin[] = Object.freeze([
  ...ROUTE_LEAF_ORIGINS,
  ...runPanelLeafOrigins(ROUTE_LEAF_ORIGINS, decidableLeaves(DashboardStreamEnvelopeSchema), decidableLeaves(RunPanelBatchSchema)),
  ...PUBLICATION_LEAF_ORIGINS,
]);
