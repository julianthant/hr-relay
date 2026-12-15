import { z } from "zod";
import { FingerprintSchema, IsoInstantSchema, WorkflowIdSchema } from "../../rules/identity/ids.js";
import { IntakeSessionSchema } from "./session.js";
import { IntakePlanManifestSchema } from "./manifest.js";

export const ImportedArtifactSchema = z.strictObject({
  format: z.literal(1),
  importId: z.uuid(),
  sessionId: z.uuid().nullable(),
  manifestId: z.uuid().nullable(),
  workflow: WorkflowIdSchema,
  sourceSha256: FingerprintSchema,
  preparationJson: z.string().nullable(),
  submittedJson: z.string().nullable(),
  createdAt: IsoInstantSchema,
}).superRefine((record, context) => {
  try { validateImportedArtifact(record); }
  catch { context.addIssue({ code: "custom", message: "imported-artifact-linkage-invalid" }); }
});
export type ImportedArtifact = z.infer<typeof ImportedArtifactSchema>;

function importIdentity(session: z.infer<typeof IntakeSessionSchema> | null, manifest: z.infer<typeof IntakePlanManifestSchema> | null) {
  const sessionId = session?.intakeSessionId ?? null;
  return {
    importId: sessionId ?? manifest?.manifestId,
    sessionId,
    manifestId: manifest?.manifestId ?? session?.reservedManifestId ?? null,
    workflow: session?.workflow ?? manifest?.workflow,
    sourceSha256: session?.artifact.sha256 ?? manifest?.source.sha256,
  };
}

function validateImportedArtifact(record: ImportedArtifact): void {
  const session = record.preparationJson === null ? null : IntakeSessionSchema.parse(JSON.parse(record.preparationJson));
  const manifest = record.submittedJson === null ? null : IntakePlanManifestSchema.parse(JSON.parse(record.submittedJson));
  if (session === null && manifest === null) throw new Error("empty import");
  const identity = importIdentity(session, manifest);
  checkIdentity(record, identity);
  if (session !== null && manifest !== null && (session.workflow !== manifest.workflow
    || session.artifact.sha256 !== manifest.source.sha256
    || session.artifact.id !== manifest.source.artifactId
    || (session.reservedManifestId ?? session.intakeManifestId) !== manifest.manifestId)) throw new Error("conflicting import halves");
  if (session?.state === "enqueued" && manifest === null) throw new Error("missing submitted manifest");
}

function checkIdentity(record: ImportedArtifact, identity: ReturnType<typeof importIdentity>): void {
  if (record.sessionId !== identity.sessionId || record.manifestId !== identity.manifestId
    || record.importId !== identity.importId || record.workflow !== identity.workflow
    || record.sourceSha256 !== identity.sourceSha256) throw new Error("identity mismatch");
}

export function importedArtifact(preparationJson: string | null, submittedJson: string | null): ImportedArtifact {
  const session = preparationJson === null ? null : IntakeSessionSchema.parse(JSON.parse(preparationJson));
  const manifest = submittedJson === null ? null : IntakePlanManifestSchema.parse(JSON.parse(submittedJson));
  return ImportedArtifactSchema.parse({ format: 1,
    ...importIdentity(session, manifest),
    preparationJson, submittedJson, createdAt: session?.createdAt ?? manifest?.createdAt,
  });
}
