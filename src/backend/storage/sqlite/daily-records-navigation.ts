import { z } from "zod";
import { PositiveIntSchema, WorkflowIdSchema } from "../../../rules/identity/ids.js";
import { readMonthCounts, seekDay, type IndexedDayReads } from "./run-summaries.js";

type NavigationConnection = IndexedDayReads & {
  authorityReadSnapshot<T>(read: () => T): T;
  validateSources(): void;
};

type BatchEdge = Readonly<{ owner: string; member: string; edge: string; group: string }>;
const RunCount = z.strictObject({ workflowId: WorkflowIdSchema, day: z.iso.date(), records: PositiveIntSchema });

export function readDailyRecordsNavigation(connection: NavigationConnection, { month, today, edges }:
  { month: string; today: string; edges: readonly BatchEdge[] }) {
  return connection.authorityReadSnapshot(() => {
    connection.validateSources();
    const counts = readMonthCounts(connection, { kind: "daily-records", month, today, edges }).map(row => RunCount.parse(row));
    const firstDay = seekDay(connection, { today, rootsOnly: false, order: "ASC" });
    const lastDay = seekDay(connection, { today, rootsOnly: false, order: "DESC" });
    return { counts, coverage: { firstDay, lastDay } };
  });
}
