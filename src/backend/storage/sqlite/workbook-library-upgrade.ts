import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { parseCurrentRunWorkbookReference } from "../../../models/dashboard/workbooks.js";
import { RunStateSchema } from "../../../models/run/record.js";
import { SchemaBoundCanonicalValueSchema } from "../../../models/validation/schema-bound-value.js";
import { RunIdSchema } from "../../../rules/identity/ids.js";

const ActiveReferenceRow = z.strictObject({ id: RunIdSchema, state: RunStateSchema.exclude(["terminal"]), bound: z.string() });

export function assertNoActiveHistoricalWorkbookReferences(database: DatabaseSync): void {
  const active = database.prepare(`SELECT run.id, run.state, reference.value AS bound
    FROM runs run, json_each(run.lifecycle_json,'$.input.workbookReferences') reference
    WHERE run.state<>'terminal' ORDER BY run.id`);
  const blockers = new Set<string>();
  for (const row of active.iterate()) {
    const { id, state, bound } = ActiveReferenceRow.parse(row);
    const reference = SchemaBoundCanonicalValueSchema.parse(JSON.parse(bound));
    if (parseCurrentRunWorkbookReference(reference) === undefined) blockers.add(`${id} (${state})`);
  }
  if (blockers.size > 0) {
    throw new Error(`workbook-no-versions-active-historical-reference: ${[...blockers].join(", ")}. Settle these runs in the dashboard before upgrading.`);
  }
}
