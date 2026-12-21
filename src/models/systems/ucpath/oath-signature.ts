import { UcpathContactSetSchema } from "./emergency-contacts.js";
import { z } from "zod";
import { DateOnlySchema, EidSchema, IsoInstantSchema } from "../../../rules/identity/ids.js";

export const OathSubjectSchema = z.strictObject({ emplId: EidSchema, expectedName: z.string().min(1) });
export const OathTargetSchema = OathSubjectSchema.extend({ signatureDate: DateOnlySchema });
export const OathProfileSchema = z.strictObject({
  emplId: EidSchema,
  displayedName: z.string().min(1),
  pageStateId: z.literal("ucpath.oath.profile-ready"),
  observation: UcpathContactSetSchema.shape.observation,
  dates: z.array(DateOnlySchema).max(100),
  explicitEmpty: z.boolean(),
  observedAt: IsoInstantSchema,
});
export const OathProofSchema = z.strictObject({
  kind: z.literal("ucpath-oath-signature"),
  emplId: EidSchema,
  signatureDate: DateOnlySchema,
  profile: OathProfileSchema.omit({ dates: true }).extend({ date: DateOnlySchema, dateCount: z.literal(1),
    observation: z.literal("persisted"), explicitEmpty: z.literal(false) }),
  source: z.literal("reopened-person-profile"),
}).refine(({ emplId, signatureDate, profile }) => profile.emplId === emplId && profile.date === signatureDate,
{ message: "The oath proof must bind one persisted date to the displayed employee." });
export type OathSubject = z.output<typeof OathSubjectSchema>;
export type OathTarget = z.output<typeof OathTargetSchema>;
export type OathProfile = z.output<typeof OathProfileSchema>;

export function oathSignatureKey(input: OathTarget): string {
  const target = OathTargetSchema.parse(input);
  return ["ucpath:oath-signature", target.emplId].join("|");
}
