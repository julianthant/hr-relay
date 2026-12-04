import { runPanelLeafOrigins } from "./run-panel-leaf-origins.js";

import { RunPanelBatchSchema } from "../../../../src/models/dashboard/run-panel-batch.js";
import { DashboardStreamEnvelopeSchema } from "../../../../src/models/dashboard/subscription.js";
import { notificationCatalog, publicationLeafOrigins } from "./redaction-surface-audit/notification-surfaces.js";
import { runEvidenceCatalog } from "./redaction-surface-audit/run-evidence-surfaces.js";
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
import { SurfaceLeafOriginSchema, type RedactionSurface, type SurfaceLeafOrigin } from "./redaction-surface-audit/surface-contract.js";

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
  ...runEvidenceCatalog.surfaces.diagnosticAttachmentRead,
  ...reportingCatalog.surfaces.activityCalendarAndSearch,
  ...queueStreamCatalog.surfaces.actionDescriptor,
  ...runEvidenceCatalog.surfaces.artifactsAndCaptures,
  ...operatorAdministrationCatalog.surfaces.storageHistoryAndSettings,
  ...assistantCatalog.surfaces,
  ...operatorAdministrationCatalog.surfaces.profileAccountAndPicker,
  ...workflowDefinitionCatalog.surfaces.explorer,
  ...workbookIntakeCatalog.surfaces.intakeSession,
  ...runEvidenceCatalog.surfaces.failureAndReceipt,
  ...notificationCatalog.surfaces.durableInbox,
  ...runEvidenceCatalog.surfaces.durableDiagnosticBundle,
  ...reportingCatalog.surfaces.retainedIndexAndExport,
  ...runStartCatalog.surfaces.startPlan,
  ...runEvidenceCatalog.surfaces.ledger,

  ...notificationCatalog.surfaces.osDelivery,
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
  ...notificationCatalog.origins.publication,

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
  ...notificationCatalog.origins.streamedInbox,
  ...workflowDefinitionCatalog.origins.workflowGroupsAndClock,
  ...reportingCatalog.origins.activityVolume,

  ...runDetailCatalog.origins.detailAndSections,


  ...operatorAdministrationCatalog.origins.settingsAndPicker,
  ...runDetailCatalog.origins.producerAndReceipt,
  ...queueStreamCatalog.origins.streamReadError,
  ...runDetailCatalog.origins.resolutionAndProof,


  ...notificationCatalog.origins.osTrigger,
  ...queueStreamCatalog.origins.queueAndDay,
  ...runStartCatalog.origins.rerunAndPlan,
  ...queueStreamCatalog.origins.dayAndStream,

  ...workflowDefinitionCatalog.origins.bootstrapDefinitions,

  ...reportingCatalog.origins.activityDayAndSearch,


  ...queueStreamCatalog.origins.actionDescriptor,

  ...runEvidenceCatalog.origins.artifactsAndCaptures,

  ...operatorAdministrationCatalog.origins.storageDoctor,

  ...workflowDefinitionCatalog.origins.explorerDefinitions,












  ...workbookIntakeCatalog.origins.intakeSession,


  ...runEvidenceCatalog.origins.failureAndReceipt,

  ...notificationCatalog.origins.durableInbox,

  ...runEvidenceCatalog.origins.durableDiagnosticWarnings,

  ...reportingCatalog.origins.retainedSearchAndExport,

  ...runEvidenceCatalog.origins.ledger,


  ...notificationCatalog.origins.osProjection,
  ]),
);

const PUBLICATION_LEAF_ORIGINS = publicationLeafOrigins(ROUTE_LEAF_ORIGINS);

export const SURFACE_LEAF_ORIGINS: readonly SurfaceLeafOrigin[] = Object.freeze([
  ...ROUTE_LEAF_ORIGINS,
  ...runPanelLeafOrigins(ROUTE_LEAF_ORIGINS, decidableLeaves(DashboardStreamEnvelopeSchema), decidableLeaves(RunPanelBatchSchema)),
  ...PUBLICATION_LEAF_ORIGINS,
]);
