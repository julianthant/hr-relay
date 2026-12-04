import { PlannedRunOutputSchema } from "../../../../../src/models/dashboard/run-outputs.js";
import { RerunValuesResponseSchema } from "../../../../../src/models/dashboard/rerun-values.js";
import { RerunWarningWireSchema } from "../../../../../src/models/dashboard/rerun-warning.js";
import { StartPlanWireSchema } from "../../../../../src/models/dashboard/start-plan.js";
import type { RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

const PLANNED_OUTPUT_ORIGINS = ['name', 'sheetId', 'worksheetName', 'folderName', 'archiveName', 'people[].rowId', 'people[].label'] as const;

export const runStartCatalog: {
  readonly surfaces: {
    readonly plannedOutput: readonly RedactionSurface[];
    readonly rerunPreview: readonly RedactionSurface[];
    readonly startPlan: readonly RedactionSurface[];
  };
  readonly origins: {
    readonly declaredWorkbookReference: readonly SurfaceLeafOrigin[];
    readonly plannedOutput: readonly SurfaceLeafOrigin[];
    readonly recoveryAndCorrection: readonly SurfaceLeafOrigin[];
    readonly rerunAndPlan: readonly SurfaceLeafOrigin[];
  };
} = {
  surfaces: {
    plannedOutput: [
      { id: "wire/planned-run-output", egress: "operator-loopback", module: "src/models/dashboard/run-outputs.ts", schema: PlannedRunOutputSchema },
    ],
    rerunPreview: [
      { id: "wire/rerun-values", egress: "operator-loopback", module: "src/models/dashboard/rerun-values.ts", schema: RerunValuesResponseSchema },
      { id: "wire/rerun-warning", egress: "operator-loopback", module: "src/models/dashboard/rerun-warning.ts", schema: RerunWarningWireSchema },
    ],
    startPlan: [
      { id: "wire/start-plan", egress: "operator-loopback", module: "src/models/dashboard/start-plan.ts", schema: StartPlanWireSchema },
    ],
  },
  origins: {
    declaredWorkbookReference: [
      // A pick's typeId names the workflow's declared reference or check, never a library value.
      ...['recovery', 'correction'].map(owner => ({ surface: 'wire/run-detail-section', path: `payload.value.${owner}.request.workbookReferences[].typeId`, origin: 'repository-authored' as const })),
    ],
    plannedOutput: [
      ...PLANNED_OUTPUT_ORIGINS.flatMap(path => ['wire/planned-run-output', 'wire/start-plan'].map(surface => ({ surface,
        path: surface === 'wire/start-plan' ? `planned[].outputs[].${path}` : path, origin: 'captured-hr-value' as const }))),
    ],
    recoveryAndCorrection: [
      ...['versionId', 'libraryId', 'sheetId'].map(path => ({ surface: 'wire/run-detail-section', path: `payload.value.recovery.request.workbookReferences[].${path}`, origin: 'captured-hr-value' as const })),
      { surface: 'wire/run-detail-section', path: 'payload.value.recovery.request.workbookReferences[].selectedRow.sheetId', origin: 'captured-hr-value' },
      { surface: 'wire/run-detail-section', path: 'payload.value.recovery.request.workbookReferences[].selectedRow.rowId', origin: 'captured-hr-value' },
      { surface: 'wire/run-detail-section', path: 'payload.value.recovery.prefill', origin: 'captured-hr-value' },
      { surface: 'wire/run-detail-section', path: 'payload.value.recovery.correction.placeholder', origin: 'repository-authored' },
      ...['gateId', 'inputField'].flatMap(field => [
        { surface: 'wire/run-detail-section', path: `payload.value.recovery.request.rerunSource.gateCorrection.${field}`, origin: 'repository-authored' as const },
        { surface: 'wire/start-plan', path: `rerun.source.gateCorrection.${field}`, origin: 'repository-authored' as const },
        { surface: 'wire/rerun-warning', path: `rerun.source.gateCorrection.${field}`, origin: 'repository-authored' as const },
      ]),
      ...['confirm.body', 'confirm.confirmLabel', 'confirm.title', 'inputField', 'label', 'pattern', 'placeholder',
        'request.rerunSource.copiedFrom[].targetStepKey', 'request.rerunSource.failureCorrection.failureId', 'request.rerunSource.failureCorrection.inputField',
        'request.rerunSource.gateCorrection.gateId', 'request.rerunSource.gateCorrection.inputField', 'request.rerunSource.selectedStepKeys[]', 'request.selectedStepKeys[]',
        'request.stepOmissions[].labels', 'request.stepOmissions[].workflow',
      ].map(path => ({ surface: 'wire/run-detail-section', path: `payload.value.correction.${path}`, origin: 'repository-authored' as const })),
      { surface: 'wire/run-detail-section', path: 'payload.value.correction.request.requestedInstance', origin: 'operator-authored' },
      ...['stepOmissions[].facts', 'submissions[]', 'workbookReferences[].versionId', 'workbookReferences[].libraryId', 'workbookReferences[].sheetId',
        'workbookReferences[].selectedRow.sheetId', 'workbookReferences[].selectedRow.rowId',
      ].map(path => ({ surface: 'wire/run-detail-section', path: `payload.value.correction.request.${path}`, origin: 'captured-hr-value' as const })),
    ],
    rerunAndPlan: [
      { surface: "wire/rerun-values", path: "snapshot.steps[].key", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.retainedSteps[].key", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.children[].steps[].key", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.typed[].workflow", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.typed[].labels", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.typed[].facts", origin: "captured-hr-value" },
      { surface: "wire/rerun-values", path: "snapshot.sourceInput.value", origin: "captured-hr-value" },
      { surface: "wire/rerun-values", path: "snapshot.spreadsheets[].typeId", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.spreadsheets[].libraryId", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.spreadsheets[].versionId", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.spreadsheets[].sheetId", origin: "captured-hr-value" },
      { surface: "wire/rerun-values", path: "snapshot.spreadsheets[].selectedRow.sheetId", origin: "captured-hr-value" },
      { surface: "wire/rerun-values", path: "snapshot.spreadsheets[].selectedRow.rowId", origin: "captured-hr-value" },
      { surface: "wire/rerun-values", path: "snapshot.values[].label", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.values[].targetStepKey", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.values[].sourceStepKey", origin: "repository-authored" },
      { surface: "wire/rerun-values", path: "snapshot.values[].value", origin: "captured-hr-value" },
      { surface: "wire/rerun-values", path: "snapshot.transactions[].stepKey", origin: "repository-authored" },
      {"surface": "wire/rerun-warning", "path": "rerun.source.failureCorrection.failureId", "origin": "repository-authored"},
      {"surface": "wire/rerun-warning", "path": "rerun.source.failureCorrection.inputField", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.confirm.body", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.confirm.confirmLabel", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.confirm.title", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.correction.actionLabel", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.correction.code", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.correction.label", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.correction.nodeId", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.correction.pattern", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.requestedInstance", "origin": "operator-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.rerunSource.copiedFrom[].targetStepKey", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.rerunSource.failureCorrection.failureId", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.rerunSource.failureCorrection.inputField", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.rerunSource.selectedStepKeys[]", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.selectedStepKeys[]", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.stepOmissions[].facts", "origin": "captured-hr-value"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.stepOmissions[].labels", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.stepOmissions[].workflow", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.request.submissions[]", "origin": "captured-hr-value"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.retry.confirm.body", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.retry.confirm.confirmLabel", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.retry.confirm.title", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.retry.detail", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.retry.key", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.retry.label", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.recovery.retry.navigate.runId", "origin": "repository-authored"},
      {"surface": "wire/start-plan", "path": "rerun.source.failureCorrection.failureId", "origin": "repository-authored"},
      {"surface": "wire/start-plan", "path": "rerun.source.failureCorrection.inputField", "origin": "repository-authored"},
      { surface: "wire/start-plan", path: "planned[].logicalKey", origin: "repository-authored" },
      { surface: "wire/start-plan", path: "rerun.source.selectedStepKeys[]", origin: "repository-authored" },
      { surface: "wire/start-plan", path: "rerun.source.copiedFrom[].targetStepKey", origin: "repository-authored" },
      { surface: "wire/rerun-warning", path: "rerun.source.selectedStepKeys[]", origin: "repository-authored" },
      { surface: "wire/rerun-warning", path: "rerun.source.copiedFrom[].targetStepKey", origin: "repository-authored" },
      { surface: "wire/start-plan", path: "planned[].title", origin: "captured-hr-value" },
      { surface: "wire/start-plan", path: "planned[].subtitle", origin: "captured-hr-value" },
      { surface: "wire/start-plan", path: "planned[].matchKey", origin: "captured-hr-value" },
      { surface: "wire/start-plan", path: "refused[].message", origin: "captured-hr-value" },
    ],
  },
};
