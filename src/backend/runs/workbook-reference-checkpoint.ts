import { HISTORICAL_WORKBOOK_SCHEMA_HASHES } from "../../models/dashboard/workbooks-historical.js";
import { ReadWorkbookReference } from "../../models/processing/workbooks/read-reference.js";
import type { RunRecord } from "../../models/run/record.js";
import { deriveSchemaHash } from "../../models/validation/schema-bound-value.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { taskImplFingerprint } from "../../workflow-kit/fingerprints.js";
import type { AuthorityRepositories } from "../storage/sqlite/authority-repositories.js";
import { readAttemptOrContinuationCheckpoint } from "../storage/sqlite/run-continuation.js";
import { WorkbookLibraryError } from "../workbooks/workbook-library-error.js";

export function referenceCheckpoint(repositories: AuthorityRepositories, run: RunRecord, retained: boolean,
  { nodeId, contract }: { nodeId: string; contract: Parameters<typeof taskImplFingerprint>[0] }) {
  const checkpoint = readAttemptOrContinuationCheckpoint(repositories, run.envelope, nodeId);
  if (checkpoint === undefined) return undefined;
  const owner = checkpoint.runId === run.envelope.runId ? run : repositories.runs.get(checkpoint.runId);
  const historical = contract === ReadWorkbookReference && checkpoint.output.schemaHash === HISTORICAL_WORKBOOK_SCHEMA_HASHES.readOutput;
  if (owner === undefined || checkpoint.runId !== run.envelope.runId && run.envelope.continuation === undefined
    || canonicalJsonStringify(owner.input.parsed) !== canonicalJsonStringify(run.input.parsed)
    || canonicalJsonStringify(owner.input.workbookReferences) !== canonicalJsonStringify(run.input.workbookReferences)) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  const checkIdentity = () => {
    if (checkpoint.workflowId !== run.envelope.workflow || checkpoint.itemId !== run.envelope.itemId
      || checkpoint.nodeId !== nodeId || checkpoint.attempt > run.envelope.attempt || Number(checkpoint.claimGeneration) > Number(owner.claimGeneration)
      || checkpoint.descriptorVersion !== run.envelope.descriptorVersion
      || checkpoint.contractFingerprint !== run.envelope.contractFingerprint
      || !retained && !historical && checkpoint.implFingerprint !== taskImplFingerprint(contract)
      || !historical && checkpoint.output.schemaHash !== deriveSchemaHash(contract.output, "output")) throw new WorkbookLibraryError("WORKBOOK_STORAGE_CORRUPT");
  };
  checkIdentity();
  return checkpoint;
}
