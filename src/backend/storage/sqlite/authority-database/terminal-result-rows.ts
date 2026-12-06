import type { DatabaseSync } from "node:sqlite";
import type { RunRecord } from "../../../../models/run/record.js";
import type { RunResultRecord } from "../../../../models/run/result.js";
import type { FailureRecord } from "../../../../models/trust/failure.js";
import { sqliteChanges } from "../authority-connection.js";
import { initialFailureColumns } from "../native-record-row.js";
import { runSettlementColumns } from "../run-settlement-row.js";

export type TerminalResultWriter = Readonly<{
  prepare: DatabaseSync["prepare"];
  write<T>(table: "run_failures" | "run_results", work: () => Readonly<{ result: T; changes: number }>): T;
}>;

export function insertFailure(connection: TerminalResultWriter, record: FailureRecord): void {
  const columns = initialFailureColumns(record);
  connection.write("run_failures", () => {
    const result = connection.prepare(`
        INSERT INTO run_failures (id, run_id, fingerprint, code, resolution_json, resolution_version, payload_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(...Object.values(columns));
    return { result: undefined, changes: sqliteChanges(result.changes) };
  });
}

export function insertRunResult(connection: TerminalResultWriter, record: RunResultRecord, terminal: RunRecord): void {
  const columns = runSettlementColumns(terminal, record);
  connection.write("run_results", () => {
    const result = connection.prepare(`INSERT INTO run_results (${Object.keys(columns).join(",")})
        VALUES (${Object.keys(columns).map(() => "?").join(",")})`).run(...Object.values(columns));
    return { result: undefined, changes: sqliteChanges(result.changes) };
  });
}
