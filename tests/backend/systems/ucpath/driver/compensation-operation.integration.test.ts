import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { it } from "vitest";
import { createCompensationOperations } from "../../../../../src/backend/systems/ucpath/driver/compensation-operation.js";
import { UCPATH_PAYPATH_UI } from "../../../../../src/backend/systems/ucpath/driver/paypath-ui-registry.js";
import { compensationTargetExample } from "../../../../../src/models/systems/ucpath/match-compensation.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { installCompensationRecord } from "../../../../support/fixtures/comp-update/paypath-record.js";

const searchPage = readFileSync(new URL("../../../../support/fixtures/ui/ucpath/paypath-actions-search.html", import.meta.url), "utf8");
const initial = { rate: "18.00", transaction: "NEW", record: "0", position: "40012345", readonlyDate: true };

it.each([
  { change: {}, refused: false }, { change: { rate: "19.00" }, refused: true }, { change: { transaction: "P1234566" }, refused: true },
  { change: { record: "1" }, refused: true }, { change: { position: "40012346" }, refused: true },
  { change: { duplicateJob: true }, refused: true }, { change: { splitHeader: true }, refused: true },
])("verifies the independent PayPath compensation form and refuses unsafe state %j", async ({ change, refused }) => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", route => {
      if (new URL(route.request().url()).origin !== new URL(UCPATH_PAYPATH_UI.hrTasksUrl).origin) return route.abort();
      const body = searchPage.replace("__FIXTURE__", "{}").replace("</body>", `<script>(${installCompensationRecord.toString()})(${JSON.stringify({ ...initial, ...change })})</script></body>`);
      return route.fulfill({ contentType: "text/html", body });
    });
    const driver = createCompensationOperations(() => undefined, page, manualClock(new Date("2026-08-03T18:00:00.000Z")));
    if (refused) {
      await assert.rejects(driver.stageCompensation(compensationTargetExample, async () => undefined));
      return;
    }
    const staged = await driver.stageCompensation(compensationTargetExample, async () => undefined);
    assert.deepEqual(staged.target, compensationTargetExample);
    assert.equal((await driver.readCompensationReceipt(compensationTargetExample)).state, "unknown");
    const capability = mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => 30_000);
    await assert.rejects(driver.submitCompensation(compensationTargetExample, capability), /independent linked PayPath transaction-detail/u);
    const body = page.frameLocator("#main_target_win0").locator("body");
    assert.equal(await body.getAttribute("data-submit"), null);
    await body.evaluate(element => {
      element.insertAdjacentHTML("beforeend", "<section><p>Empl ID Empl Record</p><p>10000001 1</p><p>Position Number: 40012346</p></section>");
    });
    await assert.rejects(driver.submitCompensation(compensationTargetExample, capability), /job header is missing or ambiguous/u);
    assert.equal(await body.getAttribute("data-submit"), null);
    await body.evaluate(element => {
      element.textContent = "Transaction ID P1234567 Workflow Status Submitted Request Status Pending Approval Transaction: P1234567, ID: 10000001, Empl Record: 0";
    });
    assert.equal((await driver.readCompensationReceipt(compensationTargetExample)).state, "unknown");
    await body.evaluate(element => {
      element.textContent += " Position Number: 40012346 Effective Date: 06/12/2026 New Rate: 17.25";
    });
    assert.equal((await driver.readCompensationReceipt(compensationTargetExample)).state, "unknown");

  } finally { await browser.close(); }
}, 60_000);
