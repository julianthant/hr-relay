import type { z } from "zod";
import { NodeIdSchema, taskId, TaskIdSchema } from "../../../rules/identity/ids.js";
import { defineTaskContract } from "../../task/task-contract.js";
import type { SavedRecordIdentity } from "../../task/write-safety.js";
import {
  ONBASE_EXAMPLE_PROOF, ONBASE_IMPORT_ERROR_CODES, ONBASE_IMPORT_SUBJECT, OnbaseImportOutputSchema,
  OnbaseSavedDocumentSchema, OnbaseTargetSchema, onbaseImportKey, onbaseImportKeyPrefix, type OnbaseSavedDocument, type OnbaseTarget,
} from "./import-document.js";

export const OnbaseCommitImport = defineTaskContract({
  id: taskId("onbase/upload-import"), title: "Import Emergency Contact once", effect: "commit", launch: { state: "live" }, input: OnbaseTargetSchema, output: OnbaseImportOutputSchema,
  errorCodes: ONBASE_IMPORT_ERROR_CODES, subject: ONBASE_IMPORT_SUBJECT, scenarios: ["onbase/committed", "onbase/unknown"],
  writeSafety: {
    savedRecovery: { membership: "complete-and-stable",
      identify: ({ ucpathId, documentId }: OnbaseSavedDocument): SavedRecordIdentity => ["onbase", "import", ucpathId, documentId],
      competingWrite: {
        sourceNode: NodeIdSchema.parse("source-page"),
        businessKeyPrefix: ({ ucpathId }: OnbaseSavedDocument) => onbaseImportKeyPrefix(ucpathId),
        matches: (target: OnbaseTarget, proof: OnbaseSavedDocument) => target.ucpathId === proof.ucpathId && target.pageSha256 === proof.pageSha256,
        missingSource: "Relay could not identify the PDF page of another unresolved OnBase import.",
        conflict: "Another unresolved OnBase import matches this employee and PDF page.",
      },
    },
    completion: { kind: "upload-verify", verify: { taskId: TaskIdSchema.parse("onbase/verify-import"), effect: "read" }, proofSchema: OnbaseSavedDocumentSchema,
      proofFromOutput: (output: z.output<typeof OnbaseImportOutputSchema>) => output.savedDocument,
      proofFromPresentProbe: ({ proof }: { proof: OnbaseSavedDocument }) => proof, outputFromProof: (proof: OnbaseSavedDocument) => ({ savedDocument: proof }) },
    idempotency: { key: onbaseImportKey, probe: { taskId: TaskIdSchema.parse("onbase/match-import"), effect: "read" },
      recoveryAbsence: { kind: "operator-only", reason: "OnBase indexing propagation has no verified negative-settlement interval; UNKNOWN cannot authorize another Import." } },
  }, example: { savedDocument: ONBASE_EXAMPLE_PROOF },
});
