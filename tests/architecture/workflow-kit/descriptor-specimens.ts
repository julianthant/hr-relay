import { z } from "zod";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { FixtureReadReceipt } from "../../support/fixtures/descriptor-fixtures.js";
import { FingerprintSchema, TaskIdSchema } from "../../../src/rules/identity/ids.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { defineWorkflowRole } from "../../../src/workflow-kit/validation/module-role.js";
import { WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { STEP_PROOF_MODULES } from "../../../src/backend/app/registries/step-proof-modules.js";

export function harnessFixture() {
  const harness = STEP_PROOF_MODULES[0];
  const composition = WORKFLOW_MODULES.find((module) => harness?.role.kind === "chunk-harness" && module.descriptor.id === harness.role.of);
  if (harness === undefined || composition === undefined) {
    throw new Error("the role fixtures require one retained step proof and one composition");
  }
  return { harness, composition };
}

export function detailFixture() {
  const input = z.strictObject({ eid: z.string().min(1) });
  const canonical = defineCanonicalInput(input, z.strictObject({ eid: z.string().min(1) }), [{ eid: "1" }]);
  const built = flow(input)
    .step("probe", FixtureReadReceipt, {
      dependsOn: [],
      replay: "checkpoint",
      bind: () => ({ eid: "10800000" }),
    })
    .build({
      schema: z.strictObject({ present: z.boolean() }),
      dependsOn: ["probe"],
      derive: ({ outputs }) => ({ present: outputs.probe.present }),
    });
  return {
    id: "detail-fixture",
    version: 1,
    contractFingerprint: FingerprintSchema.parse("e".repeat(64)),
    code: "df",
    label: "Detail Fixture",
    icon: "ShieldCheck" as const,
    category: "operations" as const,
    canonicalInput: canonical,
    inputSubject: "eid" as const,
    surface: { shape: "single" as const },
    enqueue: "reject-active" as const,
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    identity: { matchKey: (value: { eid: string }) => value.eid },
    presentation: { title: (value: { eid: string }) => value.eid },
    scenarios: ["detail-fixture/happy"] as const,
    flow: built,
  };
}

export function noTimelineFixture() {
  const original = WORKFLOW_MODULES[0];
  if (original === undefined) throw new Error("the no-timeline fixture requires one registered workflow");
  const standalone = { ...original, role: defineWorkflowRole({ kind: "standalone" }), descriptor: { ...original.descriptor, timelineDeclared: false } };
  const standaloneNodeIds = standalone.descriptor.nodes.map((node) => String(node.id));
  const derivedKey = standalone.descriptor.timeline.find(({ key }) => standaloneNodeIds.includes(key))?.key;
  return { standalone, standaloneNodeIds, derivedKey };
}

export function pendingTask(task: string, note: string) {
  return { taskId: TaskIdSchema.parse(task), workflowId: "person-lookup", note };
}
