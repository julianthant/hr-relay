import type { RunRecordService } from "../lifecycle/run-record-service.js";
import type { RunRecord } from "../../../models/run/record.js";
import { ProjectionDegradedError } from "../commands/refusals.js";

const CANONICAL_RUN_TURN_PAGE = 25;

export type YieldTurn = () => Promise<void>;
type RunListReader = Pick<RunRecordService, "list">;
type ListedRunPage = Extract<ReturnType<RunListReader["list"]>, { state: "listed" }>;
type RunListRows = readonly RunRecord[] | undefined;

export function listCanonicalRuns(
  reader: RunListReader,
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

export function listCanonicalRunsInTurns(
  reader: RunListReader,
  turn: YieldTurn,
): RunListRows | Promise<RunListRows> {
  const first = reader.list({ disposition: "live", limit: CANONICAL_RUN_TURN_PAGE });
  if (first.state === "refused") return undefined;
  return first.cursor === undefined ? first.rows : listRemainingCanonicalRuns(reader, turn, first);
}

async function listRemainingCanonicalRuns(reader: RunListReader, turn: YieldTurn, first: ListedRunPage): Promise<RunListRows> {
  const rows = [...first.rows];
  let cursor = first.cursor;
  while (cursor !== undefined) {
    await turn();
    const page = reader.list({ disposition: "live", limit: CANONICAL_RUN_TURN_PAGE, cursor });
    if (page.state === "refused") return undefined;
    rows.push(...page.rows);
    cursor = page.cursor;
  }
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
