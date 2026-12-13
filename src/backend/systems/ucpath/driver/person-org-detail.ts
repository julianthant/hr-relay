import type { Locator } from "playwright";
import { z } from "zod";
import { EidSchema } from "../../../../rules/identity/ids.js";
import type { PersonOrgDetailRecipe } from "./ui-person-org-detail.js";
import { EmploymentInstancesExpansionSchema } from "../../../../models/ui/ucpath-job-summary.js";

const EmploymentInstanceSchema = z.strictObject({
  cells: z.array(z.array(z.string())).min(1),
  dates: z.strictObject({ startDate: z.string(), terminationDate: z.string(), terminationReason: z.string() }),
});

export const PersonOrgDetailSchema = z.strictObject({
  observedEid: EidSchema,
  displayedName: z.string().min(1),
  instances: z.tuple([EmploymentInstanceSchema], EmploymentInstanceSchema),
  employmentInstances: EmploymentInstancesExpansionSchema,
});
export type PersonOrgDetail = z.infer<typeof PersonOrgDetailSchema>;

export async function readPersonOrgEmploymentInstances(
  assertCurrent: () => void,
  grid: Locator,
  recipe: PersonOrgDetailRecipe,
) {
  const { employmentInstance, employmentDateIds } = recipe;
  const rows = await grid
    .evaluateAll((grids, { employmentInstance, employmentDateIds }) => {
      const instances = [];
      for (const grid of grids) {
        const cells = Array.from(grid.querySelectorAll<HTMLTableRowElement>("tr"), row =>
          Array.from(row.cells, cell => cell.textContent?.trim() ?? ""));
        const instance = grid.closest(employmentInstance);
        if (instance === null) throw new Error("Person Org assignment grid has no enclosing employment instance");
        const dates = { startDate: "", terminationDate: "", terminationReason: "" };
        for (const field of ["startDate", "terminationDate", "terminationReason"] as const) {
          const [value, ...duplicates] = Array.from(instance.querySelectorAll(`[id^="${employmentDateIds[field]}"]`));
          const text = value?.textContent?.trim();
          if (text === undefined || duplicates.length !== 0) {
            throw new Error(`Person Org employment instance requires exactly one ${field} field`);
          }
          dates[field] = text === "Active" ? "" : text;
        }
        instances.push({ cells, dates });
      }
      return instances;
    }, { employmentInstance, employmentDateIds });
  assertCurrent();
  return rows;
}
