import { z } from "zod";
import { EidSchema } from "../../../rules/identity/ids.js";
import { ArtifactRefSchema, NamedArtifactFileNameSchema } from "../../artifacts/artifacts.js";

export const CrmDocumentSubjectSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("eid"), value: EidSchema }),
  z.strictObject({ kind: z.literal("email"), value: z.email() }),
]);
export const CrmIdocsReadInputSchema = z.strictObject({
  recordId: z.string().min(1), subject: CrmDocumentSubjectSchema,
  docIndices: z.array(z.number().int().nonnegative()).min(1).optional(),
});
export const CrmDocumentIdentitySchema = z.strictObject({
  recordId: z.string().min(1), eid: EidSchema.nullable(), workEmail: z.email().nullable(), personalEmail: z.email().nullable(),
});
export const CrmIdocsBytesSchema = z.strictObject({
  identity: CrmDocumentIdentitySchema,
  totalDocuments: z.number().int().nonnegative(),
  documents: z.array(z.strictObject({ index: z.number().int().nonnegative(), fileName: NamedArtifactFileNameSchema, bytes: z.instanceof(Uint8Array) })),
}).refine(read => (read.totalDocuments === 0) === (read.documents.length === 0));
export type CrmDocumentSubject = z.infer<typeof CrmDocumentSubjectSchema>;
export type CrmDocumentIdentity = z.infer<typeof CrmDocumentIdentitySchema>;
export type CrmIdocsReadInput = z.infer<typeof CrmIdocsReadInputSchema>;
export type CrmIdocsBytes = z.infer<typeof CrmIdocsBytesSchema>;

export const CrmLocatedPersonSchema = z.strictObject({ subject: CrmDocumentSubjectSchema, identity: CrmDocumentIdentitySchema });
export const CrmDocumentRecordsSchema = z.strictObject({ records: CrmLocatedPersonSchema.array().min(1) });
export const CrmRetainedDocumentSchema = z.strictObject({ index: z.number().int().nonnegative(), fileName: NamedArtifactFileNameSchema, artifact: ArtifactRefSchema });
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

export const CrmDocumentSearchSchema = z.strictObject({
  records: CrmLocatedPersonSchema.array(),
  problems: z.array(z.strictObject({ subject: CrmDocumentSubjectSchema, problem: z.enum(["not-found", "ambiguous", "search", "duplicate", "identity"]) })).min(1).optional(),
}).refine(output => output.records.length > 0 || output.problems !== undefined);

const downloaded = CrmLocatedPersonSchema.extend({
  totalDocuments: z.number().int().positive(), documents: CrmRetainedDocumentSchema.array().min(1),
});
export const CrmDownloadProblemSchema = z.enum(["empty", "download", "identity", "selection", "pdf"]);
const unavailable = CrmLocatedPersonSchema.extend({
  problem: CrmDownloadProblemSchema, documents: CrmRetainedDocumentSchema.array().max(0),
});
export const CrmDownloadedPeopleSchema = z.strictObject({
  people: z.array(z.union([downloaded, unavailable])).min(1), empty: z.literal(true).optional(),
}).refine(batch => (batch.empty === true) === batch.people.every(person => "problem" in person));
