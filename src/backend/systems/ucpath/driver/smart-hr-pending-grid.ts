import type { Page } from "playwright";
import type { Eid } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";

const PENDING_GRID = Object.freeze({
  pendingRow: 'tr[id^="trHR_TBH_EULST_VW$0_row"]',
});

export async function readInProgressSubjectOnPage(assertCurrent: () => void, page: Page, emplId: Eid): Promise<string> {
  const names: string[] = [];
  assertCurrent();
  for (const row of await page.locator(PENDING_GRID.pendingRow).all()) {
    const eid = row.locator('span[id^="EMPLID$"]');
    assertCurrent();
    if (await eid.count() !== 1) {
      throw new Error("a Transactions in Progress row has no unique Person ID control");
    }
    assertCurrent();
    if ((await eid.innerText()).trim() !== emplId) continue;
    const name = row.locator('a[id^="NAME$"]');
    assertCurrent();
    if (await name.count() !== 1) {
      throw new Error(
        `a Transactions in Progress row for ${directIdentifierDisplay(emplId)} has no unique Name control`,
      );
    }
    assertCurrent();
    const text = (await name.innerText()).trim();
    if (text.length === 0) {
      throw new Error(
        `a Transactions in Progress row for ${directIdentifierDisplay(emplId)} rendered an empty Name`,
      );
    }
    names.push(text);
  }
  const normalized = new Set(names.map((name) => name.toLowerCase().split(/[\s,]+/u)
    .filter((token) => token.length > 0).sort().join(" ")));
  if (names.length === 0 || normalized.size !== 1) {
    throw new Error(
      `the Transactions in Progress grid renders ${String(names.length)} rows and ${String(normalized.size)} distinct names for Empl ID ${directIdentifierDisplay(emplId)}`,
    );
  }
  assertCurrent();
  return names[0];
}
