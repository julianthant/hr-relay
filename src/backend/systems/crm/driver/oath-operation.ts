import type { Locator, Page } from "playwright";
import { matchesExactPersonName } from "../../../../rules/matching/name-match.js";
import { witnessTransition } from "../../../../rules/ucpath/oath-signature.js";
import { CrmOathWitnessSchema } from "../../../../models/systems/crm/read-oath-witness.js";
import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { CRM_ONBOARDING_HISTORY_ROWS } from "../../../../models/ui/crm-onboarding.js";
import { CRM_UI_REGISTRY } from "./registry-data.js";
import { parseCrmDateOnly, type ExactCrmOnboardingRecord } from "./onboarding-page.js";

const HISTORY_HEADER = ["Date", "Created By", "Field", "Old Value", "New Value"];

async function readHistoryRows(assertCurrent: () => void, rows: Locator, innerRows: Locator) {
  const values: string[][] = [];
  const count = await rows.count();
  if (count > 1000) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  let header = false;
  for (let index = 0; index < count; index += 1) {
    assertCurrent();
    const row = rows.nth(index);
    if (!await row.isVisible()) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
    const cells = (await row.locator(":scope > td, :scope > th").allInnerTexts()).map(value => value.trim());
    const td = await row.locator(":scope > td").count();
    const th = await row.locator(":scope > th").count();
    if (td === 1 && th === 0 && await row.locator(":scope > td table.detailList").count() === 1) continue;
    if (!header) {
      if (cells.length !== HISTORY_HEADER.length || !HISTORY_HEADER.every((label, position) => label === cells[position]))
        throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
      header = true;
      continue;
    }
    if (cells.length !== 5 || td !== 5 || th !== 0) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
    values.push(cells);
  }
  if (!header || values.length + 1 !== await innerRows.count()) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  return values;
}

export async function readOathWitnessOnRecord(assertCurrent: () => void, page: Page,
  record: ExactCrmOnboardingRecord, expectedName?: string) {
  const displayedName = `${record.lastName}, ${record.firstName}`;
  if (expectedName !== undefined && !matchesExactPersonName(displayedName, expectedName)) throw new OathRefusalError("OATH_IDENTITY_MISMATCH");
  if (record.firstDayOfService.trim() === "") throw new OathRefusalError("OATH_EMPLOYMENT_UNPROVED");
  const employmentDate = parseCrmDateOnly(record.firstDayOfService, "First Day of Service");
  const url = new URL("/hr/ONB_ShowOnboardingHistory", record.recordUrl);
  url.searchParams.set("id", record.recordId);
  assertCurrent();
  await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 30_000 });
  assertCurrent();
  if (page.url() !== url.href) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  const recipe = CRM_UI_REGISTRY.elements.find(element => element.id === CRM_ONBOARDING_HISTORY_ROWS)?.locator;
  if (recipe?.kind !== "css") throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  const rows = page.locator(recipe.selector);
  await rows.first().waitFor({ state: "visible", timeout: 30_000 });
  const table = page.locator("table.detailList:not(:has(table.detailList))");
  if (await table.count() !== 1) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  const values = await readHistoryRows(assertCurrent, rows, table.locator(":scope > :is(tbody, thead, tfoot) > tr, :scope > tr"));
  assertCurrent();
  const event = witnessTransition(values);
  const base = { emplId: record.observedEid, displayedName, employmentDate };
  return CrmOathWitnessSchema.parse(event === null ? { ...base, state: "not-signed" }
    : { ...base, state: "signed", ...event, recordId: record.recordId });
}
