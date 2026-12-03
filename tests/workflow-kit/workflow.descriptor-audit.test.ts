import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { GraphNodeBase } from "../../src/models/workflow/graph.js";
import { defineCanonicalInput } from "../../src/models/workflow/canonical-input.js";
import type { WorkflowSurfaces } from "../../src/models/workflow/ingress.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../src/models/workflow/presentation.js";
import { EidSchema, FingerprintSchema, PositiveIntSchema, TaskIdSchema } from "../../src/rules/identity/ids.js";
import { flow } from "../../src/workflow-kit/flow.js";
import {
  defineWorkflowDescriptor,
  descriptorRuntimeNodes,
  workflowPlanning,
  workflowProjections,
  workflowTerminalResultExecution,
} from "../../src/workflow-kit/workflow.js";
import { FixtureCommit, FixtureReadReceipt, FixtureStage } from "../support/fixtures/descriptor-fixtures.js";

const ID = "descriptor-audit-fixture";
const Input = z.strictObject({ eid: EidSchema, mode: z.enum(["review", "save"]), email: z.string().min(1) });
const sample = { eid: "10800000", mode: "save", email: "hire@example.test" } as const;
const requirement = { id: "onboarding-roster", keyFieldId: "email", mode: "keys" as const, writableFields: ["eid"] };
const resultSpec = {
  schema: z.strictObject({ present: z.boolean() }),
  dependsOn: ["read"],
  derive: ({ outputs }: { outputs: { read: { present: boolean } } }) => ({ present: outputs.read.present }),
} as const;

const graph = flow(Input)
  .step("read", FixtureReadReceipt, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => ({ eid: input.eid }) })
  .branch("route", { dependsOn: ["read"], choose: ({ input }) => input.mode, cases: { review: ["approval"], save: ["save"] } })
  .gate("approval", {
    dependsOn: ["route"], label: "Approval", statusKey: "needsReview", resolvedBy: "operator",
    result: z.strictObject({ approved: z.boolean() }),
  })
  .transaction("save", {
    dependsOn: ["route"],
    prepare: { uses: FixtureStage, bind: ({ input }) => ({ eid: input.eid }) },
    commit: { uses: FixtureCommit, bind: ({ input }) => ({ eid: input.eid }) },
    dryRun: "stop-after-prepare",
    probePolicy: "always",
    probeToFenceMaxMs: 30_000,
  })
  .build(resultSpec);

const common = {
  version: 1,
  contractFingerprint: FingerprintSchema.parse("a".repeat(64)),
  code: "daf",
  label: "Descriptor audit fixture",
  icon: "ShieldCheck",
  category: "operations",
  inputSubject: "eid",
  surface: { shape: "single" },
  enqueue: "reject-active",
  actions: STANDARD_WORKFLOW_ACTIONS,
  surfaces: {},
  details: [],
  identity: { matchKey: (input: { readonly eid: string }) => `eid:${input.eid}` },
  presentation: { title: (input: { readonly eid: string }) => `Audit ${input.eid}` },
  scenarios: [`${ID}/happy`],
} as const;

const spec = {
  ...common,
  id: ID,
  canonicalInput: defineCanonicalInput(Input, Input, [sample]),
  requiredWorkbookFields: ["email", "eid"],
  workbookReference: requirement,
  referenceKeys: (input: z.output<typeof Input>) => [input.email],
  flow: graph,
} as const;

type GraphNode = (typeof graph.nodes)[number];
const withNodes = (replace: (node: GraphNode) => GraphNodeBase) => () => {
  const nodes: readonly GraphNodeBase[] = graph.nodes.map(replace);
  return defineWorkflowDescriptor({ ...spec, flow: { ...graph, nodes } });
};
const KualiCommit = { ...FixtureCommit, id: TaskIdSchema.parse("kuali/submit-termination") };

const SURFACE_ID = "descriptor-surface-fixture";
const SurfaceInput = z.strictObject({
  eid: EidSchema,
  timekeeperName: z.string().min(1).optional(),
  timekeeperInitials: z.string().min(1).optional(),
  document: z.string().min(1).optional(),
  fileName: z.string().min(1).optional(),
  readingId: z.string().min(1).optional(),
  pdfMode: z.literal("single").optional(),
});
const NoInitialsInput = SurfaceInput.omit({ timekeeperInitials: true });
const surfaceSpec = {
  ...common,
  id: SURFACE_ID,
  canonicalInput: defineCanonicalInput(SurfaceInput, SurfaceInput, [{ eid: "10800000" }]),
  flow: flow(SurfaceInput)
    .step("read", FixtureReadReceipt, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => ({ eid: input.eid }) })
    .build(resultSpec),
} as const;
const noInitialsSpec = {
  ...common,
  id: SURFACE_ID,
  canonicalInput: defineCanonicalInput(NoInitialsInput, NoInitialsInput, [{ eid: "10800000" }]),
  flow: flow(NoInitialsInput)
    .step("read", FixtureReadReceipt, { dependsOn: [], replay: "checkpoint", bind: ({ input }) => ({ eid: input.eid }) })
    .build(resultSpec),
} as const;
const protectedInputs = [{ inputPath: "timekeeperName", name: "timekeeperName" }] as const;
const withSurfaces = (surfaces: WorkflowSurfaces, protect = false) => () =>
  defineWorkflowDescriptor({ ...surfaceSpec, surfaces, ...(protect ? { protectedInputs } : {}) });

const EID_RULE = { when: { kind: "pattern", pattern: "eid" }, emit: "eid" } as const;
const inputRun = (parser: Partial<NonNullable<WorkflowSurfaces["inputRun"]>["parser"]>, examples?: NonNullable<WorkflowSurfaces["inputRun"]>["examples"]) => ({
  inputRun: {
    placeholder: "Enter EIDs",
    parser: { split: { kind: "delimited", delimiters: [";"] }, rules: [EID_RULE], ...parser },
    ...(examples === undefined ? {} : { examples }),
  },
}) satisfies WorkflowSurfaces;
const example = (key: string, text: string) => ({ key, label: key, text, note: "fixture" });

const text = (value: string) => ({ segments: [{ kind: "literal" as const, text: value }] });
const PDF = { mediaType: "application/pdf" as const, extensions: [".pdf"], maxBytes: PositiveIntSchema.parse(1_000_000) };
const PNG = { mediaType: "image/png" as const, extensions: [".png"], maxBytes: PositiveIntSchema.parse(1_000_000) };
const PDF_INPUT = { documentField: "document", fileNameField: "fileName", readingIdField: "readingId", fixed: { pdfMode: "single" } };
const uploadRun = (upload: Partial<NonNullable<WorkflowSurfaces["uploadRun"]>>) => ({
  uploadRun: { title: text("Upload"), fields: [], accepts: [PDF], successMessage: text("Uploaded"), ...upload },
}) satisfies WorkflowSurfaces;

describe("defineWorkflowDescriptor contract placement", () => {
  it("refuses a step that uses a non-read contract", () => {
    assert.throws(withNodes(node => node.kind === "task" ? { ...node, uses: FixtureStage } : node), {
      message: `${ID}: step read uses a prepare contract; only transactions may`,
    });
  });

  it("refuses a transaction whose prepare arm is not a prepare contract", () => {
    assert.throws(withNodes(node => node.kind === "transaction" ? { ...node, prepare: { ...node.prepare, uses: FixtureReadReceipt } } : node), {
      message: `${ID}: transaction save prepare arm is not a prepare contract`,
    });
  });

  it("refuses a transaction whose commit arm is not a commit contract", () => {
    assert.throws(withNodes(node => node.kind === "transaction" ? { ...node, commit: { ...node.commit, uses: FixtureReadReceipt } } : node), {
      message: `${ID}: transaction save commit arm is not a commit contract`,
    });
  });

  it("refuses a transaction pairing arms from two systems", () => {
    assert.throws(withNodes(node => node.kind === "transaction" ? { ...node, commit: { ...node.commit, uses: KualiCommit } } : node), {
      message: `${ID}: transaction save pairs arms from two systems`,
    });
  });
});

describe("defineWorkflowDescriptor node field paths", () => {
  it("refuses a detail naming a node outside the runtime graph", () => {
    const nodes: readonly GraphNodeBase[] = graph.nodes.filter(node => node.id !== "save");
    assert.throws(() => defineWorkflowDescriptor({
      ...spec, flow: { ...graph, nodes }, details: [{ key: "status", label: "Status", source: { nodeId: "save", fieldPath: "transactionId" }, display: "text" }],
    }), { message: `${ID}: detail "status" names undeclared node save` });
  });

  it("refuses a detail reading a node that owns no output schema", () => {
    assert.throws(() => defineWorkflowDescriptor({
      ...spec, details: [{ key: "status", label: "Status", source: { nodeId: "route", fieldPath: "selected" }, display: "text" }],
    }), { message: `${ID}: detail "status" reads branch node route, which owns no output schema` });
  });

  it("refuses a detail naming an unknown output field", () => {
    assert.throws(() => defineWorkflowDescriptor({
      ...spec, details: [{ key: "status", label: "Status", source: { nodeId: "read", fieldPath: "missing" }, display: "text" }],
    }), { message: `${ID}: detail "status" references unknown schema field missing` });
  });

  it("refuses a subject projection naming an unknown output field", () => {
    assert.throws(() => defineWorkflowDescriptor({ ...spec, subjectProjection: { nodeId: "read", fieldPath: "missing" } }), {
      message: `${ID}: subject projection references unknown schema field missing`,
    });
  });
});

describe("defineWorkflowDescriptor input-run examples", () => {
  it("refuses duplicate example keys", () => {
    assert.throws(withSurfaces(inputRun({}, [example("one", "10800000"), example("one", "10800001")])), {
      message: `${SURFACE_ID}: input-run example keys must be unique`,
    });
  });

  it("refuses an example its own parser cannot split", () => {
    assert.throws(withSurfaces(inputRun({}, [example("blank", "  ;  ")])), {
      message: `${SURFACE_ID}: input-run example "blank" does not parse under this surface's own parser: input-run text contained no entries to run`,
    });
  });

  it("refuses an example entry the input schema rejects", () => {
    const otherwise = inputRun({ rules: [{ when: { kind: "otherwise" }, emit: "eid" }] }, [example("invalid", "10800000; invalid")]);
    assert.throws(withSurfaces(otherwise), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.startsWith(
        `${SURFACE_ID}: input-run example "invalid" entry 2 ("invalid") is refused by this workflow's own input schema: `,
      ), error.message);
      assert.match(error.message, /EID must be eight digits beginning with 10/u);
      return true;
    });
  });
});

describe("defineWorkflowDescriptor input-run fields", () => {
  it("refuses a parser rule emitting an unknown field", () => {
    assert.throws(withSurfaces(inputRun({ rules: [{ when: { kind: "otherwise" }, emit: "missing" }] })), {
      message: `${SURFACE_ID}: input-run parser rule references unknown schema field missing`,
    });
  });

  it("refuses a parser constant naming an unknown field", () => {
    assert.throws(withSurfaces(inputRun({ constants: [{ field: "missing", value: { kind: "boolean", value: false } }] })), {
      message: `${SURFACE_ID}: input-run parser constant references unknown schema field missing`,
    });
  });

  it("refuses a protected input path the input schema does not offer", () => {
    assert.throws(() => defineWorkflowDescriptor({ ...noInitialsSpec, surfaces: inputRun({}), protectedInputs }), {
      message: `${SURFACE_ID}: protected input references unknown schema field timekeeperInitials`,
    });
  });

  it("refuses a parser rule supplying a protected input", () => {
    assert.throws(withSurfaces(inputRun({ rules: [EID_RULE, { when: { kind: "otherwise" }, emit: "timekeeperName" }] }), true), {
      message: `${SURFACE_ID}: protected input timekeeperName cannot be supplied by the browser parser`,
    });
  });

  it("refuses a parser constant supplying a protected input", () => {
    assert.throws(withSurfaces(inputRun({ constants: [{ field: "timekeeperName", value: { kind: "text", text: "Ada" } }] }), true), {
      message: `${SURFACE_ID}: protected input timekeeperName cannot be supplied by the browser parser`,
    });
  });
});

describe("defineWorkflowDescriptor upload-run fields", () => {
  it("refuses a PDF input naming an unknown field", () => {
    assert.throws(withSurfaces(uploadRun({ pdfInput: { ...PDF_INPUT, documentField: "missing" } })), {
      message: `${SURFACE_ID}: PDF input references unknown schema field missing`,
    });
  });

  it("refuses a fixed PDF input value the input schema rejects", () => {
    assert.throws(withSurfaces(uploadRun({ pdfInput: { ...PDF_INPUT, fixed: { pdfMode: "batch" } } })), {
      message: `${SURFACE_ID}: PDF input fixed value pdfMode is invalid`,
    });
  });

  it("refuses a PDF input that accepts non-PDF files", () => {
    assert.throws(withSurfaces(uploadRun({ pdfInput: PDF_INPUT, accepts: [PDF, PNG] })), {
      message: `${SURFACE_ID}: PDF input requires PDF files`,
    });
  });

  it("refuses an upload field naming an unknown field", () => {
    assert.throws(withSurfaces(uploadRun({ fields: [{ kind: "text", field: "missing", label: "Missing", required: false }] })), {
      message: `${SURFACE_ID}: upload field references unknown schema field missing`,
    });
  });
});

describe("defineWorkflowDescriptor derived views", () => {
  const descriptor = defineWorkflowDescriptor(spec);

  it("captures the planning view", () => {
    const planning = workflowPlanning(descriptor);
    expect(planning.requiredWorkbookFields).toEqual(["email", "eid"]);
    expect(planning.workbookReference).toMatchObject(requirement);
    expect(planning.parseInput(sample)).toEqual({
      input: sample,
      lookups: [{ typeId: "onboarding-roster", keys: ["hire@example.test"], fields: ["email", "eid"] }],
    });
    expect(planning.parseCanonicalInput(sample)).toEqual(sample);
    expect(planning.matchKey(sample)).toBe("eid:10800000");
    expect(planning.title(sample)).toBe("Audit 10800000");
    expect(planning.plannedOutputs(sample, [])).toEqual([]);
    expect(planning.requiresOcrProvider(sample)).toBe(false);
    expect(() => planning.parseCanonicalInput({ eid: "10800000" })).toThrow();
  });

  it("derives the projections", () => {
    const projections = workflowProjections(descriptor);
    expect(projections.steps.map(({ key, kind, taskId }) => ({ key, kind, taskId }))).toEqual([
      { key: "read", kind: "task", taskId: "ucpath/read-termination-receipt" },
      { key: "route", kind: "branch", taskId: undefined },
      { key: "approval", kind: "gate", taskId: undefined },
      { key: "save/prepare", kind: "prepare", taskId: "ucpath/fill-termination" },
      { key: "save/commit", kind: "commit", taskId: "ucpath/submit-termination" },
    ]);
    expect(projections.gates).toEqual([{ nodeId: "approval", label: "Approval", statusKey: "needsReview", resolvedBy: "operator" }]);
    expect(projections.systems).toEqual(["ucpath"]);
    expect(projections.scenarios).toEqual([`${ID}/happy`, "ucpath/person-org-happy"]);
    expect(projections.contracts.map(contract => contract.id)).toEqual([
      "ucpath/read-termination-receipt", "ucpath/fill-termination", "ucpath/submit-termination",
    ]);
    expect(projections.dryRun).toEqual({ state: "supported", firstTransactionNodeId: "save" });
  });

  it("derives the runtime nodes in dependency order", () => {
    expect(descriptorRuntimeNodes(descriptor).map(({ kind, id, dependsOn }) => ({ kind, id, dependsOn }))).toEqual([
      { kind: "task", id: "read", dependsOn: [] },
      { kind: "branch", id: "route", dependsOn: ["read"] },
      { kind: "gate", id: "approval", dependsOn: ["route"] },
      { kind: "transaction", id: "save", dependsOn: ["route"] },
    ]);
  });

  it("refuses a copied descriptor at every accessor", () => {
    const copy = { ...descriptor };
    assert.throws(() => workflowPlanning(copy), {
      message: "workflow planning is only available for a descriptor built by defineWorkflowDescriptor",
    });
    assert.throws(() => workflowProjections(copy), {
      message: "workflow projections require the exact object returned by defineWorkflowDescriptor",
    });
    assert.throws(() => descriptorRuntimeNodes(copy), {
      message: "workflow runtime nodes require the exact object returned by defineWorkflowDescriptor",
    });
    assert.throws(() => workflowTerminalResultExecution(copy), {
      message: "workflow terminal results require the exact object returned by defineWorkflowDescriptor",
    });
  });
});
