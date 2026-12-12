import { z } from "zod";
import { ContractFieldPathSchema, defineTaskContract } from "../../src/models/task/task-contract.js";
import {
  EidSchema,
  ItemIdSchema,
  ObservationIdSchema,
  ScenarioIdSchema,
  TaskIdSchema,
  WorkflowIdSchema,
  taskId,
} from "../../src/rules/identity/ids.js";
import type { ItemId } from "../../src/rules/identity/ids.js";
import type { DelegationPolicy, WorkflowRef } from "../../src/models/workflow/graph.js";

const SCENARIO = ScenarioIdSchema.parse("workflow/type-proof");
const personSubject = (requiredAt: "before-subject-read" | "after-prepare-before-fence") => ({
  kind: "person" as const,
  expected: { fromInput: ContractFieldPathSchema.parse("eid"), identity: "eid" as const },
  observe: ObservationIdSchema.parse("ucpath.person-org.displayed-eid"),
  match: "normalized-exact-eid" as const,
  requiredAt,
});

export const searchPersonOrg = defineTaskContract({
  id: taskId("ucpath/search-person-org"),
  title: "Search Person Org",
  effect: "read",
  input: z.strictObject({ eid: EidSchema }),
  output: z.strictObject({ eid: EidSchema, department: z.string(), jobCode: z.string() }),
  errorCodes: ["eid-not-found"] as const,
  subject: personSubject("before-subject-read"),
  scenarios: [SCENARIO],
  freshness: { defaultMaxAgeMs: 60_000 },
  provenance: { default: "live" },
  example: { eid: "10800000", department: "HR", jobCode: "004722" },
});

export const readCrmContact = defineTaskContract({
  id: taskId("crm/read-contact"),
  title: "Read CRM contact",
  effect: "read",
  input: z.strictObject({ eid: EidSchema }),
  output: z.strictObject({ email: z.string(), phone: z.string().nullable() }),
  errorCodes: ["contact-missing"] as const,
  subject: { kind: "none", reason: "CRM contact read is keyed by EID, not a displayed subject" },
  scenarios: [SCENARIO],
  freshness: { defaultMaxAgeMs: 3_600_000 },
  provenance: { default: "live" },
  example: { email: "operator@example.org", phone: null },
});

export const listDocuments = defineTaskContract({
  id: taskId("onbase/list-documents"),
  title: "List OnBase documents",
  effect: "read",
  input: z.strictObject({ eid: EidSchema }),
  output: z.strictObject({ documentIds: z.array(z.string()) }),
  errorCodes: ["listing-unavailable"] as const,
  subject: { kind: "none", reason: "listing is keyed by EID" },
  scenarios: [SCENARIO],
  freshness: { defaultMaxAgeMs: 300_000 },
  provenance: { default: "live" },
  example: { documentIds: [] },
});

export const mergeEnrichment = defineTaskContract({
  id: taskId("workflow:type-proof/merge-enrichment"),
  title: "Merge enrichment",
  effect: "read",
  input: z.strictObject({ department: z.string(), email: z.string() }),
  output: z.strictObject({ summary: z.string() }),
  errorCodes: ["merge-failed"] as const,
  subject: { kind: "none", reason: "pure workflow mini-store transform" },
  scenarios: [],
  freshness: { defaultMaxAgeMs: Number.POSITIVE_INFINITY },
  provenance: { default: "derived" },
  example: { summary: "HR / operator@example.org" },
});

export const fillTermination = defineTaskContract({
  id: taskId("ucpath/fill-termination"),
  title: "Fill termination",
  effect: "prepare",
  input: z.strictObject({ eid: EidSchema, effectiveDate: z.string() }),
  output: z.strictObject({ stagedRows: z.number().int() }),
  errorCodes: ["fill-failed"] as const,
  subject: personSubject("before-subject-read"),
  scenarios: [SCENARIO],
  checkpoint: "in-memory-only",
  example: { stagedRows: 1 },
});

const TERMINATION_PROOF = z.strictObject({ transactionId: z.string() });
export const submitTermination = defineTaskContract({
  id: taskId("ucpath/submit-termination"),
  title: "Submit termination",
  effect: "commit",
  input: z.strictObject({ eid: EidSchema, effectiveDate: z.string() }),
  output: TERMINATION_PROOF,
  errorCodes: ["submit-failed", "wrong-subject"] as const,
  subject: personSubject("after-prepare-before-fence"),
  scenarios: [SCENARIO],
  writeSafety: {
    completion: {
      kind: "receipt" as const,
      proofSchema: TERMINATION_PROOF,
      proofFromOutput: (output: z.output<typeof TERMINATION_PROOF>) => output,
      proofFromPresentProbe: ({ proof }: { proof: z.output<typeof TERMINATION_PROOF> }) => proof,
      outputFromProof: (proof: z.output<typeof TERMINATION_PROOF>) => proof,
    },
    idempotency: {
      probe: { taskId: TaskIdSchema.parse("ucpath/search-person-org"), effect: "read" as const },
      key: ({ eid }: { eid: string }) => `${eid}|termination`,
      recoveryAbsence: {
        kind: "stabilized" as const,
        minSinceFenceMs: 1_000,
        consistentReads: 2 as const,
        minBetweenReadsMs: 500,
        requireSameSourceState: true as const,
      },
    },
  },
  example: { transactionId: "T123" },
});

export const verifyChild: WorkflowRef<
  z.ZodObject<{ eid: typeof EidSchema }>,
  z.ZodObject<{ verified: z.ZodBoolean }>
> = {
  id: WorkflowIdSchema.parse("verify"),
  input: z.object({ eid: EidSchema }),
  result: z.object({ verified: z.boolean() }),
};

export const signatureChild: WorkflowRef<
  z.ZodObject<{ documentId: z.ZodString }>,
  z.ZodObject<{ signedAt: z.ZodString }>
> = {
  id: WorkflowIdSchema.parse("oath-signature"),
  input: z.object({ documentId: z.string() }),
  result: z.object({ signedAt: z.string() }),
};

export const POLICY: DelegationPolicy = {
  onChildFailed: "fail-parent",
  cascadeCancel: "cascade",
  afterChildRetry: "resume-parent",
  visibility: "inline",
};
export const PARTIAL_POLICY: DelegationPolicy = { ...POLICY, onChildFailed: "allow-partial" };

export const childItemId = (input: { eid: string }): ItemId =>
  ItemIdSchema.parse(`00000000-0000-4000-8000-${input.eid.padStart(12, "0")}`);
export const documentItemId = (input: { documentId: string }): ItemId =>
  ItemIdSchema.parse(`00000000-0000-4000-8000-${input.documentId.padStart(12, "0")}`);

export const CHILDREN_EVENT = z.object({ allSigned: z.boolean() });
export const EXTERNAL_EVENT = z.object({ ticket: z.string() });

export const WORKFLOW_INPUT = z.strictObject({
  eid: EidSchema,
  effectiveDate: z.string(),
  mode: z.enum(["read-only", "terminate"]),
});
