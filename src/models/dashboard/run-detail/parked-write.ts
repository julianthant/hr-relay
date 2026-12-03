import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { RunDecisionWireSchema } from "../run-decision.js";
import { ParkedWriteCheckTargetSchema, ParkedWriteCheckResultSchema } from "../../../rules/commands/commands.js";
import { UcpathFindingsDetailSchema } from "../ucpath-findings.js";
import { PublicTransactionKeyDigestSchema } from "../../write-safety/protected-input.js";
import { WriteParkCodeSchema } from "../../../rules/write-safety/write-safety-primitives.js";
import { z } from "zod";
import {
  ArtifactIdSchema,
  BrowserSystemIdSchema,
  FingerprintSchema,
  IsoInstantSchema,
  RunIdSchema,
  TaskIdSchema,
  WriteBindingProofIdSchema,
  WriteIntentIdSchema,
} from "../../../rules/identity/ids.js";
import { UnscopedCommitReasonIdSchema } from "../../write-safety/unscoped-commit.js";
import { ContractFieldPathSchema } from "../../task/task-contract.js";
import { ActionDescriptorWireSchema } from "../actions.js";
import { refineDecisionActions } from "./decision-actions.js";
import { NativeRunEventWireSchema } from "./timeline.js";

/* ── the parked-write vocabulary, mirrored across the browser boundary ────── */

/** The subject-binding evidence, RE-DECLARED here rather than imported, and pinned to the durable original by the wire-connectivity test. */

export const ParkedWriteSubjectEvidenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("person"),
    identifierKind: z.enum(["eid", "kuali-id", "email"]),
    bindingDigest: FingerprintSchema,
    displaySuffix: z.string().regex(/^[A-Za-z0-9*@._-]{2,32}$/),
  }),
  z.strictObject({
    kind: z.literal("artifact"),
    artifactId: ArtifactIdSchema,
    bindingDigest: FingerprintSchema,
  }),
  z.strictObject({
    kind: z.literal("catalog"),
    catalogKey: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
    bindingDigest: FingerprintSchema,
  }),
]);

/** WHO the fenced write was bound to, in the only form a surface may see it; a binding proof carries both the expected and the observed subject evidence. */
export const ParkedWriteSubjectWireSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("subject-match"),
    proofId: WriteBindingProofIdSchema,
    observedAt: IsoInstantSchema,
    /** `expected` and `observed`, which the proof schema pins as identical. */
    evidence: ParkedWriteSubjectEvidenceSchema,
  }),
  z.strictObject({
    state: z.literal("unscoped"),
    proofId: WriteBindingProofIdSchema,
    observedAt: IsoInstantSchema,
    reviewedReasonId: UnscopedCommitReasonIdSchema,
  }),
  /** A run whose workflow this build lacks serves no stored subject evidence. */
  z.strictObject({ state: z.literal("unavailable") }),
]);

/* ── the completion proof contract (ref write-safety ) ───────────────────── */

/** One leaf of the proof a confirmed-present resolution carries, addressed by the dot path it occupies; the server derives these from the commit contract's own schema. */
export const ProofFieldWireSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("fixed"),
    path: ContractFieldPathSchema, nullable: z.literal(true).optional(),
    value: z.union([z.string(), z.number(), z.boolean()]),
  }),
  z.strictObject({
    kind: z.literal("text"),
    path: ContractFieldPathSchema, nullable: z.literal(true).optional(),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().positive().optional(),
    /** The regex SOURCE — a client cannot be handed a zod schema. */
    pattern: z.string().min(1).optional(),
    format: z.literal("iso-datetime").optional(),
      /* The leaf carries a `.refine()`, which no wire can transport; the kernel's parse is the authority, not the surface's own green tick. */
    serverOnlyRules: z.boolean(),
  }),
  z.strictObject({
    kind: z.literal("choice"),
    path: ContractFieldPathSchema, nullable: z.literal(true).optional(),
    options: z.array(z.string().min(1)).min(1),
  }),
  z.strictObject({
    kind: z.literal("integer"),
    path: ContractFieldPathSchema, nullable: z.literal(true).optional(),
    minimum: z.number().int().optional(),
    maximum: z.number().int().optional(),
  }),
  z.strictObject({ kind: z.literal("boolean"), path: ContractFieldPathSchema }),
]);
export type ProofFieldWire = z.infer<typeof ProofFieldWireSchema>;

/** Completion-proof metadata for parked-write evidence; rechecks obtain proof from the target system. */
export const ProofContractWireSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("served"),
    /** The commit contract the proof belongs to, for the operator's record. */
    commitTaskId: TaskIdSchema,
      /* How this write WOULD have proved itself unattended; context the operator needs, because `save-verify` means a reload read-back is the only landing proof. */
    completionKind: z.enum(["receipt", "save-verify", "upload-verify"]),
    /** Schema identity of the completion proof. */
    schemaHash: FingerprintSchema,
    fields: z.array(ProofFieldWireSchema).min(1),
  }),
  z.strictObject({ state: z.literal("unavailable"), reason: z.string().min(1) }),
]);
export type ProofContractWire = z.infer<typeof ProofContractWireSchema>;

/** The parked-write section: a `parked-write` run is the one lifecycle whose ordinary controls are REFUSED BY NAME, because a fenced write may already exist in a real HR system. */
export const ParkedWriteDetailWireSchema = z.strictObject({
  workflowUnavailable: z.literal(true).optional(),
  ucpathFindings: UcpathFindingsDetailSchema.optional(),
  acceptsTransactionId: z.boolean(),
  check: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("available"), target: ParkedWriteCheckTargetSchema }),
    z.strictObject({ state: z.literal("unavailable"), code: z.literal("PARKED_CHECK_UNAVAILABLE") }),
  ]).optional(),
  lastCheck: ParkedWriteCheckResultSchema.optional(),
  native: NativeRunEventWireSchema.optional(),
  runId: RunIdSchema,
  writeIntentId: WriteIntentIdSchema,
  /** The exact intent generation a resolution must name to be accepted. */
  generation: z.number().int().positive(),
  /** The run attempt that fenced it — a later attempt is a different story. */
  runAttempt: z.number().int().positive(),
  system: BrowserSystemIdSchema,
  taskId: TaskIdSchema,
  /** The permanent key as a digest; the key itself never reaches a surface. */
  idempotencyKeyDigest: PublicTransactionKeyDigestSchema,
  fencedAt: IsoInstantSchema,
  parkedAt: IsoInstantSchema,
  parkedCode: WriteParkCodeSchema,
  /** A repository-authored digest projection; authority retains the original park evidence. */
  parkedMessage: z.string().min(1),
  subject: ParkedWriteSubjectWireSchema,
    /* What a confirmed-PRESENT resolution has to carry, derived from the commit contract this intent names; before it, a write that DID land could only be recorded as absent. */
  proofContract: ProofContractWireSchema,
  actions: z.array(ActionDescriptorWireSchema),
  decision: RunDecisionWireSchema.optional(),
}).superRefine((parked, context) => {
  refineDecisionActions(parked.decision, parked.actions, context, ["decision"]);
  if (parked.workflowUnavailable === true
    ? parked.actions.length > 0 || parked.acceptsTransactionId || parked.check?.state === "available" || (parked.decision?.options.length ?? 0) > 0
    : parked.actions.length === 0) {
    context.addIssue({ code: "custom", path: ["actions"], message: "parked-write controls must match workflow availability" });
  }
  if (parked.ucpathFindings !== undefined && (parked.system !== "ucpath" || parked.taskId !== "ucpath/create-termination")) {
    context.addIssue({ code: "custom", path: ["ucpathFindings"], message: "UCPath findings belong to a parked termination submit" });
  }
  for (const target of [parked.check?.state === "available" ? parked.check.target : undefined, parked.lastCheck?.target]) {
    if (target !== undefined && (target.runId !== parked.runId || target.writeIntentId !== parked.writeIntentId
      || target.intentGeneration !== parked.generation || target.runAttempt !== parked.runAttempt
      || parked.native === undefined || target.traceId !== parked.native.traceId || target.nodeId !== parked.native.nodeId
      || target.runAttempt !== parked.native.attempt)) {
      context.addIssue({ code: "custom", message: "a parked check must name this exact retained write and native occurrence" });
    }
  }
  for (const action of parked.actions) {
    if (action.kind === "command" && action.command === "check-parked-write"
      && (parked.check?.state !== "available" || canonicalJsonStringify(action.checkTarget) !== canonicalJsonStringify(parked.check.target)
        || action.expectedVersion !== parked.check.target.runVersion)) {
      context.addIssue({ code: "custom", path: ["actions"], message: "held check action must name this exact available check" });
    }
  }
  if (Date.parse(parked.parkedAt) < Date.parse(parked.fencedAt)) {
    context.addIssue({
      code: "custom",
      path: ["parkedAt"],
      message: "a write cannot park before it was fenced",
    });
  }
  const targeted = parked.actions.filter((action) => action.kind === "command"
    && action.writeTarget !== undefined
    && action.writeTarget.writeIntentId === parked.writeIntentId
    && action.writeTarget.intentGeneration === parked.generation);
  if (targeted.length !== parked.actions.length) {
    context.addIssue({
      code: "custom",
      path: ["actions"],
      message: "every parked-write action must target this exact intent and generation",
    });
  }
});

export type ParkedWriteDetailWire = z.infer<typeof ParkedWriteDetailWireSchema>;
