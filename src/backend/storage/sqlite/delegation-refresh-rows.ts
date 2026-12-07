import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { RunLifecycleCommandAuditRecordSchema, RunLifecycleCommandRecordSchema } from "../../../rules/commands/commands.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";
import { commandFromRow } from "./command-record-row.js";
import { DelegationRefreshRequestSchema } from "./delegation-contracts.js";
import { readRunSettlementRow, runSettlementContext } from "./run-settlement-row.js";

const OutcomeColumnSchema = z.object({ outcome_json: z.string().nullable() });

export function readDelegationRefreshRecords(database: DatabaseSync, runId: string, readCommand: (row: unknown) => unknown) {
  return database.prepare(`SELECT * FROM commands WHERE family='run-lifecycle'
    AND json_extract(request_json,'$.operation')='delegation-refresh'
    AND json_extract(request_json,'$.request.runId')=? ORDER BY id`).all(RunIdSchema.parse(runId)).map(row => {
    const command = RunLifecycleCommandRecordSchema.parse(readCommand(row));
    const { outcome_json: outcome } = OutcomeColumnSchema.parse(row);
    return { command, audit: outcome === null ? undefined : RunLifecycleCommandAuditRecordSchema.parse(JSON.parse(outcome) as unknown) };
  });
}

export function readTerminalReopenEvidence(database: DatabaseSync, runId: string) {
  return readDelegationRefreshRecords(database, runId, row => commandFromRow(row)).map(({ command, audit }) => {
    const request = DelegationRefreshRequestSchema.parse(command.request);
    const settlement = request.phase === "admit" && request.previous.kind === "terminal"
      ? readRunSettlementRow(database, request.runId, request.previous.appliedVersion) : undefined;
    return { request, audit, closed: settlement === undefined ? undefined : runSettlementContext(settlement) };
  });
}
