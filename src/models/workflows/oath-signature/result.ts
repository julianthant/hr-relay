import { z } from "zod";
import { EidSchema, DateOnlySchema } from "../../../rules/identity/ids.js";
import { OathProofSchema } from "../../systems/ucpath/oath-signature.js";
import { VerifiedWriteDispositionSchema } from "../../write-safety/write-resolution.js";

export const OathSkipReasonSchema = z.enum(["no-crm-record", "oath-not-signed"]);

export const OathSignatureResultSchema = z.discriminatedUnion("disposition", [
  z.strictObject({ disposition: VerifiedWriteDispositionSchema, emplId: EidSchema, signatureDate: DateOnlySchema, proof: OathProofSchema }),
  z.strictObject({ disposition: z.literal("skipped"), emplId: EidSchema, reason: OathSkipReasonSchema }),
  z.strictObject({ disposition: z.literal("preview"), emplId: EidSchema, signatureDate: DateOnlySchema }),
  z.strictObject({ disposition: z.literal("omitted"), emplId: EidSchema, step: z.literal("signature-save") }),
]);
