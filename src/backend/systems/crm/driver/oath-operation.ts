import type { Page } from "playwright";
import { matchesExactPersonName } from "../../../../rules/matching/name-match.js";
import { witnessTransition } from "../../../../rules/ucpath/oath-signature.js";
import { CrmOathWitnessSchema } from "../../../../models/systems/crm/read-oath-witness.js";
import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { CRM_ONBOARDING_HISTORY_ROWS } from "../../../../models/ui/crm-onboarding.js";
import { CRM_UI_REGISTRY } from "./registry-data.js";
import { parseCrmDateOnly, type ExactCrmOnboardingRecord } from "./onboarding-page.js";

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
  const values: string[][] = [];
  const count = await rows.count();
  if (count > 1000) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  for (let index = 0; index < count; index += 1) {
    assertCurrent();
    const cells = await rows.nth(index).locator(":scope > td, :scope > th").allTextContents();
    if (cells.length === 5) values.push(cells.map(value => value.trim()));
  }
  assertCurrent();
  if (values.length === 0) throw new OathRefusalError("OATH_HISTORY_UNREADABLE");
  const event = witnessTransition(values);
  const base = { emplId: record.observedEid, displayedName, employmentDate };
  return CrmOathWitnessSchema.parse(event === null ? { ...base, state: "not-signed" }
    : { ...base, state: "signed", ...event, recordId: record.recordId });
}
