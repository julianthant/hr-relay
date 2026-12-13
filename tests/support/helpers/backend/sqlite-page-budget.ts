import { addCount, emptyCounts, expectStatement } from "./sqlite-read-counts.js";
import { statementKeys as sql } from "./sqlite-statement-keys.js";

export function pageBudget(pages: number, rows: number, refreshed = false) {
  const b = emptyCounts();
  if (!pages) return b;
  if (!refreshed) {
    expectStatement(b, "SELECT * FROM run_failures WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id",
      { run_failures: 9, json_each: 1 }, [1, pages]);
    addCount(b.json, "resolution_json", rows);
  } else {
    expectStatement(b, "SELECT * FROM run_results WHERE run_id=? AND settlement_version=?", { run_results: 11 });
    addCount(b.json, "terminal_run_json");
    addCount(b.parse, "run_id,settlement_version,terminal_run_json");
  }
  expectStatement(b, sql.receipts, { run_receipts: 13, run_results: 14, runs: 13, json_each: 1 }, [1, pages]);
  expectStatement(b, "SELECT 1 FROM run_results WHERE run_id=? AND settlement_version<? LIMIT 1", { run_results: 2 }, rows);
  addCount(b.json, "payload_json", refreshed ? rows : 2 * rows);
  addCount(b.parse, "native", refreshed ? rows : 2 * rows);
  addCount(b.parse, "settlement_version", rows);
  return b;
}
