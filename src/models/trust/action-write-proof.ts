import { z } from "zod";
import { BrowserSystemIdSchema, IsoInstantSchema } from "../../rules/identity/ids.js";
import { RedactedFieldSchema } from "../../rules/redaction/redaction.js";
import { PublicTransactionKeyDigestSchema } from "../write-safety/protected-input.js";
import { WriteProofSourceSchema, WriteCompletionKindSchema } from "../write-safety/write-resolution.js";

/** What PROVED a commit — the fenced write's durable completion evidence, carried BESIDE the action it proves; every field is read from a durable authority row or the contract's own declaration. */
export const ActionWriteProofSchema = z.strictObject({
  system: BrowserSystemIdSchema,
  idempotencyKeyDigest: PublicTransactionKeyDigestSchema,
  completion: WriteCompletionKindSchema,
  proofSource: WriteProofSourceSchema,
  values: z.array(RedactedFieldSchema).min(1),
  recordedAt: IsoInstantSchema,
});

export type ActionWriteProof = z.infer<typeof ActionWriteProofSchema>;
