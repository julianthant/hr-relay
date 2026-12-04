import { runPanelLeafOrigins } from "./run-panel-leaf-origins.js";

import { ArtifactResourceWireSchema, CapturePointerWireSchema } from "../../../../src/models/dashboard/artifacts.js";
import { DiagnosticBundleWireSchema } from "../../../../src/models/dashboard/diagnostic-bundle.js";
import { RunPanelBatchSchema } from "../../../../src/models/dashboard/run-panel-batch.js";
import { DashboardStreamEnvelopeSchema } from "../../../../src/models/dashboard/subscription.js";
import { LedgerEntrySchema } from "../../../../src/rules/runs/ledger.js";
import { NotificationProjectionSchema, NotificationTriggerEventSchema } from "../../../../src/rules/notifications/notification-triggers.js";
import { NotificationRecordSchema } from "../../../../src/models/notifications/notifications.js";
import { DiagnosticBundleSchema } from "../../../../src/models/trust/diagnostic.js";
import { RunEvidenceReceiptSchema } from "../../../../src/models/trust/evidence.js";
import { FailureRecordSchema } from "../../../../src/models/trust/failure.js";
import { reportingCatalog } from "./redaction-surface-audit/reporting-surfaces.js";
import { operatorAdministrationCatalog } from "./redaction-surface-audit/operator-administration-surfaces.js";
import { workflowDefinitionCatalog } from "./redaction-surface-audit/workflow-definition-surfaces.js";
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
  ...workflowDefinitionCatalog.surfaces.bootstrap,
  ...workbookIntakeCatalog.surfaces.referenceWrite,
  { id: "wire/diagnostic-bundle", egress: "operator-loopback", module: "src/models/dashboard/diagnostic-bundle.ts", schema: DiagnosticBundleWireSchema },
  ...reportingCatalog.surfaces.activityCalendarAndSearch,
  ...queueStreamCatalog.surfaces.actionDescriptor,
  { id: "wire/artifact-resource", egress: "operator-loopback", module: "src/models/dashboard/artifacts.ts", schema: ArtifactResourceWireSchema },

  { id: "wire/capture-pointer", egress: "operator-loopback", module: "src/models/dashboard/artifacts.ts", schema: CapturePointerWireSchema },
  ...operatorAdministrationCatalog.surfaces.storageHistoryAndSettings,
  ...assistantCatalog.surfaces,
  ...operatorAdministrationCatalog.surfaces.profileAccountAndPicker,
  ...workflowDefinitionCatalog.surfaces.explorer,
  ...workbookIntakeCatalog.surfaces.intakeSession,
  { id: "durable/failure-record", egress: "durable-authority", module: "src/models/trust/failure.ts", schema: FailureRecordSchema },
  { id: "durable/evidence-receipt", egress: "durable-authority", module: "src/models/trust/evidence.ts", schema: RunEvidenceReceiptSchema },
  { id: "durable/notification-record", egress: "durable-authority", module: "src/models/notifications/notifications.ts", schema: NotificationRecordSchema },
  { id: "durable/diagnostic-bundle", egress: "durable-authority", module: "src/models/trust/diagnostic.ts", schema: DiagnosticBundleSchema },
  ...reportingCatalog.surfaces.retainedIndexAndExport,
  ...runStartCatalog.surfaces.startPlan,
  { id: "file/ledger-entry", egress: "durable-file", module: "src/rules/runs/ledger.ts", schema: LedgerEntrySchema },

  { id: "os/notification-projection", egress: "os-notification", module: "src/rules/notifications/notification-triggers.ts", schema: NotificationProjectionSchema },
  { id: "os/notification-trigger-event", egress: "os-notification", module: "src/rules/notifications/notification-triggers.ts", schema: NotificationTriggerEventSchema },
] satisfies readonly RedactionSurface[]);




const ROUTE_LEAF_ORIGINS: readonly SurfaceLeafOrigin[] = Object.freeze(
  SurfaceLeafOriginSchema.array().parse([
    ...workflowDefinitionCatalog.origins.reviewSpec,
    ...runDetailCatalog.origins.decisionsAndAnswers,
    ...queueStreamCatalog.origins.recordMembersAndParents,
    ...workflowDefinitionCatalog.origins.bootstrapWorkbookContracts,
    ...runStartCatalog.origins.declaredWorkbookReference,
    ...workflowDefinitionCatalog.origins.bootstrapReadiness,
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
  ...workflowDefinitionCatalog.origins.explorerDisplay,
  ...runDetailCatalog.origins.nativeSpanPaths,
  ...reportingCatalog.origins.activityPopulation,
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
  ...operatorAdministrationCatalog.origins.profileAndAccount,
  ...runDetailCatalog.origins.failureDisplay,
  { surface: "wire/stream-envelope", path: "rows[].value.value[].context.subject", origin: "captured-hr-value" },
  { surface: "wire/stream-envelope", path: "rows[].value.value[].context.workflow", origin: "repository-authored" },
  ...workflowDefinitionCatalog.origins.workflowGroupsAndClock,
  ...reportingCatalog.origins.activityVolume,

  ...runDetailCatalog.origins.detailAndSections,


  ...operatorAdministrationCatalog.origins.settingsAndPicker,
  ...runDetailCatalog.origins.producerAndReceipt,
  ...queueStreamCatalog.origins.streamReadError,
  ...runDetailCatalog.origins.resolutionAndProof,


  { surface: "os/notification-trigger-event", path: "summary", origin: "repository-authored" },
  ...queueStreamCatalog.origins.queueAndDay,
  ...runStartCatalog.origins.rerunAndPlan,
  ...queueStreamCatalog.origins.dayAndStream,

  ...workflowDefinitionCatalog.origins.bootstrapDefinitions,

  ...reportingCatalog.origins.activityDayAndSearch,


  ...queueStreamCatalog.origins.actionDescriptor,

  { surface: "wire/artifact-resource", path: "message", origin: "repository-authored" },
  { surface: "wire/artifact-resource", path: "reason", origin: "repository-authored" },



  { surface: "wire/capture-pointer", path: "dimensions.reason", origin: "repository-authored" },

  ...operatorAdministrationCatalog.origins.storageDoctor,

  ...workflowDefinitionCatalog.origins.explorerDefinitions,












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

  ...reportingCatalog.origins.retainedSearchAndExport,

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
