import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { afterAll, afterEach, beforeAll, describe, it } from "vitest";
import { createNewKronosTimecardDriver } from "../../../../../src/backend/systems/new-kronos/driver/interpreter.js";
import { PayRuleTargetSchema, PEOPLE_DISPLAYED_EID } from "../../../../../src/models/ui/new-kronos-pay-rule.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { peopleEditor, searchForPeople } from "../../../../support/fixtures/new-kronos-people.js";

const target = PayRuleTargetSchema.parse({
  emplId: "10000001", currentPayRule: "SX-8-CT-30", newPayRule: "SX-8-OT-30", effectiveDate: "2026-07-01",
});
const origin = "https://ucsd-sso.prd.mykronos.com";
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterEach(async () => { await Promise.all(browser.contexts().map(context => context.close())); });
afterAll(async () => { await browser.close(); });

function capability(budget = 30_000) {
  return mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => budget);
}

async function fixture(options: { fullPage?: boolean; selected?: number; employee?: string; addRow?: boolean } = {}) {
  const page = await browser.newPage({ serviceWorkers: "block" });
  const stop = new AbortController();
  let visits = 0;
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/wfd/home") return route.fulfill({ contentType: "text/html", body: searchForPeople(options.fullPage ?? false, options.selected ?? 1) });
    if (url.pathname !== "/managePeople") return route.abort();
    visits++;
    return route.fulfill({ contentType: "text/html", body: peopleEditor(options.employee ?? target.emplId, options.addRow ?? false) });
  });
  await page.goto(`${origin}/wfd/home`);
  const driver = createNewKronosTimecardDriver(() => stop.signal.throwIfAborted(), page, systemClock);
  const saves = () => page.evaluate(() => Number(sessionStorage.getItem("saves") ?? "0"));
  return { page, driver, saves, stop, visits: () => visits };
}

describe("People editor through the New Kronos driver", () => {
  it.each([false, true])("stages, saves once and reloads the exact dated entry, full page = %s", async fullPage => {
    const f = await fixture({ fullPage, addRow: fullPage });
    assert.equal((await f.driver.readPayRules(target)).rows.length, 1);
    assert.deepEqual(await f.driver.stagePayRule(target), target);
    assert.equal(await f.driver.read(PEOPLE_DISPLAYED_EID), target.emplId);
    assert.equal(await f.saves(), 0);
    await f.driver.savePayRule(target, capability());
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
    assert.deepEqual((await f.driver.readPayRules(target)).rows, [
      { code: target.currentPayRule, effectiveDate: "2025-07-01" },
      { code: target.newPayRule, effectiveDate: target.effectiveDate },
    ]);
    assert.equal(f.visits(), 3);
    assert.equal(await f.saves(), 1);
    await assert.rejects(f.driver.stagePayRule(target), /changed before staging/u);
  });

  it.each([
    { selected: 2, failure: /one selected employee/u },
    { employee: "10000002", failure: /does not match/u },
  ])("refuses an unproved People subject %# before staging", async options => {
    const f = await fixture(options);
    await assert.rejects(f.driver.stagePayRule(target), options.failure);
    assert.equal(await f.saves(), 0);
  });

  it.each(["code", "employee", "expiry", "cancellation"])("prevents Save after %s changes", async mismatch => {
    const f = await fixture({ fullPage: true });
    await f.driver.stagePayRule(target);
    if (mismatch === "code") await f.page.locator("#code").evaluate(node => { node.textContent = "HX-8-OT-30"; });
    if (mismatch === "employee") await f.page.locator(".empName").evaluate(node => { node.setAttribute("title", "Other 10000002"); });
    if (mismatch === "cancellation") f.stop.abort(new Error("visit cancelled"));
    await assert.rejects(f.driver.savePayRule(target, capability(mismatch === "expiry" ? 0 : 30_000)),
      /disagree with the staged election|does not match|probe deadline expired|visit cancelled/u);
    assert.equal(await f.saves(), 0);
  });
});
