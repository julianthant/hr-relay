import type { Harness } from "./command-kernel-harness.js";
import { separationsIdentityCheckModule } from "../registered-workflows.js";
import { writeFixtureDescriptor } from "../../fixtures/write-sequencer-descriptors.js";
import assert from "node:assert/strict";
import { z } from "zod";
import { defineCanonicalInput } from "../../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../src/models/workflow/presentation.js";
import { EidSchema } from "../../../../src/rules/identity/ids.js";
import { flow } from "../../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor, type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { FixtureReadReceipt, fixtureDescriptor } from "../../fixtures/descriptor-fixtures.js";
import { UUID_4 } from "../../fixtures/phase1c-contract-fixtures.js";
import { COMMAND_FIXTURES } from "../../fixtures/phase1c-command-fixtures.js";
import { planStart } from "../../../../src/backend/runs/start/plan.js";
import { CommandRequestSchema, type CommandRequest } from "../../../../src/rules/commands/commands.js";

function kernelDescriptorFactory() {
  const KernelInput = z.strictObject({ eid: EidSchema });

  const KernelCanonicalInput = defineCanonicalInput(
    KernelInput,
    z.strictObject({ eid: EidSchema }),
    [{ eid: "10800000" }, { eid: "10800001" }],
  );

  return function kernelDescriptor(id: string, code: string, enqueue: "reject-active" | "supersede-active" | "allow-parallel") {
    return defineWorkflowDescriptor({
      id,
      version: 1,
      contractFingerprint: "e".repeat(64),
      code,
      label: `Kernel ${id}`,
      icon: "ShieldCheck",
      category: "operations",
      canonicalInput: KernelCanonicalInput,
      inputSubject: "eid",
      surface: { shape: "single" },
      enqueue,
      actions: STANDARD_WORKFLOW_ACTIONS,
      surfaces: {},
      details: [],
      identity: { matchKey: (input) => `eid:${input.eid}` },
      presentation: { title: (input) => `Kernel ${input.eid}` },
      scenarios: ["fixture-graph/happy"],
      flow: flow(KernelInput)
        .step("probe", FixtureReadReceipt, {
          dependsOn: [],
          replay: "checkpoint",
          bind: ({ input }) => ({ eid: input.eid }),
        })
        .build({
          schema: z.strictObject({ eid: EidSchema }),
          dependsOn: ["probe"],
          derive: ({ outputs }) => ({ eid: outputs.probe.eid }),
        }),
    });
  };
}
export function kernelDescriptors() {
  const kernelDescriptor = kernelDescriptorFactory();
  const rejectActiveDescriptor = kernelDescriptor("kernel-reject", "kr", "reject-active");

  const supersedeDescriptor = kernelDescriptor("kernel-supersede", "ks", "supersede-active");

  const parallelDescriptor = kernelDescriptor("kernel-parallel", "kp", "allow-parallel");

  const identityCheckDescriptor = separationsIdentityCheckModule.descriptor;

  const DESCRIPTOR_SET: readonly AnyWorkflowDescriptor[] = [
    rejectActiveDescriptor,
    supersedeDescriptor,
    parallelDescriptor,
    fixtureDescriptor,
    identityCheckDescriptor,
    writeFixtureDescriptor,
  ];
  return { rejectActiveDescriptor, supersedeDescriptor, parallelDescriptor, identityCheckDescriptor, DESCRIPTOR_SET };
}

export function createPlan(harness: Harness, descriptor: AnyWorkflowDescriptor, eids: readonly string[]) {
  const plan = planStart(
    { authority: harness.database, clock: harness.clock, ids: harness.plannerIds, planTtlMs: 600_000 },
    {
      descriptor,
      submissions: eids.map((eid) => ({ eid })),
      dryRun: false,
      priority: "bulk",
      shape: "single",
      configFingerprint: harness.database.authority.runtimeConfig.get()!.configFingerprint,
      configSnapshotId: UUID_4,
      plannedBy: "local-operator",
    },
  );
  const created = harness.database.authority.startPlans.create(plan);
  assert.equal(created.state, "inserted");
  return plan;
}

export function commandFixture(family: CommandRequest["family"], type: string): CommandRequest {
  const fixture = COMMAND_FIXTURES.find((candidate) => {
    if (typeof candidate !== "object" || candidate === null) return false;
    const record = candidate as Readonly<Record<string, unknown>>;
    return record.family === family && record.type === type;
  });
  assert.ok(fixture !== undefined, `${family}/${type} fixture exists`);
  return CommandRequestSchema.parse(fixture);
}
