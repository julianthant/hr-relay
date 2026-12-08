import { z } from "zod";
import { CommandIdSchema, FingerprintSchema, LOCAL_OPERATOR_ACTOR_ID, NonNegativeIntSchema, PositiveIntSchema, RunIdSchema } from "../../identity/ids.js";
import { canonicalJsonStringify } from "../../validation/canonical-json.js";
import { sha256Hex } from "../../validation/sha256.js";
import { AuthorityCommandRecordSchema, CommandRejectionCodeSchema, RunWorkerStartupFailureSchema } from "../command-records.js";
import { CommandEnvelopeFields } from "./envelope.js";
import { RunVersionTargetSchema } from "./run.js";
import { BasicRunCommandKindSchema } from "../../../models/run/lifecycle-command.js";

export const BulkRunCommandRequestSchema = z.strictObject({
  ...CommandEnvelopeFields,
  family: z.literal("run"),
  type: BasicRunCommandKindSchema,
  bulkCommandId: CommandIdSchema,
  targets: z.array(RunVersionTargetSchema).min(1),
  mode: z.literal("best-effort"),
});

/** Exact accepted parent identity for ordered N-child replay. */
export function deriveBulkRunCommandFingerprint(input: unknown): string {
  const parsed = BulkRunCommandRequestSchema.parse(input);
  return FingerprintSchema.parse(sha256Hex(
    `hrauto:bulk-run-command:v1\0${canonicalJsonStringify(parsed)}`,
  ));
}

export const BulkRunCommandAcceptanceRecordSchema = z.strictObject({
  bulkCommandId: CommandIdSchema,
  requestFingerprint: FingerprintSchema,
  request: BulkRunCommandRequestSchema,
}).superRefine((record, context) => {
  if (record.request.bulkCommandId !== record.bulkCommandId) {
    context.addIssue({
      code: "custom",
      path: ["request", "bulkCommandId"],
      message: "accepted bulk request must carry the record's bulk command id",
    });
  }
  if (record.request.requestedBy !== LOCAL_OPERATOR_ACTOR_ID || record.request.source !== "dashboard") {
    context.addIssue({
      code: "custom",
      path: ["request"],
      message: "accepted bulk request provenance must be owned by the dashboard operator ingress",
    });
  }
  if (deriveBulkRunCommandFingerprint(record.request) !== record.requestFingerprint) {
    context.addIssue({
      code: "custom",
      path: ["requestFingerprint"],
      message: "accepted bulk request fingerprint must bind its exact canonical envelope",
    });
  }
});

/** Stored acceptance only; never an executable command or lifecycle record. */
export const BulkParentCommandRecordSchema = z.strictObject({
  kind: z.literal("bulk-parent"),
  commandId: CommandIdSchema,
  acceptance: BulkRunCommandAcceptanceRecordSchema,
}).superRefine((record, context) => {
  if (record.commandId !== record.acceptance.bulkCommandId) {
    context.addIssue({ code: "custom", message: "bulk parent command identity must match acceptance" });
  }
});
export const StoredAuthorityCommandRecordSchema = z.union([
  AuthorityCommandRecordSchema,
  BulkParentCommandRecordSchema,
]);

// Keep structured child errors distinct from refusals; an errored child leaves later targets unattempted.
export const BulkRunCommandOutcomeSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("applied"),
    runId: RunIdSchema,
    /** the CHILD command's own id — derived, so a re-delivered bulk replays it */
    commandId: CommandIdSchema,
    /** true when the child was already journaled and the kernel replayed it */
    replayed: z.boolean(),
    detail: z.string().min(1),
    workerStartup: RunWorkerStartupFailureSchema.optional(),
  }),
  z.strictObject({
    outcome: z.literal("conflict"),
    runId: RunIdSchema,
    commandId: CommandIdSchema,
    /** Mirrors the single-command conflict shape; a run target never answers 0. */
    currentVersion: NonNegativeIntSchema,
    detail: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    runId: RunIdSchema,
    commandId: CommandIdSchema,
    code: CommandRejectionCodeSchema,
    detail: z.string().min(1),
  }),
  z.strictObject({
    outcome: z.literal("errored"),
    runId: RunIdSchema,
    commandId: CommandIdSchema,
    detail: z.string().min(1),
  }),
]);

/** The bulk response; `requestedCount` is on the wire rather than derived, precisely so a stopped run is legible as a remainder that was NOT attempted. */
export const BulkRunCommandResponseSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("vector"),
    bulkCommandId: CommandIdSchema,
    type: BasicRunCommandKindSchema,
    requestedCount: PositiveIntSchema,
    results: z.array(BulkRunCommandOutcomeSchema).min(1),
  }),
  z.strictObject({
    state: z.literal("refused"),
    code: CommandRejectionCodeSchema,
    message: z.string().min(1),
  }),
]);
