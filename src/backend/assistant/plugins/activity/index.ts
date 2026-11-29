import { z } from "zod";
import type { createAssistantActivityQuery } from "../../activity.js";
import { referenceSchema, type AssistantPlugin } from "../plugin.js";

const MAX_ROWS = 20;
const parameters = z.strictObject({ offset: z.number().int().nonnegative().nullable() });
const output = z.strictObject({
  day: z.iso.date(),
  total: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
  rows: z.array(z.strictObject({ label: z.string().min(1).max(160), at: z.iso.datetime(), run: referenceSchema("R").nullable() })).max(MAX_ROWS),
});

export function activityPlugin(read: ReturnType<typeof createAssistantActivityQuery>["readForModel"]): AssistantPlugin {
  return { domain: "activity", tools: [{
    kind: "read", tier: "read", name: "list_today_activity",
    description: "List what the assistant did for the operator today in Pacific time, newest first, up to 20 rows per page. Start with a null offset and use nextOffset until it is null. Use each row's label for the action and its run reference only to refer to the run.",
    parameters, output, privacy: [{ path: "rows[].label", origin: "repository-authored" }],
    async invoke(input, context) {
      const offset = parameters.parse(input).offset ?? 0;
      const { day, rows } = read();
      context.assertCurrent();
      const end = offset + MAX_ROWS;
      return output.parse({ day, total: rows.length, nextOffset: end < rows.length ? end : null, rows: rows.slice(offset, end).map(({ label, at, target }) => ({
        label, at, run: target?.kind === "run" ? context.references.issue("R", target.runId, `Run on ${target.day}`, target.runId) : null,
      })) });
    },
  }] };
}
