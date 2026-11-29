import { z } from "zod";
import type { WorkbookLibraryService } from "../../../workbooks/workbook-library-service.js";
import { AssistantActivityCountsSchema, type createAssistantActivityQuery } from "../../activity.js";
import { referenceSchema, type AssistantPlugin } from "../plugin.js";

const MAX_ROWS = 20;
const LAST_OFFSET = MAX_ROWS * 2;
const parameters = z.strictObject({ offset: z.literal([MAX_ROWS, LAST_OFFSET]).nullable() });
export const AssistantActivityToolOutputSchema = z.strictObject({
  day: z.iso.date(),
  total: z.number().int().nonnegative(),
  counts: AssistantActivityCountsSchema.nullable(),
  nextOffset: z.number().int().nonnegative().nullable(),
  rows: z.array(z.strictObject({ label: z.string().min(1).max(160), at: z.iso.datetime(),
    run: referenceSchema("R").nullable(), sheet: referenceSchema("S").optional() })).max(MAX_ROWS),
});

export function activityPlugin(read: ReturnType<typeof createAssistantActivityQuery>["readForModel"], catalog: WorkbookLibraryService["catalog"]): AssistantPlugin {
  return { domain: "activity", tools: [{
    kind: "read", tier: "read", name: "list_today_activity",
    description: "Summarize today's Pacific-time Activity. Send null for full-day counts and newest rows. For more detail, follow nextOffset at most twice, then answer from counts and available rows. Use run or sheet references.",
    parameters, output: AssistantActivityToolOutputSchema, privacy: [{ path: "rows[].label", origin: "repository-authored" }],
    async invoke(input, context) {
      const offset = parameters.parse(input).offset ?? 0;
      const { day, rows } = read();
      const end = offset + MAX_ROWS;
      const page = rows.slice(offset, end);
      const workbookNames = new Map(page.some(row => row.target?.kind === "workbook")
        ? catalog().filter(entry => !entry.state.removed).map(entry => [entry.libraryId, entry.name] as const)
        : []);
      context.assertCurrent();
      const counts = new Map<string, { action: typeof rows[number]["action"]; status: typeof rows[number]["status"]; count: number }>();
      if (offset === 0) for (const { action, status } of rows) {
        const key = `${action}:${status}`;
        const entry = counts.get(key);
        if (entry === undefined) counts.set(key, { action, status, count: 1 });
        else entry.count++;
      }
      return AssistantActivityToolOutputSchema.parse({ day, total: rows.length, counts: offset === 0 ? [...counts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value) : null,
        nextOffset: end < rows.length && offset < LAST_OFFSET ? end : null, rows: page.map(({ label, at, target }) => {
        const workbookName = target?.kind === "workbook" ? workbookNames.get(target.libraryId) : undefined;
        return { label, at, run: target?.kind === "run" ? context.references.issue("R", target.runId, `Run on ${target.day}`, target.runId) : null,
          ...(target?.kind === "workbook" && workbookName !== undefined ? { sheet: context.references.issue("S", target.libraryId, workbookName) } : {}) };
      }) });
    },
  }] };
}
