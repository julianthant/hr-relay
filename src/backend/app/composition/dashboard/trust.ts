import {
  READABLE_WORKFLOW_MODULES,
} from "../../registries/workflow-registry.js";
import { STEP_PROOF_DESCRIPTORS } from "../../registries/step-proof-modules.js";

import { RunRecordService } from "../../../runs/lifecycle/run-record-service.js";

import {
  AuthorityDatabase,
} from "../../../storage/sqlite/authority-database.js";
import { registeredRunReader } from "../../../runs/queries/stored-run-read.js";
import { createServerVerifiedArtifactReader } from "../../../storage/artifacts/server-verified-artifact-reader.js";

import { createReceiptService, type ReceiptService } from "../../../runs/trust/receipt-service.js";
import { explainReleaseLookupFrom } from "../explain-compose.js";

/** Only native authority can derive a receipt. Imported history can serve its retained receipt. */
export function resolveDashboardRunReceipt(database: AuthorityDatabase, history: AuthorityDatabase, trust: Pick<ReceiptService, "ensureReceipt">, runId: string) {
  if (history === database || database.authority.runs.get(runId) !== undefined) return trust.ensureReceipt(runId);
  return history.withAuthorityReadSnapshot(() => history.authority.evidenceReceipts.findByRun(runId));
}

export function createTrustReadDependencies(input: { database: AuthorityDatabase; artifactReader: ReturnType<typeof createServerVerifiedArtifactReader>; reader: Pick<RunRecordService, "read" | "list"> }) {
  const { database, artifactReader, reader } = input;
  return {
    trust: createReceiptService({ database, descriptors: [...READABLE_WORKFLOW_MODULES.map(module => module.descriptor), ...STEP_PROOF_DESCRIPTORS], runReader: reader }),
    captures: { runReader: reader, authority: database.authority.diagnosticBundles, artifactReader },
    routes: {
      diagnosticBundles: { runReader: registeredRunReader(reader, id => READABLE_WORKFLOW_MODULES.find(module => module.descriptor.id === id)),
        authority: database.authority.diagnosticBundles, artifactReader },
      explainReleaseLookup: (runId: string) => explainReleaseLookupFrom(database, runId),
    },
  };
}

export { readGateParks } from "./notifications.js";
