import { randomUUID } from "node:crypto";
import { buildRunResult } from "../../../../src/backend/runs/lifecycle/run-result.js";
import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { RunCheckpointRecordSchema } from "../../../../src/models/workflow/checkpoint.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import { personLookupDescriptor } from "../../helpers/registered-workflows.js";
import { EXIT_TERMINAL_AT } from "../receipt-run-fixtures.js";
import { EXIT_RUN_ID, seedExitRunClaims, storeExitRunCheckpoints } from "../receipt-run-person-lookup.js";
import { testRunService, testWorkerPorts } from "../run-lifecycle-fixtures.js";

export const TERMINAL_CHAIN_NODE = "active-status";

export function seedFinishedRunTerminalChain(database: AuthorityDatabase, path: string) {
  const clock = manualClock(new Date(EXIT_TERMINAL_AT));
  testWorkerPorts(database, clock, { path, descriptor: personLookupDescriptor, poolIndex: 1 });
  const { run, claim } = seedExitRunClaims(database, false);
  const { identityCheckpoints, activeStatus } = storeExitRunCheckpoints(database, claim.claimGeneration);
  const built = buildRunResult(personLookupDescriptor, run, [
    ...identityCheckpoints.map(value => ({ state: "resolved" as const, nodeId: RunCheckpointRecordSchema.parse(value).nodeId, checkpoint: value })),
    { state: "not-run", nodeId: "matching", reason: "condition-false" },
    { state: "not-run", nodeId: "crm-results", reason: "condition-false" },
    { state: "resolved", nodeId: TERMINAL_CHAIN_NODE, checkpoint: activeStatus },
    { state: "not-run", nodeId: "crm-dates", reason: "condition-false" },
  ], { clock });
  const commandId = randomUUID();
  const { record } = built;
  const outcome = testRunService(database, clock).terminalize({ kind: "success", commandId, terminal: {
    result: record,
    authorization: { kind: "done", runId: record.runId, workflowId: record.workflowId, attempt: record.attempt,
      descriptorVersion: record.descriptorVersion, contractFingerprint: record.contractFingerprint, expectedVersion: run.version,
      claim, authorizedAt: EXIT_TERMINAL_AT, resultDigest: record.resultDigest },
  } }, personLookupDescriptor, built.authorization);
  if (outcome.state !== "applied") throw new Error(`finished run fixture did not terminalize: ${outcome.state}`);
  return { runId: EXIT_RUN_ID, commandId, nodeId: TERMINAL_CHAIN_NODE };
}
