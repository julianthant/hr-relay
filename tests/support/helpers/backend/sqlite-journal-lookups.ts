import type { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import assert from "node:assert/strict";
import { lifecycleCommandId } from "../../../../src/rules/identity/identifiers.js";
import type { observeHydration } from "./sqlite-read-audit.js";

export function unseekedTableReads(plan: readonly string[]): string[] {
  return plan.filter(line => {
    const table = /^(?:SCAN|SEARCH) (?:(?:main|history)\.)?(commands|run_references)\b/u.exec(line)?.[1];
    if (!table) return false;
    const readsResult = line === `SCAN ${table}` || line.startsWith(`SEARCH ${table} USING AUTOMATIC `);
    if (readsResult && plan.includes(`CO-ROUTINE ${table}`) &&
      ["main", "history"].every(schema => plan.some(step => step.startsWith(`SEARCH ${schema}.${table} `)))) return false;
    return !/^SEARCH .*\([^)]*(?:\bid|run_id|row_key|<expr>)=\?/u.test(line);
  });
}

type Candidates = { rows: Record<string, unknown>[]; sql: string; key: string };
type Observation = {
  candidates: Record<string, unknown>[];
  projections: string[];
  hydration: ReturnType<typeof observeHydration>;
  parse: (text: string) => unknown;
};

export function recordCandidates({ rows, sql, key }: Candidates, { candidates, projections, hydration, parse }: Observation) {
  const unique = new Set<string>();
  for (const row of rows) {
    assert.ok(typeof row.lookup_json === "string" && typeof row.id === "string");
    assert.ok(!unique.has(row.id), "each candidate is decoded once per key");
    unique.add(row.id);
    hydration.auditIds.add(row.id);
    candidates.push(row);
    projections.push(row.lookup_json);
    const fields = sql.includes("json_array(id)") ? ["manifestId"] : ["targetId", "requestRunId", "resultRunId", "continuationOwnerRunId"];
    const lookup: unknown = parse(row.lookup_json);
    assert.ok(lookup && typeof lookup === "object" && fields.some(field => Reflect.get(lookup, field) === key),
      "a nested reference alone must not reach the lifecycle decoder");
    if (Reflect.get(lookup, "operation") === "delegation-retry") {
      const pause = lifecycleCommandId("delegation-manual-pause", row.id);
      hydration.pauseIds.add(pause);
      hydration.auditIds.add(pause);
    }
  }
}

type LookupRun = Readonly<{ envelope: { runId: string }; version: number; claimGeneration: number }>;

export function lookupRead(journal: AuthorityDatabase["authority"]["lifecycleJournal"], runs: readonly LookupRun[], manifests: readonly { manifestId: string }[], retryIds: readonly string[]) {
  return {
    runs: runs.map(run => {
      const id = run.envelope.runId;
      return {
        resume: journal.findRunResume(id, run.version), continuation: journal.findContinuationIssue(id),
        origin: journal.findRunOrigin(id), gate: journal.findGatePark(id, "unmatched-gate", run.version),
        cancellation: journal.findCancellation(id), refreshes: journal.listDelegationRefreshes(id),
        invocations: journal.listDelegationInvocations(id), admissions: journal.listDelegationAdmissions(id, run.claimGeneration),
        owner: journal.findDelegationOwner(id, run.claimGeneration, run.version),
        parentHolds: retryIds.map(commandId => journal.findDelegationParentHold(id, commandId, run.version)),
      };
    }),
    invocations: manifests.map(manifest => journal.findDelegationInvocation(manifest.manifestId)),
  };
}
