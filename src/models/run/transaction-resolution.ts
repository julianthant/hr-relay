import { publicTransactionKeyDigest, PublicTransactionKeyDigestSchema } from "../write-safety/protected-input.js";
import { z } from "zod";

import { KualiSaveSeparationFinalization } from "../systems/kuali/save-separation-finalization.js";
import { UcpathCreateTermination } from "../systems/ucpath/create-termination.js";
import { UcpathDeletePendingTerminations } from "../systems/ucpath/delete-pending-terminations.js";
import { FingerprintSchema, NonNegativeIntSchema } from "../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../rules/redaction/redaction.js";
import { deriveSchemaHash } from "../validation/schema-bound-value.js";
import { RuntimeInstanceSchema } from "../config/instance.js";
import { WriteCompletionKindSchema, CommittedWriteProofSourceSchema } from "../write-safety/write-resolution.js";

export const LedgerLinePointerSchema = z.strictObject({ system: z.string().min(1), date: z.iso.date(), sequence: NonNegativeIntSchema });
export const LedgerPointerSchema = z.union([LedgerLinePointerSchema,
  z.strictObject({ state: z.literal("unavailable"), reason: z.literal("delivery cursor removed by authenticated run deletion") }),
]);
export type LedgerLinePointer = z.infer<typeof LedgerLinePointerSchema>;

const LedgerColumnSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("present"), value: z.string().min(1) }),
  z.strictObject({ state: z.literal("absent"), reason: z.string().min(1) }),
]);
export type LedgerColumn = z.infer<typeof LedgerColumnSchema>;

export const ResolvedLedgerLineWireSchema = z.strictObject({
  state: z.literal("resolved"), pointer: LedgerPointerSchema,
  system: z.string().min(1), instance: RuntimeInstanceSchema,
  idempotencyKeyDigest: PublicTransactionKeyDigestSchema,
  completionKind: WriteCompletionKindSchema, proofSource: CommittedWriteProofSourceSchema,
  confirmedAt: z.iso.datetime({ offset: true }), action: LedgerColumnSchema, confirmation: LedgerColumnSchema,
});
export type ResolvedLedgerLineWire = z.infer<typeof ResolvedLedgerLineWireSchema>;

interface LedgerPresentationDeclaration {
  readonly taskId: string;
  readonly proofSchema: z.ZodTypeAny;
  action(proof: unknown): LedgerColumn;
  confirmation(proof: unknown): LedgerColumn;
}

function pendingSweepAction(proof: unknown): LedgerColumn {
  const value = UcpathPendingSweepProofView.parse(proof);
  return {
    state: "present",
    value: `Cleared pending terminations for ${directIdentifierDisplay(value.emplId)} (grid scanned ${String(value.scannedRowCount)} rows)`,
  };
}

function pendingSweepConfirmation(): LedgerColumn {
  return noSuchColumn(
    "UCPath issues no confirmation number for an in-progress-grid delete; the current proof's selected "
    + "transaction ids identify the authorized set and are not a confirmation emitted by UCPath",
  );
}

function noSuchColumn(reason: string): LedgerColumn {
  return { state: "absent", reason };
}

export const LEDGER_PRESENTATION_DECLARATIONS: readonly LedgerPresentationDeclaration[] = Object.freeze([
  {
    taskId: UcpathDeletePendingTerminations.id,
    proofSchema: UcpathDeletePendingTerminations.writeSafety.completion.proofSchema,
    action: pendingSweepAction,
    confirmation: pendingSweepConfirmation,
  },
  {
    taskId: UcpathCreateTermination.id,
    proofSchema: UcpathCreateTermination.writeSafety.completion.proofSchema,
    action: (proof) => {
      const value = UcpathTerminationProofView.parse(proof);
      return {
        state: "present",
        value: `Termination for ${directIdentifierDisplay(value.emplId)} effective ${value.effectiveDate} (${value.approvalStatus})`,
      };
    },
    confirmation: (proof) => ({ state: "present", value: UcpathTerminationProofView.parse(proof).transactionId }),
  },
  {
    taskId: KualiSaveSeparationFinalization.id,
    proofSchema: KualiSaveSeparationFinalization.writeSafety.completion.proofSchema,
    action: (proof) => {
      const value = KualiSavedFinalizationProofView.parse(proof);
      return {
        state: "present",
        value: `Separation finalization saved on Kuali document ${value.documentNumber} for ${directIdentifierDisplay(value.observedEid)}`,
      };
    },
    confirmation: () => noSuchColumn(
      "Kuali's save returns no confirmation number; this contract proves completion by reloading the "
      + "document and reading the saved fields back, which is evidence rather than a receipt",
    ),
  },
]);

const UcpathPendingSweepProofView = z.looseObject({
  emplId: z.string().min(1),
  scannedRowCount: z.number().int().nonnegative(),
});
const UcpathTerminationProofView = z.looseObject({
  emplId: z.string().min(1),
  effectiveDate: z.string().min(1),
  approvalStatus: z.string().min(1),
  transactionId: z.string().min(1),
});
const KualiSavedFinalizationProofView = z.looseObject({
  documentNumber: z.string().min(1),
  observedEid: z.string().min(1),
});

interface BoundLedgerPresentationDeclaration {
  readonly declaration: LedgerPresentationDeclaration;
  readonly proofSchema: z.ZodTypeAny;
}

const DECLARATIONS_BY_PROOF_HASH: ReadonlyMap<string, BoundLedgerPresentationDeclaration> = (() => {
  const byHash = new Map<string, BoundLedgerPresentationDeclaration>();
  for (const declaration of LEDGER_PRESENTATION_DECLARATIONS) {
    for (const proofSchema of [
      declaration.proofSchema,
    ]) {
      const hash = FingerprintSchema.parse(deriveSchemaHash(proofSchema, "output"));
      const existing = byHash.get(hash);
      if (existing !== undefined) {
        throw new Error(
          `${declaration.taskId} and ${existing.declaration.taskId} declare proof schemas with the same hash ${hash}; a `
          + "ledger line could not say which contract wrote it",
        );
      }
      byHash.set(hash, { declaration, proofSchema });
    }
  }
  return byHash;
})();

function readDeclaredColumn(
  entry: LedgerEntryFacts,
  column: "action" | "confirmation",
): LedgerColumn {
  const bound = DECLARATIONS_BY_PROOF_HASH.get(entry.proof.schemaHash);
  if (bound === undefined) {
    return {
      state: "absent",
      reason: `no commit contract declares how to read a ${column} out of a proof bound to schema `
        + `${entry.proof.schemaHash}; the entry's proof is schema-bound to the contract that wrote it and `
        + "sniffing a field name out of it would be a guess on an HR record",
    };
  }
  const parsed = bound.proofSchema.safeParse(entry.proof.value);
  if (!parsed.success) {
    return {
      state: "absent",
      reason: `this line's proof names ${bound.declaration.taskId}'s schema and does not satisfy it, so its `
        + `${column} cannot be read: ${parsed.error.message}`,
    };
  }
  return column === "action"
    ? bound.declaration.action(parsed.data)
    : bound.declaration.confirmation(parsed.data);
}

interface LedgerEntryFacts {
  readonly system: string;
  readonly instance: "prod" | "test";
  readonly idempotencyKeyDigest: string;
  readonly completionKind: z.infer<typeof WriteCompletionKindSchema>;
  readonly proofSource: z.infer<typeof CommittedWriteProofSourceSchema>;
  readonly confirmedAt: string;
  readonly proof: Readonly<{ schemaHash: string; value: unknown }>;
}

export function resolveLedgerLine(
  pointer: z.infer<typeof LedgerPointerSchema>,
  entry: LedgerEntryFacts,
  disclosure: "public" | "protected" | "unavailable",
): ResolvedLedgerLineWire {
  return ResolvedLedgerLineWireSchema.parse({
    state: "resolved",
    pointer,
    system: entry.system,
    instance: entry.instance,
    idempotencyKeyDigest: publicTransactionKeyDigest(entry.idempotencyKeyDigest, disclosure !== "public"),
    completionKind: entry.completionKind,
    proofSource: entry.proofSource,
    confirmedAt: entry.confirmedAt,
    action: disclosure === "public" ? readDeclaredColumn(entry, "action") : { state: "absent", reason: disclosure === "protected" ? "protected transaction details withheld" : "original transaction disclosure classification unavailable after authenticated run deletion" },
    confirmation: disclosure === "public" ? readDeclaredColumn(entry, "confirmation") : { state: "absent", reason: disclosure === "protected" ? "protected transaction details withheld" : "original transaction disclosure classification unavailable after authenticated run deletion" },
  });
}
