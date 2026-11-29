import { z } from "zod";
import type { createAssistantActivityQuery } from "../../activity.js";
import { referenceSchema, type AssistantPlugin } from "../plugin.js";

const MAX_ROWS = 20;
const parameters = z.strictObject({}).meta({ required: [] });
const output = z.strictObject({
  day: z.iso.date(),
  total: z.number().int().nonnegative(),
  rows: z.array(z.strictObject({ label: z.string().min(1).max(160), at: z.iso.datetime(), run: referenceSchema("R").nullable() })).max(MAX_ROWS),
});

export function activityPlugin(read: ReturnType<typeof createAssistantActivityQuery>["readForModel"]): AssistantPlugin {
  return { domain: "activity", tools: [{
    kind: "read", tier: "read", name: "list_today_activity",
    description: "List what the assistant did for the operator today in Pacific time. Returns the total and up to 20 newest Activity rows with labels, times and opaque run references.",
    parameters, output, privacy: [{ path: "rows[].label", origin: "repository-authored" }],
    async invoke(input, context) {
      parameters.parse(input);
      const { day, rows } = read();
      context.assertCurrent();
      return output.parse({ day, total: rows.length, rows: rows.slice(0, MAX_ROWS).map(({ label, at, target }) => ({
        label, at, run: target?.kind === "run" ? context.references.issue("R", target.runId, label, target.runId) : null,
      })) });
    },
  }] };
}
