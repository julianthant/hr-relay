import { z } from "zod";
import { flow } from "../../src/workflow-kit/flow.js";
import type { NodeEntry, OutputsOf } from "../../src/workflow-kit/flow.js";
import { DelegationEdgeIdSchema, EidSchema, taskId } from "../../src/rules/identity/ids.js";
import type { ChildRunOutcome, DelegationManifestRef, TypedTransactionOutcome } from "../../src/models/workflow/graph.js";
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
  PARTIAL_POLICY,
  childItemId,
  documentItemId,
  CHILDREN_EVENT,
  EXTERNAL_EVENT,
  WORKFLOW_INPUT,
} from "./flow-graph-inputs.js";
import "./flow-graph-negative.js";

export const typeProofGraph = flow(WORKFLOW_INPUT)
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
  .step("merge", mergeEnrichment, {
    dependsOn: ["search-person", "read-contact"],
    bind: ({ outputs }) => ({
      department: outputs["search-person"].department,
      email: outputs["read-contact"].email,
    }),
    replay: "checkpoint",
  })
  .parallel("enrichment-fan", [
    { id: "org", nodes: ["verify-one"] },
    { id: "contact", nodes: ["sign-many"] },
  ], { join: "all" })
  .branch("mode-branch", {
    dependsOn: ["merge"],
    choose: ({ input }) => (input.mode === "terminate" ? "write" : "read-only"),
    cases: { write: ["approval"], "read-only": ["notify-many"] },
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
  .childRun("sign-many", signatureChild, {
    dependsOn: ["list-documents"],
    edgeId: DelegationEdgeIdSchema.parse("sign-many"),
    cardinality: "many",
    bind: ({ outputs }) => (outputs["list-documents"]?.documentIds ?? []).map((documentId) => ({ documentId })),
    deriveChildItemId: documentItemId,
    await: "terminal",
    join: "all-settled",
    policy: PARTIAL_POLICY,
  })
  .childRun("notify-many", signatureChild, {
    dependsOn: ["list-documents"],
    edgeId: DelegationEdgeIdSchema.parse("notify-many"),
    cardinality: "many",
    bind: ({ outputs }) => (outputs["list-documents"]?.documentIds ?? []).map((documentId) => ({ documentId })),
    deriveChildItemId: documentItemId,
    await: "none",
    join: "none",
    policy: POLICY,
  })
  .gate("approval", {
    dependsOn: ["merge"],
    label: "Approve the termination",
    statusKey: "needsReview",
    resolvedBy: "operator",
    result: z.object({ approved: z.boolean(), note: z.string() }),
  })
  .gate("signatures-complete", {
    dependsOn: ["sign-many"],
    label: "All signatures collected",
    resolvedBy: "children-terminal",
    subscribes: {
      kind: "workflow",
      workflow: signatureChild,
      event: CHILDREN_EVENT,
      correlationKey: "documentId",
      terminal: ["done"],
    },
    result: z.object({ complete: z.boolean() }),
    resolve: (event: z.output<typeof CHILDREN_EVENT>) => ({ complete: event.allSigned }),
  })
  .gate("servicenow-ticket", {
    dependsOn: ["approval"],
    label: "ServiceNow ticket raised",
    resolvedBy: "external",
    subscribes: {
      kind: "external",
      sourceId: "servicenow",
      event: EXTERNAL_EVENT,
      correlationKey: "ticket",
    },
    result: z.object({ ticket: z.string() }),
    resolve: (event: z.output<typeof EXTERNAL_EVENT>) => ({ ticket: event.ticket }),
  })
  .transaction("terminate", {
    dependsOn: ["search-person", "approval"],
    prepare: {
      uses: fillTermination,
      bind: ({ input, outputs }) => ({
        eid: outputs["search-person"].eid,
        effectiveDate: input.effectiveDate,
      }),
    },
    commit: {
      uses: submitTermination,
      bind: ({ input, outputs }) => ({
        eid: outputs["search-person"].eid,
        effectiveDate: input.effectiveDate,
      }),
    },
    dryRun: "stop-after-prepare",
    probePolicy: "always",
    probeToFenceMaxMs: 30_000,
  })
  .step("recheck-1", searchPersonOrg, {
    dependsOn: ["terminate"],
    bind: ({ input }) => ({ eid: input.eid }),
    replay: "always-rerun",
  })
  .step("recheck-2", readCrmContact, {
    dependsOn: ["recheck-1"],
    bind: ({ outputs }) => ({ eid: outputs["recheck-1"].eid }),
    replay: "always-rerun",
  })
  .step("recheck-3", listDocuments, {
    dependsOn: ["recheck-1"],
    bind: ({ outputs }) => ({ eid: outputs["recheck-1"].eid }),
    replay: "always-rerun",
  })
  .step("recheck-4", mergeEnrichment, {
    dependsOn: ["recheck-1", "recheck-2"],
    bind: ({ outputs }) => ({
      department: outputs["recheck-1"].department,
      email: outputs["recheck-2"].email,
    }),
    replay: "checkpoint",
  })
  .branch("outcome-branch", {
    dependsOn: ["terminate", "recheck-4"],
    choose: ({ outputs }) =>
      (outputs.terminate.disposition === "committed" ? "committed" : "already-present"),
    cases: { committed: ["verify-after"], "already-present": ["final-signoff"] },
  })
  .childRun("verify-after", verifyChild, {
    dependsOn: ["recheck-1"],
    edgeId: DelegationEdgeIdSchema.parse("verify-after"),
    cardinality: "one",
    bind: ({ outputs }) => ({ eid: outputs["recheck-1"].eid }),
    deriveChildItemId: childItemId,
    await: "terminal",
    join: "one",
    policy: POLICY,
  })
  .gate("final-signoff", {
    dependsOn: ["outcome-branch"],
    label: "Operator sign-off",
    resolvedBy: "operator",
    result: z.object({ signedOff: z.boolean() }),
  })
  .step("final-read", searchPersonOrg, {
    dependsOn: ["final-signoff"],
    bind: ({ input }) => ({ eid: input.eid }),
    replay: "always-rerun",
  })
  .decorate("terminate", taskId("ucpath/submit-termination"), {
    after: (output) => {
      const proof: string = output.transactionId;
      void proof;
    },
  }, "audit-shot")
  .instrument({ onError: (error) => void error }, "span-hooks")
  .build({
    schema: z.object({
      eid: EidSchema,
      summary: z.string(),
      transactionId: z.string().nullable(),
      verified: z.boolean(),
    }),
    dependsOn: ["search-person", "merge", "terminate", "verify-one"],
    derive: ({ outputs }) => ({
      eid: outputs["search-person"].eid,
      summary: outputs.merge.summary,
      transactionId: outputs.terminate.output.transactionId,
      verified: outputs["verify-one"].state === "done" && outputs["verify-one"].output.verified,
    }),
  });

type Entries = typeof typeProofGraph extends { readonly result: { readonly dependsOn: infer _D } }
  ? true
  : never;
const entriesResolved: Entries = true;
void entriesResolved;

export function assertConcreteOutputs(
  outputs: OutputsOf<{
    readonly "search-person": NodeEntry<
      z.output<typeof searchPersonOrg.output>, false, readonly [typeof searchPersonOrg]
    >;
    readonly "list-documents": NodeEntry<
      z.output<typeof listDocuments.output>, true, readonly [typeof listDocuments]
    >;
    readonly terminate: NodeEntry<
      TypedTransactionOutcome<typeof submitTermination>, false, readonly []
    >;
    readonly "verify-one": NodeEntry<ChildRunOutcome<typeof verifyChild>, false, readonly []>;
    readonly "notify-many": NodeEntry<DelegationManifestRef, false, readonly []>;
  }>,
): void {
  const department: string = outputs["search-person"].department;
  void department;
  const maybeDocs: readonly string[] | undefined = outputs["list-documents"]?.documentIds;
  void maybeDocs;
  const disposition: "committed" | "already-present" = outputs.terminate.disposition;
  void disposition;
  const transactionId: string = outputs.terminate.output.transactionId;
  void transactionId;
  if (outputs["verify-one"].state === "done") {
    const verified: boolean = outputs["verify-one"].output.verified;
    void verified;
  }
  const childCount: number = outputs["notify-many"].childCount;
  void childCount;
}
