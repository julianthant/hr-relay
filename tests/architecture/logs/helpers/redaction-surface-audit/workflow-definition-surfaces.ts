import { FrontendBootstrapWireSchema } from "../../../../../src/models/dashboard/bootstrap.js";
import { WorkflowExplorerWireSchema } from "../../../../../src/models/dashboard/explorer.js";
import type { RedactionSurface, SurfaceLeafOrigin } from "./surface-contract.js";

export const workflowDefinitionCatalog: {
  readonly surfaces: {
    readonly bootstrap: readonly RedactionSurface[];
    readonly explorer: readonly RedactionSurface[];
  };
  readonly origins: {
    readonly reviewSpec: readonly SurfaceLeafOrigin[];
    readonly bootstrapWorkbookContracts: readonly SurfaceLeafOrigin[];
    readonly bootstrapReadiness: readonly SurfaceLeafOrigin[];
    readonly explorerDisplay: readonly SurfaceLeafOrigin[];
    readonly operatorDisplayCases: readonly SurfaceLeafOrigin[];
    readonly workflowGroupsAndClock: readonly SurfaceLeafOrigin[];
    readonly bootstrapDefinitions: readonly SurfaceLeafOrigin[];
    readonly explorerDefinitions: readonly SurfaceLeafOrigin[];
  };
} = {
  surfaces: {
    bootstrap: [
      { id: "wire/bootstrap", egress: "operator-loopback", module: "src/models/dashboard/bootstrap.ts", schema: FrontendBootstrapWireSchema },
    ],
    explorer: [
      { id: "wire/workflow-explorer", egress: "operator-loopback", module: "src/models/dashboard/explorer.ts", schema: WorkflowExplorerWireSchema },
    ],
  },
  origins: {
    reviewSpec: [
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
      ].map(path => ({ surface: "wire/workflow-explorer", path: `workflows[].reviewSpec.${path}`, origin: "repository-authored" as const })),
    ],
    bootstrapWorkbookContracts: [
      { surface: 'wire/bootstrap', path: 'workflows[].start.requiredWorkbookFields[]', origin: 'repository-authored' },
      ...['id', 'keyFieldId', 'writableFields[]', 'optionalFields[]'].map(path => ({
        surface: 'wire/bootstrap', path: `workflows[].start.workbookReference.${path}`, origin: 'repository-authored' as const })),
      ...['id', 'keyFieldId'].map(path => ({ surface: 'wire/bootstrap', path: `workflows[].start.workbookCheck.${path}`, origin: 'repository-authored' as const })),
    ],
    bootstrapReadiness: [
      { surface: 'wire/bootstrap', path: 'workflows[].start.readiness.fixAction.requiredFields[]', origin: 'repository-authored' },
      { surface: 'wire/bootstrap', path: 'workflows[].start.readiness.reason', origin: 'repository-authored' },
    ],
    explorerDisplay: [
      {"surface": "wire/workflow-explorer", "path": "workflows[].definitionPreview.groups[].description", "origin": "repository-authored"},
      {"surface": "wire/workflow-explorer", "path": "workflows[].definitionPreview.groups[].operatorFields[].example", "origin": "repository-authored"},
      {"surface": "wire/workflow-explorer", "path": "workflows[].definitionPreview.groups[].operatorFields[].label", "origin": "repository-authored"},
      {"surface": "wire/workflow-explorer", "path": "workflows[].timeline[].description", "origin": "repository-authored"},
      {"surface": "wire/workflow-explorer", "path": "workflows[].timeline[].operatorFields[].example", "origin": "repository-authored"},
      {"surface": "wire/workflow-explorer", "path": "workflows[].timeline[].operatorFields[].label", "origin": "repository-authored"},
    ],
    operatorDisplayCases: [
      { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.groups[].operatorFields[].display.cases[].text", origin: "repository-authored" },
      { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.groups[].operatorFields[].display.cases[].value", origin: "repository-authored" },
      { surface: "wire/workflow-explorer", path: "workflows[].timeline[].operatorFields[].display.cases[].text", origin: "repository-authored" },
      { surface: "wire/workflow-explorer", path: "workflows[].timeline[].operatorFields[].display.cases[].value", origin: "repository-authored" },
    ],
    workflowGroupsAndClock: [
      { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.groups[].key", origin: "repository-authored" },
      { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.groups[].label", origin: "repository-authored" },
      { surface: "wire/workflow-explorer", path: "workflows[].definitionPreview.reason", origin: "repository-authored" },
      { surface: "wire/bootstrap", path: "serverClock.zone", origin: "external-text" },
    ],
    bootstrapDefinitions: [
      { surface: "wire/bootstrap", path: "actor.label", origin: "operator-authored" },
      { surface: "wire/bootstrap", path: "featureAvailability[].availability.reason", origin: "repository-authored" },

      { surface: "wire/bootstrap", path: "preflight[].blocks[]", origin: "repository-authored" },
      { surface: "wire/bootstrap", path: "preflight[].detail", origin: "repository-authored" },
      { surface: "wire/bootstrap", path: "preflight[].label", origin: "repository-authored" },
      { surface: "wire/bootstrap", path: "preflight[].remediation", origin: "repository-authored" },

      { surface: "wire/bootstrap", path: "workflows[].availability.reason", origin: "repository-authored" },
      { surface: "wire/bootstrap", path: "workflows[].start.liveHold", origin: "repository-authored" },
      { surface: "wire/bootstrap", path: "workflows[].start.launchModes.reason", origin: "repository-authored" },
      { surface: "wire/bootstrap", path: "workflows[].start.launchModes.stopPoint", origin: "repository-authored" },
      { surface: "wire/bootstrap", path: "workflows[].start.launchModes.liveInputMode", origin: "repository-authored" },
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
      { surface: "wire/bootstrap", path: "workflows[].start.inputRun.worksheetInput", origin: "repository-authored" },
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
    ],
    explorerDefinitions: [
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
    ],
  },
};
