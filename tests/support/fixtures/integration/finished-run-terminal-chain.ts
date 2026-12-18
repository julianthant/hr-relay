import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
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

export function damageTerminalChainCheckpoint(path: string, runId: string) {
  const reader = new DatabaseSync(path, { readOnly: true });
  let payload: string;
  try {
    payload = z.object({ payload_json: z.string() })
      .parse(reader.prepare("SELECT payload_json FROM run_checkpoints WHERE run_id=? AND node_id=?").get(runId, TERMINAL_CHAIN_NODE)).payload_json;
  } finally { reader.close(); }
  const bytes = readFileSync(path), needle = Buffer.from(payload), nested = Buffer.from('"checkpoint":'), hashKey = Buffer.from('"schemaHash":"');
  let flipped = 0;
  for (let at = bytes.indexOf(needle); at >= 0; at = bytes.indexOf(needle, at + 1)) {
    if (bytes.subarray(at - nested.length, at).equals(nested)) continue;
    const hash = bytes.indexOf(hashKey, at) + hashKey.length;
    if (hash < hashKey.length || hash >= at + needle.length) throw new Error("terminal chain checkpoint schema hash not found");
    bytes[hash] = bytes[hash] === 48 ? 49 : 48;
    flipped += 1;
  }
  if (flipped === 0) throw new Error("terminal chain checkpoint not found in the database file");
  writeFileSync(path, bytes);
}
