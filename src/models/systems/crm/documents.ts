import { z } from "zod";
import { EidSchema } from "../../../rules/identity/ids.js";
import { ArtifactRefSchema, NamedArtifactFileNameSchema } from "../../artifacts/artifacts.js";

export const CrmDocumentSubjectSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("eid"), value: EidSchema }),
  z.strictObject({ kind: z.literal("email"), value: z.email() }),
]);
export const CrmDocumentIdentitySchema = z.strictObject({
  recordId: z.string().min(1), eid: EidSchema.nullable(), workEmail: z.email().nullable(), personalEmail: z.email().nullable(),
});
export const CrmIdocsReadInputSchema = CrmDocumentIdentitySchema.extend({
  subject: CrmDocumentSubjectSchema,
  docIndices: z.array(z.number().int().nonnegative()).min(1).optional(),
});
export const CrmIdocsBytesSchema = z.strictObject({
  identity: CrmDocumentIdentitySchema,
  totalDocuments: z.number().int().positive(),
  documents: z.array(z.strictObject({ index: z.number().int().nonnegative(), fileName: NamedArtifactFileNameSchema, bytes: z.instanceof(Uint8Array) })).min(1),
});
export type CrmDocumentSubject = z.infer<typeof CrmDocumentSubjectSchema>;
export type CrmDocumentIdentity = z.infer<typeof CrmDocumentIdentitySchema>;
export type CrmIdocsReadInput = z.infer<typeof CrmIdocsReadInputSchema>;
export type CrmIdocsBytes = z.infer<typeof CrmIdocsBytesSchema>;

export const CrmLocatedPersonSchema = z.strictObject({ subject: CrmDocumentSubjectSchema, identity: CrmDocumentIdentitySchema });
export const CrmDocumentRecordsSchema = z.strictObject({ records: CrmLocatedPersonSchema.array().min(1) });
export const CrmRetainedDocumentSchema = z.strictObject({ index: z.number().int().nonnegative(), fileName: NamedArtifactFileNameSchema, artifact: ArtifactRefSchema });
export const CrmDownloadedPeopleSchema = z.strictObject({ people: z.array(CrmLocatedPersonSchema.extend({
  totalDocuments: z.number().int().positive(), documents: CrmRetainedDocumentSchema.array().min(1),
})).min(1) });

export class CrmSessionLost extends Error {}

export class CrmDownloadIssue extends Error {
  constructor(readonly problem: "identity" | "selection" | "pdf", message: string) {
    super(message);
  }
}

export class CrmSearchMiss extends Error {
  constructor(readonly problem: "not-found" | "ambiguous") {
    super(problem === "not-found" ? "CRM has no active exact-identity document record" : "CRM latest offer is ambiguous");
  }
}
