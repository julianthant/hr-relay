import { RunDetailSectionResponseSchema, RunDetailWireSchema } from "../../../../../src/models/dashboard/run-detail.js";
import { RunPanelBatchIdsSchema, RunPanelBatchSchema } from "../../../../../src/models/dashboard/run-panel-batch.js";
import type { LeafOrigin, RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

const OCR_REVIEW_ORIGINS: readonly Readonly<{ path: string; origin: LeafOrigin }>[] = [
  ...["approvedSnapshots[].records[]", "revision.records[]"].flatMap(prefix => ["address1", "address2", "city", "state", "postalCode", "country"].map(field =>
    ({ path: `${prefix}.contactAddress.fields.${field}`, origin: "captured-hr-value" as const }))),
  { path: "approvedSnapshots[].records[].fields.answers[].raw", origin: "captured-hr-value" },
  { path: "approvedSnapshots[].records[].fields.answers[].reason", origin: "captured-hr-value" },
  { path: "approvedSnapshots[].records[].fields.answers[].value", origin: "captured-hr-value" },
  { path: "revision.id", origin: "repository-authored" },
  { path: "revision.origin.key", origin: "repository-authored" },
  { path: "revision.records[].fields.answers[].raw", origin: "captured-hr-value" },
  { path: "revision.records[].fields.answers[].reason", origin: "captured-hr-value" },
  { path: "revision.records[].fields.answers[].value", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].input.dob", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].input.firstName", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].input.lastName", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].input.name", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.candidateEids[]", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.code", origin: "repository-authored" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.datesEid", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.department", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.eid", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.endDate", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.hrStatus", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.matchedEid", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.matchedName", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.name", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.search", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.startDate", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.details.terminationReason", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.activeStatus.reason", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.crmDates.dates.reason", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.output.signerName", origin: "captured-hr-value" },
  { path: "revision.seed.identities[].outcome.reason", origin: "external-text" },
  { path: "revision.seed.review.accounting.outcomes[].output.extraction.record.answers[].raw", origin: "captured-hr-value" },
  { path: "revision.seed.review.accounting.outcomes[].output.extraction.record.answers[].reason", origin: "captured-hr-value" },
  { path: "revision.seed.review.accounting.outcomes[].output.extraction.record.answers[].value", origin: "captured-hr-value" },
  { path: "revision.seed.review.accounting.outcomes[].output.extraction.source.actorId", origin: "operator-authored" },
  { path: "revision.seed.review.accounting.outcomes[].output.extraction.source.agentId", origin: "external-text" },
  { path: "revision.seed.review.accounting.outcomes[].output.extraction.source.invocation", origin: "external-text" },
  { path: "revision.seed.review.accounting.outcomes[].output.extraction.source.modelId", origin: "external-text" },
  { path: "revision.seed.review.accounting.outcomes[].output.extraction.source.providerId", origin: "external-text" },
  { path: "revision.seed.review.accounting.outcomes[]", origin: "captured-hr-value" },
  { path: "revision.seed.review.accounting.outcomes[].reason", origin: "external-text" },
  { path: "revision.seed.review.grouping.subjects[].displayName", origin: "captured-hr-value" },
  { path: "revision.seed.review.grouping.subjects[].matchKey", origin: "captured-hr-value" },
  { path: "revision.seed.review.records[].fields.answers[].raw", origin: "captured-hr-value" },
  { path: "revision.seed.review.records[].fields.answers[].reason", origin: "captured-hr-value" },
  { path: "revision.seed.review.records[].fields.answers[].value", origin: "captured-hr-value" },
  { path: "revision.seed.review.records[].lookup.name", origin: "captured-hr-value" },
  { path: "revision.seed.review.records[].subjectName", origin: "captured-hr-value" },
  { path: "revision.seed.review.roster.workbookId", origin: "repository-authored" },
  { path: "revision.seed.review.roster.rows[].rowId", origin: "captured-hr-value" },
  { path: "revision.seed.review.roster.rows[].sheetId", origin: "captured-hr-value" },
  { path: "revision.seed.review.roster.rows[].name", origin: "captured-hr-value" },
];

const ANSWER_LEAF_ORIGINS: readonly (readonly [string, LeafOrigin])[] = [
  ["optionId", "repository-authored"], ["label", "captured-hr-value"], ["actor.name", "operator-authored"], ["actor.onBehalfOf.name", "operator-authored"],
];
const DECISION_LEAF_ORIGINS: readonly (readonly [string, LeafOrigin])[] = [
  ...["choiceLabel", "spreadsheetDifferences[].rows[].label", "options[].id", "options[].label", "options[].hint", "options[].confirm.body",
    "options[].confirm.confirmLabel", "options[].confirm.title",
    "options[].input.label", "options[].input.pattern", "options[].input.placeholder",
    "options[].input.table.columns[].id", "options[].input.table.columns[].label", "options[].input.table.rows[].cells[].columnId",
    "options[].input.table.typed.label", "options[].input.table.typed.pattern", "options[].input.table.typed.placeholder",
    "options[].send.actionKey", "options[].send.arm", "options[].send.family", "options[].send.gateNodeId",
    "options[].send.type"].map(path => [path, "repository-authored"] as const),
  ...["title", "context", "spreadsheetDifferences[].source", "spreadsheetDifferences[].rows[].run", "spreadsheetDifferences[].rows[].spreadsheet",
    "options[].input.prefill", "options[].input.table.title", "options[].input.table.rows[].cells[].value", "options[].input.table.rows[].id",
    "options[].input.table.rows[].name", "options[].input.table.rows[].rowId", "options[].input.table.rows[].sheetId"].map(path => [path, "captured-hr-value"] as const),
  ...ANSWER_LEAF_ORIGINS.map(([path, origin]) => [`answer.${path}`, origin] as const),
];

export const runDetailCatalog: {
  readonly surfaces: {
    readonly detailAndBatch: readonly RedactionSurface[];
  };
  readonly origins: {
    readonly decisionsAndAnswers: readonly SurfaceLeafOrigin[];
    readonly ocrReview: readonly SurfaceLeafOrigin[];
    readonly referenceChoices: readonly SurfaceLeafOrigin[];
    readonly workbookOperations: readonly SurfaceLeafOrigin[];
    readonly previewAndLogRows: readonly SurfaceLeafOrigin[];
    readonly nativeSpanPaths: readonly SurfaceLeafOrigin[];
    readonly causalProvenance: readonly SurfaceLeafOrigin[];
    readonly failureDisplay: readonly SurfaceLeafOrigin[];
    readonly detailAndSections: readonly SurfaceLeafOrigin[];
    readonly producerAndReceipt: readonly SurfaceLeafOrigin[];
    readonly resolutionAndProof: readonly SurfaceLeafOrigin[];
  };
} = {
  surfaces: {
    detailAndBatch: [
      { id: "wire/run-detail", egress: "operator-loopback", module: "src/models/dashboard/run-detail.ts", schema: RunDetailWireSchema },
      { id: "wire/run-detail-section", egress: "operator-loopback", module: "src/models/dashboard/run-detail.ts", schema: RunDetailSectionResponseSchema },
      { id: "request/run-panel-batch", egress: "operator-loopback", module: "src/models/dashboard/run-panel-batch.ts", schema: RunPanelBatchIdsSchema },
      { id: "wire/run-panel-batch", egress: "operator-loopback", module: "src/models/dashboard/run-panel-batch.ts", schema: RunPanelBatchSchema },
    ],
  },
  origins: {
    decisionsAndAnswers: [
      ...([
        ["wire/run-detail", "decision."], ["wire/run-detail", "gate.decision."], ["wire/run-detail-section", "payload.decision."],
        ["wire/run-detail-section", "payload.value.decision."], ["wire/run-detail-section", "payload.referenceChoices[].resolution.decision."],
        ["wire/run-detail-section", "payload.operations[].resolution.decision."], ["wire/run-detail", "settledSaveDecisions[].decision."],
      ] as const).flatMap(([surface, prefix]) => DECISION_LEAF_ORIGINS.map(([path, origin]) => ({ surface, path: `${prefix}${path}`, origin }))),
      ...([
        ["wire/run-detail", "gate.answer."], ["wire/run-detail-section", "payload.referenceChoices[].resolution.answer."],
        ["wire/run-detail-section", "payload.operations[].resolution.answer."],
      ] as const).flatMap(([surface, prefix]) => ANSWER_LEAF_ORIGINS.map(([path, origin]) => ({ surface, path: `${prefix}${path}`, origin }))),
    ],
    ocrReview: [
      ...[
        { surface: "wire/run-detail-section", prefix: "payload.ocr" },
      ].flatMap(({ surface, prefix }) => OCR_REVIEW_ORIGINS.map(({ path, origin }) => ({ surface, path: `${prefix}.${path}`, origin }))),
    ],
    referenceChoices: [
      ...['native.spanPath', 'libraryId', 'resolution.target.libraryId', 'resolution.action.confirm.body', 'resolution.action.confirm.confirmLabel',
        'resolution.action.confirm.title', 'resolution.action.detail', 'resolution.action.key', 'resolution.action.label',
        'resolution.action.navigate.runId'].map(path => ({ surface: 'wire/run-detail-section', path: `payload.referenceChoices[].${path}`, origin: 'repository-authored' as const })),
      ...['key', 'typeId', 'resolution.target.key', 'resolution.target.typeId'].map(path => ({ surface: 'wire/run-detail-section', path: `payload.referenceChoices[].${path}`, origin: 'captured-hr-value' as const })),
      { surface: 'wire/run-detail-section', path: 'payload.referenceChoices[].resolution.candidates[]', origin: 'captured-hr-value' as const },
      ...['candidates[]', 'selected'].flatMap(arm => ['label', 'sheetId', 'rowId', 'values[].fieldId', 'values[].value'].map(path => ({
        surface: 'wire/run-detail-section', path: `payload.referenceChoices[].resolution.${arm}.${path}`, origin: 'captured-hr-value' as const,
      }))),
    ],
    workbookOperations: [
      ...['native.spanPath', 'resolution.action.confirm.body', 'resolution.action.confirm.confirmLabel', 'resolution.action.confirm.title',
        'resolution.action.detail', 'resolution.action.key', 'resolution.action.label', 'resolution.action.navigate.runId',
        'resolution.target.libraryId', 'resolution.target.operationId'].map(path => ({ surface: 'wire/run-detail-section', path: `payload.operations[].${path}`, origin: 'repository-authored' as const })),
      ...['label', 'sheetId', 'rowId'].map(path => ({ surface: 'wire/run-detail-section', path: `payload.operations[].resolution.candidates[].${path}`, origin: 'captured-hr-value' as const })),
    ],
    previewAndLogRows: [
        ...['action', 'displayedName'].map(path => ({ surface: 'wire/run-detail-section', path: `payload.ucpathFindings.findings.rows[].${path}`, origin: 'captured-hr-value' as const })),
      {"surface": "wire/run-detail-section", "path": "payload.dryRunPreview.stages[].detail", "origin": "repository-authored"},
      { surface: "wire/run-detail-section", path: "payload.dryRunPreview.stages[].proposedDate.label", origin: "repository-authored" },
      {"surface": "wire/run-detail-section", "path": "payload.dryRunPreview.stages[].label", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.dryRunPreview.stages[].sample.value", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.notes[].operatorAction.label", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.notes[].operatorAction.value", "origin": "captured-hr-value"},
      {"surface": "wire/run-detail-section", "path": "payload.observations[].displayFields[].label", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.observations[].displayFields[].value", "origin": "captured-hr-value"},
      {"surface": "wire/run-detail-section", "path": "payload.rows[].displayFields[].label", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.rows[].displayFields[].value", "origin": "captured-hr-value"},
      {"surface": "wire/run-detail-section", "path": "payload.rows[].note.operatorAction.label", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.rows[].note.operatorAction.value", "origin": "captured-hr-value"},
    ],
    nativeSpanPaths: [
      {"surface": "wire/run-detail", "path": "timeline.events[].native.spanPath", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.native.spanPath", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.notes[].native.spanPath", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.observations[].native.spanPath", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.rows[].native.spanPath", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.rows[].note.native.spanPath", "origin": "repository-authored"},
      {"surface": "wire/run-detail-section", "path": "payload.value.native.spanPath", "origin": "repository-authored"},
    ],
    causalProvenance: [
      { surface: "wire/run-detail-section", path: "payload.rows[].displayFields[].causal.declaration", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.rows[].displayFields[].causal.origin.path[]", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.rows[].displayFields[].causal.origin.spanPath", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.rows[].points[].origins[].origin.path[]", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.rows[].points[].origins[].origin.spanPath", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.rows[].points[].origins[].path[]", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.observations[].displayFields[].causal.declaration", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.observations[].displayFields[].causal.origin.path[]", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.observations[].displayFields[].causal.origin.spanPath", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.observations[].points[].origins[].origin.path[]", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.observations[].points[].origins[].origin.spanPath", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.observations[].points[].origins[].path[]", origin: "captured-hr-value" },
    ],
    failureDisplay: [
      { surface: "wire/run-detail-section", path: "payload.value.display.observation", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.display.title", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.display.attemptedAction", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.display.lastCompleted", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.display.field.label", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.display.field.value", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.value.retry.placement[]", origin: "repository-authored" },
    ],
    detailAndSections: [
      { surface: "wire/run-detail-section", path: "payload.value.resolution.capture.resolution.note", origin: "operator-authored" },
      { surface: "wire/run-detail", path: "gate.label", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "timeline.events[].durationMs.reason", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "gate.reason", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "header.title", origin: "captured-hr-value" },
      { surface: "wire/run-detail", path: "outcome.reason", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "timeline.events[].label", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "timeline.steps[].label", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "timeline.steps[].members[].label", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "timeline.steps[].typedValues.fields[].key", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "timeline.steps[].typedValues.fields[].label", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "timeline.steps[].typedValues.fields[].value", origin: "operator-authored" },
      { surface: "wire/run-detail", path: "timeline.steps[].usesTyped.line", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "timeline.steps[].usesTyped.labels[]", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "timeline.events[].notRun.reason", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "captures.message", origin: "repository-authored" },
      { surface: "wire/run-detail", path: "captures.reason", origin: "repository-authored" },


      { surface: "wire/run-detail-section", path: "payload.entries[].label", origin: "repository-authored" },

      { surface: "wire/run-detail-section", path: "payload.entries[].origin.step", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.entries[].freshness.feeds[].label", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.entries[].valueRedacted", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.members[].label", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.message", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.notes[].message", origin: "external-text" },
      { surface: "wire/run-detail-section", path: "payload.notes[].fields[].key", origin: "external-text" },
      { surface: "wire/run-detail-section", path: "payload.notes[].fields[].value", origin: "external-text" },
      { surface: "wire/run-detail-section", path: "payload.rows[].note.message", origin: "external-text" },
      { surface: "wire/run-detail-section", path: "payload.rows[].note.fields[].key", origin: "external-text" },
      { surface: "wire/run-detail-section", path: "payload.rows[].note.fields[].value", origin: "external-text" },
      { surface: "wire/run-detail-section", path: "payload.observations[].producer.step", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.observations[].spanPath", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.input[].source.eventId", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.value.input[].source.sourceId", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.value.observations[].source.eventId", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.value.observations[].source.sourceId", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.value.output[].source.eventId", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.value.output[].source.sourceId", origin: "captured-hr-value" },
    ],
    producerAndReceipt: [
      { surface: "wire/run-detail-section", path: "payload.rows[].producer.step", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.rows[].spanPath", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.reason", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.records[].label", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.value.causeChain[].summary", origin: "external-text" },
      { surface: "wire/run-detail-section", path: "payload.value.decisions[].reason", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.diagnosticBundle.reason", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.input[].reason", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.observations[].reason", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.output[].reason", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.page.titleRedacted", origin: "declared-redacted" },
      { surface: "wire/run-detail-section", path: "payload.value.page.urlRedacted", origin: "declared-redacted" },
      { surface: "wire/run-detail-section", path: "payload.value.remediation[].message", origin: "external-text" },
      { surface: "wire/run-detail-section", path: "payload.value.subject.expected.displayRedacted", origin: "declared-redacted" },
      { surface: "wire/run-detail-section", path: "payload.value.subject.observed.displayRedacted", origin: "declared-redacted" },
    ],
    resolutionAndProof: [
      { surface: "wire/run-detail-section", path: "payload.value.subject.reason", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.summary", origin: "external-text" },
      { surface: "wire/run-detail-section", path: "payload.value.warnings[].summary", origin: "external-text" },





      { surface: "wire/run-detail-section", path: "payload.actions[].confirm.body", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.actions[].confirm.confirmLabel", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.actions[].confirm.title", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.actions[].detail", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.actions[].key", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.actions[].label", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.actions[].navigate.runId", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.parkedMessage", origin: "external-text" },


      { surface: "wire/run-detail-section", path: "payload.proofContract.fields[].options[]", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.proofContract.fields[].pattern", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.proofContract.fields[].value", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.proofContract.reason", origin: "repository-authored" },


      { surface: "wire/run-detail-section", path: "payload.value.label", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.actions[].confirm.body", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.actions[].confirm.confirmLabel", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.actions[].confirm.title", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.actions[].detail", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.actions[].key", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.actions[].label", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.actions[].navigate.runId", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.options[].displayName", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.value.options[].origin", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.reason", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.comparisons[].label", origin: "repository-authored" },
      { surface: "wire/run-detail-section", path: "payload.value.comparisons[].request", origin: "captured-hr-value" },
      { surface: "wire/run-detail-section", path: "payload.value.comparisons[].ucpath", origin: "captured-hr-value" },
    ],
  },
};
