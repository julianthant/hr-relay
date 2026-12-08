import { z } from "zod";
import { StoredArtifactKindSchema } from "../../../models/storage/storage-vocabulary.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { extractedArtifactFromRow } from "./extracted-artifact-row.js";
import { generatedArtifactFromRow } from "./generated-artifacts.js";
import { importedArtifactFromRow } from "./imported-artifacts.js";

export function validateStoredArtifactRow(raw: Record<string, unknown>, schemaVersion: number): void {
  const { kind } = z.object({ kind: StoredArtifactKindSchema }).parse(raw);
  if (kind === "imported") importedArtifactFromRow(raw);
  else if (kind === "generated") generatedArtifactFromRow(raw);
  else if (schemaVersion < 12) {
    const row = z.object({ id: z.string(), payload_json: z.string() }).parse(raw);
    const extraction: unknown = JSON.parse(row.payload_json);
    extractedArtifactFromRow({ ...raw, payload_json: canonicalJsonStringify({ binding: "unbound-source",
      extractionId: row.id, extraction }) });
  } else extractedArtifactFromRow(raw);
}
