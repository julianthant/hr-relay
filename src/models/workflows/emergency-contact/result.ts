import { z } from "zod";
import { UcpathContactEffectProofSchema } from "../../systems/ucpath/emergency-contacts.js";
import { childRunOutcomeSchema } from "../../workflow/graph.js";
import { OcrApprovalReferenceSchema } from "../ocr/result.js";
import { VerifiedWriteDispositionSchema } from "../../write-safety/write-resolution.js";
export const EmergencyContactMemberResultSchema = z.discriminatedUnion("disposition", [
  z.strictObject({ disposition: VerifiedWriteDispositionSchema, proof: UcpathContactEffectProofSchema }),
  z.strictObject({ disposition: z.literal("omitted"), step: z.literal("contact-preview") }),
]);
export const EmergencyContactResultSchema = z.strictObject({ approval: OcrApprovalReferenceSchema,
  members: z.array(childRunOutcomeSchema(EmergencyContactMemberResultSchema)) });
