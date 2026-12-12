import { z } from "zod";
import { flow } from "../../src/workflow-kit/flow.js";
import { DelegationEdgeIdSchema, EidSchema, taskId } from "../../src/rules/identity/ids.js";
import {
  searchPersonOrg,
  readCrmContact,
  listDocuments,
  mergeEnrichment,
  fillTermination,
  submitTermination,
  verifyChild,
  signatureChild,
  POLICY,
  childItemId,
  documentItemId,
  EXTERNAL_EVENT,
  WORKFLOW_INPUT,
} from "./flow-graph-inputs.js";

/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- These invalid bindings must produce the expected TypeScript errors. */

const negatives = flow(WORKFLOW_INPUT)
  .step("search-person", searchPersonOrg, {
    dependsOn: [],
    bind: ({ input }) => ({ eid: input.eid }),
    replay: "checkpoint",
  })
  .step("read-contact", readCrmContact, {
    dependsOn: ["search-person"],
    bind: ({ outputs }) => ({ eid: outputs["search-person"].eid }),
    replay: "checkpoint",
  })
  .step("list-documents", listDocuments, {
    dependsOn: ["search-person"],
    bind: ({ outputs }) => ({ eid: outputs["search-person"].eid }),
    when: { kind: "equals", of: { from: "input", path: "mode" }, value: "terminate" },
    replay: "always-rerun",
  })
  .childRun("verify-one", verifyChild, {
    dependsOn: ["search-person"],
    edgeId: DelegationEdgeIdSchema.parse("verify-one"),
    cardinality: "one",
    bind: ({ outputs }) => ({ eid: outputs["search-person"].eid }),
    deriveChildItemId: childItemId,
    await: "terminal",
    join: "one",
    policy: POLICY,
  })
  .gate("approval", {
    dependsOn: ["read-contact"],
    label: "Approve",
    resolvedBy: "operator",
    result: z.object({ approved: z.boolean() }),
  });

negatives.step("undeclared-read", readCrmContact, {
  dependsOn: ["search-person"],
  // @ts-expect-error a bind may not read an output it did not declare in dependsOn
  bind: ({ outputs }) => ({ eid: outputs["read-contact"].eid }),
  replay: "checkpoint",
});

negatives.step("wrong-bind-shape", readCrmContact, {
  dependsOn: ["search-person"],
  // @ts-expect-error bind must return exactly z.input of the contract's input schema
  bind: ({ outputs }) => ({ employeeId: outputs["search-person"].eid }),
  replay: "checkpoint",
});

negatives.step("renamed-field", mergeEnrichment, {
  dependsOn: ["search-person", "read-contact"],
  // @ts-expect-error renaming a producer's output field breaks every consumer
  bind: ({ outputs }) => ({ department: outputs["search-person"].dept, email: "x" }),
  replay: "checkpoint",
});

// @ts-expect-error replay is required — there is no default resume policy
negatives.step("missing-replay", readCrmContact, {
  dependsOn: ["search-person"],
  bind: ({ outputs }) => ({ eid: outputs["search-person"].eid }),
});

negatives.step("unknown-dependency", readCrmContact, {
  // @ts-expect-error dependsOn may only name nodes already in the accumulator
  dependsOn: ["not-a-node"],
  bind: ({ input }) => ({ eid: input.eid }),
  replay: "checkpoint",
});

negatives.step("conditional-not-optional", mergeEnrichment, {
  dependsOn: ["list-documents", "read-contact"],
  // @ts-expect-error a conditional output is `T | undefined` and cannot be read directly
  bind: ({ outputs }) => ({ department: outputs["list-documents"].documentIds[0], email: "x" }),
  replay: "checkpoint",
});

// @ts-expect-error a prepare contract cannot be a standalone step
negatives.step("prepare-as-step", fillTermination, {
  dependsOn: [],
  bind: ({ input }) => ({ eid: input.eid, effectiveDate: input.effectiveDate }),
  replay: "checkpoint",
});

// @ts-expect-error a commit contract cannot be a standalone step
negatives.step("commit-as-step", submitTermination, {
  dependsOn: [],
  bind: ({ input }) => ({ eid: input.eid, effectiveDate: input.effectiveDate }),
  replay: "checkpoint",
});

negatives.transaction("swapped-pair", {
  dependsOn: [],
  // @ts-expect-error prepare must be a prepare contract, not a commit contract
  prepare: { uses: submitTermination, bind: ({ input }) => ({ eid: input.eid, effectiveDate: input.effectiveDate }) },
  commit: { uses: submitTermination, bind: ({ input }) => ({ eid: input.eid, effectiveDate: input.effectiveDate }) },
  dryRun: "stop-after-prepare",
  probePolicy: "always",
  probeToFenceMaxMs: 30_000,
});

// @ts-expect-error a cardinality:"one" child binds a single input, not an array
negatives.childRun("one-returning-array", verifyChild, {
  dependsOn: ["search-person"],
  edgeId: DelegationEdgeIdSchema.parse("one-returning-array"),
  cardinality: "one",
  bind: ({ outputs }) => [{ eid: outputs["search-person"].eid }],
  deriveChildItemId: childItemId,
  await: "terminal",
  join: "one",
  policy: POLICY,
});

negatives.childRun("wrong-child-input", signatureChild, {
  dependsOn: ["search-person"],
  edgeId: DelegationEdgeIdSchema.parse("wrong-child-input"),
  cardinality: "one",
  // @ts-expect-error the child's own input schema governs the binding
  bind: ({ outputs }) => ({ eid: outputs["search-person"].eid }),
  deriveChildItemId: documentItemId,
  await: "terminal",
  join: "one",
  policy: POLICY,
});

negatives.gate("operator-with-source", {
  dependsOn: ["read-contact"],
  label: "Approve",
  resolvedBy: "operator",
  result: z.object({ approved: z.boolean() }),
  // @ts-expect-error an operator gate has no event source to subscribe to
  subscribes: { kind: "external", sourceId: "x", event: EXTERNAL_EVENT, correlationKey: "ticket" },
});

negatives.decorate(
  "approval",
  // @ts-expect-error a gate owns no task contract, so nothing can decorate it
  taskId("ucpath/search-person-org"),
  {},
  "invalid",
);

negatives.decorate(
  "search-person",
  // @ts-expect-error decoration must name a contract THIS node owns
  taskId("crm/read-contact"),
  {},
  "invalid",
);

negatives.build({
  schema: z.object({ eid: EidSchema }),
  dependsOn: ["search-person"],
  // @ts-expect-error derive may only read the terminal dependencies it declared
  derive: ({ outputs }) => ({ eid: outputs["read-contact"].email }),
});

negatives.build({
  schema: z.object({ eid: EidSchema, extra: z.string() }),
  dependsOn: ["search-person"],
  // @ts-expect-error derive must return exactly z.input of the result schema
  derive: ({ outputs }) => ({ eid: outputs["search-person"].eid }),
});
