import type { FrameLocator, Locator } from "playwright";
import { z } from "zod";
import { EidSchema } from "../../../../rules/identity/ids.js";
import type { PersonOrgDetailRecipe } from "./ui-person-org-detail.js";

const EmploymentInstanceSchema = z.strictObject({
  // Keep raw cells until assignment validation; identity checks need neither department nor job description.
  cells: z.array(z.array(z.string())).min(1),
  dates: z.strictObject({ startDate: z.string(), terminationDate: z.string(), terminationReason: z.string() }),
});

export const PersonOrgDetailSchema = z.strictObject({
  observedEid: EidSchema,
  displayedName: z.string().min(1),
  instances: z.tuple([EmploymentInstanceSchema], EmploymentInstanceSchema),
  employmentInstances: z.enum(["already-complete", "expanded"]),
});
export type PersonOrgDetail = z.infer<typeof PersonOrgDetailSchema>;

async function readFirstInstanceField(assertCurrent: () => void, frame: FrameLocator, idPrefix: string, timeout: number): Promise<string> {
  const locator = frame.locator(`[id="${idPrefix}0"]`);
  assertCurrent();
  await locator.waitFor({ state: "attached", timeout });
  assertCurrent();
  const text = await locator.textContent();
  if (text === null) throw new Error("Person Org required field rendered without text");
  assertCurrent();
  return text.trim() === "Active" ? "" : text.trim();
}

export async function readPersonOrgEmploymentInstances(
  assertCurrent: () => void,
  grid: Locator,
  frame: FrameLocator,
  recipe: PersonOrgDetailRecipe,
  timeout: number,
  retainAssignments?: true,
) {
  const { employmentInstance, employmentDateIds } = recipe;
  const rows = await grid
    .evaluateAll((grids, { employmentInstance, employmentDateIds, retainAssignments }) => grids.map(grid => {
      const cells = Array.from(grid.querySelectorAll<HTMLTableRowElement>("tr"), row =>
        Array.from(row.cells, cell => cell.textContent?.trim() ?? ""));
      if (!retainAssignments) return { cells };
      const instance = grid.closest(employmentInstance);
      if (instance === null) throw new Error("Person Org assignment grid has no enclosing employment instance");
      const readDate = (field: keyof typeof employmentDateIds) => {
        const [value, ...duplicates] = Array.from(instance.querySelectorAll(`[id^="${employmentDateIds[field]}"]`));
        const text = value?.textContent?.trim();
        if (text === undefined || duplicates.length !== 0) {
          throw new Error(`Person Org employment instance requires exactly one ${field} field`);
        }
        return text === "Active" ? "" : text;
      };
      return { cells, dates: {
        startDate: readDate("startDate"), terminationDate: readDate("terminationDate"), terminationReason: readDate("terminationReason"),
      } };
    }), { employmentInstance, employmentDateIds, retainAssignments });
  assertCurrent();
  return retainAssignments ? rows : [{
    cells: rows.flatMap(row => row.cells),
    dates: {
      startDate: await readFirstInstanceField(assertCurrent, frame, employmentDateIds.startDate, timeout),
      terminationDate: await readFirstInstanceField(assertCurrent, frame, employmentDateIds.terminationDate, timeout),
      terminationReason: await readFirstInstanceField(assertCurrent, frame, employmentDateIds.terminationReason, timeout),
    },
  }];
}
