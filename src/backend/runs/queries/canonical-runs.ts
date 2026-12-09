import type { RunRecordService } from "../lifecycle/run-record-service.js";
import type { RunRecord } from "../../../models/run/record.js";
import { ProjectionDegradedError } from "../commands/refusals.js";

const CANONICAL_RUN_TURN_PAGE = 100;

export type YieldTurn = () => Promise<void>;

export function listCanonicalRuns(
  reader: Pick<RunRecordService, "list">,
  disposition: "live",
): readonly RunRecord[] {
  const rows: RunRecord[] = [];
  let cursor: Parameters<RunRecordService["list"]>[0]["cursor"];
  do {
    const page = reader.list({ disposition, limit: 1000, ...(cursor === undefined ? {} : { cursor }) });
    if (page.state === "refused") throw new ProjectionDegradedError("canonical run list refused: cursor-stale");
    rows.push(...page.rows);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return rows;
}

export async function listCanonicalRunsInTurns(
  reader: Pick<RunRecordService, "list">,
  turn: YieldTurn,
): Promise<readonly RunRecord[] | undefined> {
  const rows: RunRecord[] = [];
  let cursor: Parameters<RunRecordService["list"]>[0]["cursor"];
  do {
    if (cursor !== undefined) await turn();
    const page = reader.list({ disposition: "live", limit: CANONICAL_RUN_TURN_PAGE, ...(cursor === undefined ? {} : { cursor }) });
    if (page.state === "refused") return undefined;
    rows.push(...page.rows);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return rows;
}

export function canonicalRunChildren(rows: readonly RunRecord[]): ReadonlyMap<string, readonly RunRecord[]> {
  const children = new Map<string, RunRecord[]>();
  for (const row of rows) {
    const parent = row.envelope.parent?.runId;
    if (parent === undefined) continue;
    const siblings = children.get(parent) ?? [];
    siblings.push(row);
    children.set(parent, siblings);
  }
  return children;
}
