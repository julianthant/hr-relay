import { defineTaskContract } from "../../../../src/models/task/task-contract.js";
import { UcpathSubmitCompensation } from "../../../../src/models/systems/ucpath/submit-compensation.js";
import { UcpathStageCompensation } from "../../../../src/models/systems/ucpath/stage-compensation.js";
import { compensationTargetExample } from "../../../../src/models/systems/ucpath/match-compensation.js";
import { CompensationInput, CompensationCanonicalInput } from "../../../../src/models/workflows/comp-update/input.js";
import { CompensationResultSchema } from "../../../../src/models/workflows/comp-update/result.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";

export function legacyCompensationResolution(current: AnyWorkflowDescriptor) {
  const { id, title, effect, input, output, errorCodes, subject, scenarios, writeSafety, example } = UcpathSubmitCompensation;
  const previous = defineTaskContract({ id, title, effect, input, output, errorCodes, subject, scenarios, example,
    writeSafety: { ...writeSafety, idempotency: { ...writeSafety.idempotency, recoveryAbsence: { kind: "operator-only", reason: "Legacy resolution admitted absence" } } } });
  const graph = flow(CompensationInput).transaction("save-compensation", { dependsOn: [],
    prepare: { uses: UcpathStageCompensation, bind: () => compensationTargetExample }, commit: { uses: previous, bind: () => compensationTargetExample },
    dryRun: "stop-after-prepare", probePolicy: "always", probeToFenceMaxMs: 120_000,
  }).build({ schema: CompensationResultSchema, dependsOn: ["save-compensation"],
    derive: ({ outputs }) => ({ state: "saved" as const, target: compensationTargetExample, receipt: outputs["save-compensation"].output.receipt }) });
  return defineWorkflowDescriptor({ id: current.id, version: current.version, contractFingerprint: current.contractFingerprint,
    code: current.code, label: current.label, icon: current.icon, category: current.category, canonicalInput: CompensationCanonicalInput,
    inputSubject: "eid", surface: current.surface, enqueue: current.enqueue, actions: current.actions, surfaces: {}, details: [],
    identity: { matchKey: ({ emplId }) => emplId }, presentation: { title: ({ emplId }) => emplId }, scenarios: current.scenarios, flow: graph });
}
