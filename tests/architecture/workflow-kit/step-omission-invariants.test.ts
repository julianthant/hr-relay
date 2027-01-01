import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { z } from "zod";
import { flow } from "../../../src/workflow-kit/flow.js";
import { defineWorkflowDescriptor, descriptorRuntimeNodes, type AnyWorkflowDescriptor } from "../../../src/workflow-kit/workflow.js";
import { DESCRIPTORS } from "../../../src/backend/app/registries/workflow-registry.js";
import { emergencyContactMemberModule } from "../../support/helpers/registered-workflows.js";
import { defineTaskContract } from "../../../src/models/task/task-contract.js";
import { EidSchema, FingerprintSchema, ScenarioIdSchema, TaskIdSchema } from "../../../src/rules/identity/ids.js";
import {
  planStepOmissions,
  stepOmissionCascade,
  stepOmissionPlaceholderFacts,
  StepOmissionFormSchema,
  type StepManualDeclaration,
  type StepOmissionGraphView,
  type StepOmissionPlan,
} from "../../../src/models/workflow/step-omission.js";
import { defineCanonicalInput } from "../../../src/models/workflow/canonical-input.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../src/models/workflow/presentation.js";
import { FixtureCommit, FixtureStage } from "../../support/fixtures/descriptor-fixtures.js";
import {
  SEPARATIONS_ID, PERSON_LOOKUP_ID, ONBOARDING_ID, WORK_STUDY_ID, I9_CHECK_START_ID, EC_ID, EC_MEMBER_ID, FIXTURE_ID,
  PRODUCTION_DECLARATIONS, REQUIRED_SWEEP_ROWS, PRODUCTION_CASCADE_ROWS, PRODUCTION_PLANS, PRODUCTION_WHOLE_DESCRIPTOR_PLANS,
  sorted,
} from "./step-omission-expectations.js";

const FixtureInput = z.strictObject({ eid: EidSchema });
const FixtureCanonicalInput = defineCanonicalInput(
  FixtureInput,
  z.strictObject({ eid: EidSchema }),
  [{ eid: "10800000" }],
);

const ReadContract = defineTaskContract({
  id: TaskIdSchema.parse("ocr/read-step-omission-guard"),
  title: "Step omission guard fixture read",
  effect: "read",
  input: FixtureInput,
  output: z.strictObject({ value: z.string().min(1) }),
  errorCodes: ["unexpected-page-state"] as const,
  subject: { kind: "none", reason: "step omission guard fixture" },
  scenarios: [ScenarioIdSchema.parse("step-omission-guard/happy")],
  freshness: { defaultMaxAgeMs: 0 },
  provenance: { default: "live" as const },
  example: { value: "observed" },
});

const ApproveContract = defineTaskContract({
  id: TaskIdSchema.parse("ocr/verify-step-omission-guard"),
  title: "Step omission guard fixture approve",
  effect: "read",
  input: FixtureInput,
  output: z.strictObject({ approved: z.boolean() }),
  errorCodes: ["unexpected-page-state"] as const,
  subject: { kind: "none", reason: "step omission guard fixture" },
  scenarios: [ScenarioIdSchema.parse("step-omission-guard/happy")],
  freshness: { defaultMaxAgeMs: 0 },
  provenance: { default: "live" as const },
  example: { approved: true },
});

function buildStepOmissionFixture(
  id: string,
  code: string,
  overrides: {
    identityCheckOmission?: StepManualDeclaration;
    writingOmission?: StepManualDeclaration;
  } = {},
): AnyWorkflowDescriptor {
  const fixtureFlow = flow(FixtureInput)
    .step("read", ReadContract, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => ({ eid: input.eid }) })
    .gate("identity-approval", {
      dependsOn: ["read"],
      label: "Identity Approval",
      statusKey: "needsReview",
      resolvedBy: "operator",
      result: z.strictObject({ approved: z.boolean() }),
    })
    .step("approve", ApproveContract, {
      dependsOn: ["read", "identity-approval"],
      replay: "checkpoint",
      bind: ({ input }) => ({ eid: input.eid }),
    })
    .transaction("submit", {
      dependsOn: ["approve"],
      prepare: { uses: FixtureStage, bind: ({ input }) => ({ eid: input.eid }) },
      commit: { uses: FixtureCommit, bind: ({ input }) => ({ eid: input.eid }) },
      dryRun: "stop-after-prepare",
      probePolicy: "always",
      probeToFenceMaxMs: 30_000,
    })
    .build({
      schema: z.strictObject({ transactionId: z.string().min(1) }),
      dependsOn: ["submit"],
      derive: ({ outputs }) => ({ transactionId: outputs.submit.output.transactionId }),
    });

  return defineWorkflowDescriptor({
    id,
    version: 1,
    contractFingerprint: FingerprintSchema.parse("f".repeat(64)),
    code,
    label: "Step omission invariants fixture",
    icon: "ShieldCheck",
    category: "operations",
    canonicalInput: FixtureCanonicalInput,
    inputSubject: "eid",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    details: [],
    identity: { matchKey: (input) => `eid:${input.eid}` },
    presentation: { title: (input) => `Fixture ${input.eid}` },
    scenarios: [`${id}/happy`],
    timeline: [
      { key: "reading", label: "Reading", nodes: ["read"] },
      {
        key: "identity-check",
        label: "Identity Check",
        nodes: ["identity-approval", "approve"],
        ...(overrides.identityCheckOmission === undefined ? {} : { manual: overrides.identityCheckOmission }),
      },
      {
        key: "writing",
        label: "Writing",
        nodes: ["submit"],
        ...(overrides.writingOmission === undefined ? {} : { manual: overrides.writingOmission }),
      },
    ],
    flow: fixtureFlow,
  });
}

const VALID_OMISSION: StepManualDeclaration = {
  form: { fields: [{ key: "approvedFlag", label: "Approved", kind: "boolean" }] },
  produces: { approve: ({ facts }) => ({ approved: facts.approvedFlag }) },
  skips: [],
};

const validFixture = buildStepOmissionFixture(FIXTURE_ID, "sov", {
  identityCheckOmission: VALID_OMISSION,
});

function graphViewOf(descriptor: AnyWorkflowDescriptor): StepOmissionGraphView {
  return {
    nodes: descriptorRuntimeNodes(descriptor),
    timeline: descriptor.timeline,
    stepOmissions: descriptor.stepOmissions,
  };
}

const SWEPT_DESCRIPTORS: readonly AnyWorkflowDescriptor[] = [...DESCRIPTORS, emergencyContactMemberModule.descriptor, validFixture];

function isFixture(descriptor: AnyWorkflowDescriptor): boolean {
  return String(descriptor.id) === FIXTURE_ID;
}

function planSteps(descriptor: AnyWorkflowDescriptor, steps: readonly string[]): StepOmissionPlan {
  const view = graphViewOf(descriptor);
  const specByStep = new Map(view.stepOmissions.map((spec) => [spec.step, spec]));
  return planStepOmissions(view, steps.map((step) => {
    const spec = specByStep.get(step);
    if (spec === undefined) throw new Error(`${String(descriptor.id)}: step "${step}" declares no omission`);
    return { step, facts: stepOmissionPlaceholderFacts(spec.form) };
  }));
}

function assertSweptEveryDeclaration(audited: readonly string[], sweep: string): void {
  assert.deepEqual(
    sorted(audited),
    sorted(REQUIRED_SWEEP_ROWS),
    `${sweep}: the sweep did not visit exactly the declared omissions — a production declaration went missing, `
      + "or a new one was added without pinning it here",
  );
}

describe("step-omission invariants", () => {
  it("throws at definition time when an omission produces the gate node of its own step", () => {
    const gateOmission: StepManualDeclaration = {
      form: { fields: [] },
      produces: { "identity-approval": () => ({ approved: true }) },
      skips: ["approve"],
    };
    assert.throws(
      () => buildStepOmissionFixture("step-omission-guard-gate", "sog", { identityCheckOmission: gateOmission }),
      /identity-check" omission produces gate node "identity-approval"; only task nodes are ever asserted/u,
    );
  });

  it("throws at definition time when an omission produces the transaction node of its own step", () => {
    const transactionOmission: StepManualDeclaration = {
      form: { fields: [] },
      produces: { submit: () => ({ transactionId: "T1" }) },
      skips: [],
    };
    assert.throws(
      () => buildStepOmissionFixture("step-omission-guard-txn", "sot", { writingOmission: transactionOmission }),
      /writing" omission produces transaction node "submit"; only task nodes are ever asserted/u,
    );
  });

  it("throws at definition time when an omission skips a gate or a transaction node", () => {
    const skipsGate: StepManualDeclaration = { form: { fields: [] }, produces: {}, skips: ["identity-approval"] };
    assert.throws(
      () => buildStepOmissionFixture("step-omission-guard-skip-gate", "ssg", { identityCheckOmission: skipsGate }),
      /identity-check" omission skips gate node "identity-approval"; a gate or transaction always runs/u,
    );
    const skipsTransaction: StepManualDeclaration = { form: { fields: [] }, produces: {}, skips: ["submit"] };
    assert.throws(
      () => buildStepOmissionFixture("step-omission-guard-skip-txn", "sst", { writingOmission: skipsTransaction }),
      /writing" omission skips transaction node "submit"; a gate or transaction always runs/u,
    );
  });

  it("refuses a descriptor whose omission form declares a duplicate field key (negative arm for check c)", () => {
    const duplicateFieldOmission: StepManualDeclaration = {
      form: { fields: [{ key: "value", label: "V1", kind: "text" }, { key: "value", label: "V2", kind: "text" }] },
      produces: { approve: () => ({ approved: true }) },
      skips: [],
    };
    assert.throws(
      () => buildStepOmissionFixture("step-omission-guard-dup", "sod", { identityCheckOmission: duplicateFieldOmission }),
      /declared twice/u,
    );
  });

  it("yields the exact pinned cascade row for every production omittable step, and a non-throwing omittable/blocked row for the fixture", () => {
    const audited: string[] = [];
    for (const descriptor of SWEPT_DESCRIPTORS) {
      const view = graphViewOf(descriptor);
      if (view.stepOmissions.length === 0) continue;

      const rows = stepOmissionCascade(view);
      for (const spec of view.stepOmissions) {
        const key = `${String(descriptor.id)}::${spec.step}`;
        audited.push(key);
        const row = rows.get(spec.step);
        assert.ok(row !== undefined, `${key}: no cascade row for this step`);
        if (isFixture(descriptor)) {
          assert.ok(
            row?.state === "omittable" || row?.state === "blocked",
            `${key}: cascade row is neither omittable nor blocked`,
          );
          continue;
        }
        const expected = PRODUCTION_CASCADE_ROWS[key];
        assert.ok(expected !== undefined, `${key}: a production step declares an omission with no pinned cascade row`);
        assert.deepEqual(row, expected, `${key}: cascade row changed`);
      }
    }
    assertSweptEveryDeclaration(audited, "cascade sweep");
  });

  it("parses every RAW step-folder declaration through StepOmissionFormSchema, with exactly the pinned keys and producers", () => {
    const audited: string[] = [];
    const raw: readonly Readonly<{ key: string; declaration: StepManualDeclaration; fieldKeys: readonly string[]; produces: readonly string[] }>[] = [
      ...PRODUCTION_DECLARATIONS.map(({ descriptor, step, declaration, fieldKeys, produces }) => ({
        key: `${descriptor}::${step}`, declaration, fieldKeys, produces,
      })),
      { key: `${FIXTURE_ID}::identity-check`, declaration: VALID_OMISSION, fieldKeys: ["approvedFlag"], produces: ["approve"] },
    ];
    for (const { key, declaration, fieldKeys, produces } of raw) {
      audited.push(key);
      const parsed = StepOmissionFormSchema.parse(declaration.form);
      const keys = parsed.fields.map((field) => field.key);
      assert.deepEqual(keys, fieldKeys, `${key}: declared form field keys changed`);
      assert.equal(new Set(keys).size, keys.length, `${key}: declares a duplicate form field key`);
      assert.deepEqual(Object.keys(declaration.produces), produces, `${key}: declared producers changed`);
    }
    assertSweptEveryDeclaration(audited, "raw declaration sweep");

    const carried: string[] = [];
    for (const descriptor of SWEPT_DESCRIPTORS) {
      for (const spec of descriptor.stepOmissions) {
        const key = `${String(descriptor.id)}::${spec.step}`;
        carried.push(key);
        const declared = raw.find((row) => row.key === key);
        assert.ok(declared !== undefined, `${key}: the registry carries an omission this guard does not pin`);
        assert.deepEqual(spec.form, StepOmissionFormSchema.parse(declared?.declaration.form), `${key}: the registry's form is not the folder's`);
        assert.deepEqual(Object.keys(spec.produces), declared?.produces, `${key}: the registry's producers are not the folder's`);
      }
    }
    assertSweptEveryDeclaration(carried, "registry-carried declaration sweep");
  });

  it("never asserts a gate, and omits one only where its step skips it by declaration — alone, with its cascade forces, or with every omittable step of its descriptor", () => {
    const audited: string[] = [];
    const wholeDescriptorsAudited: string[] = [];
    const gatedDescriptors: string[] = [];
    for (const descriptor of SWEPT_DESCRIPTORS) {
      const view = graphViewOf(descriptor);
      if (view.stepOmissions.length === 0) continue;
      const id = String(descriptor.id);
      const gateIds = view.nodes.filter((node) => node.kind === "gate").map((node) => node.id);
      if (gateIds.length > 0) gatedDescriptors.push(id);
      if (id === SEPARATIONS_ID) {
        assert.ok(gateIds.includes("identity-approval"), "separations must still carry the identity-approval gate");
      }
      const cascade = stepOmissionCascade(view);

      const declaredSkips = new Set(view.stepOmissions.flatMap((spec) => spec.skipsGatesAndTransactions === true ? spec.skips ?? [] : []));
      const assertGatesExecute = (plan: StepOmissionPlan, shape: string): void => {
        for (const gateId of gateIds) {
          assert.ok(!plan.asserted.has(gateId), `${id} (${shape}): asserts gate "${gateId}"`);
          assert.ok((!plan.omitted.has(gateId) && !plan.manual.has(gateId)) || declaredSkips.has(gateId), `${id} (${shape}): omits gate "${gateId}" that no step declares it skips`);
        }
      };

      function auditStep(step: string): void {
        const key = `${id}::${step}`;
        audited.push(key);
        const row = cascade.get(step);
        assert.ok(row !== undefined, `${key}: no cascade row`);

        const alone = planSteps(descriptor, [step]);
        assertGatesExecute(alone, `step "${step}" alone`);

        const withForces = planSteps(descriptor, [step, ...(row?.forces ?? [])]);
        assertGatesExecute(withForces, `step "${step}" + forces`);
        if (row?.state === "omittable") {
          if (row.forces.length === 0) assert.deepEqual(alone.refusals, [], `${key}: an omittable step with no forces refuses on its own`);
          assert.deepEqual(withForces.refusals, [], `${key}: an omittable step refuses with its own forced set`);
        }
        if (isFixture(descriptor)) return;
        const expected = PRODUCTION_PLANS[key];
        assert.ok(expected !== undefined, `${key}: a production step declares an omission with no pinned plan`);
        assert.deepEqual(sorted(alone.asserted.keys()), expected?.asserted, `${key}: asserted nodes changed`);
        assert.deepEqual(sorted(alone.omitted.keys()), expected?.omitted, `${key}: omitted nodes changed`);
        assert.deepEqual(sorted(alone.manual.keys()), expected.manual ?? [], `${key}: nodes done by hand changed`);
      }
      for (const spec of view.stepOmissions) auditStep(spec.step);

      const everyStep = view.stepOmissions.map(({ step }) => step);
      const whole = planSteps(descriptor, everyStep);
      wholeDescriptorsAudited.push(id);
      assertGatesExecute(whole, "every omittable step at once");
      if (isFixture(descriptor)) continue;
      assert.deepEqual(whole.refusals, [], `${id}: omitting every omittable step at once refuses`);
      const expectedWhole = PRODUCTION_WHOLE_DESCRIPTOR_PLANS[id];
      assert.ok(expectedWhole !== undefined, `${id}: a production descriptor declares omissions with no pinned whole-descriptor plan`);
      assert.deepEqual(sorted(whole.asserted.keys()), expectedWhole?.asserted, `${id}: whole-descriptor asserted nodes changed`);
      assert.deepEqual(sorted(whole.omitted.keys()), expectedWhole?.omitted, `${id}: whole-descriptor omitted nodes changed`);
      assert.deepEqual(sorted(whole.manual.keys()), expectedWhole.manual ?? [], `${id}: whole-descriptor nodes done by hand changed`);
    }
    assertSweptEveryDeclaration(audited, "planner sweep");
    const expectedGated = [SEPARATIONS_ID, PERSON_LOOKUP_ID, ONBOARDING_ID, WORK_STUDY_ID, I9_CHECK_START_ID, EC_ID, EC_MEMBER_ID, FIXTURE_ID, "crm-doc-download", "oath-signature"];
    assert.deepEqual(sorted(wholeDescriptorsAudited), sorted(expectedGated), "the whole-descriptor sweep visited the wrong descriptors");
    assert.deepEqual(sorted(gatedDescriptors), sorted(expectedGated), "the gated descriptors the ALWAYS-GATE sweep covers changed");
  });
});
