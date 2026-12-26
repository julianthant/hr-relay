import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { withBrowserActionNotes } from "../../../../../src/backend/systems/browser-shared/action-notes.js";
import { afterAll, afterEach, beforeAll, describe, it } from "vitest";
import { createNewKronosTimecardDriver } from "../../../../../src/backend/systems/new-kronos/driver/interpreter.js";
import { PayRuleTargetSchema, PEOPLE_DISPLAYED_EID } from "../../../../../src/models/ui/new-kronos-pay-rule.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { payRuleHistoryDigest, payRuleVerdict } from "../../../../../src/rules/kronos/pay-rule-verdict.js";
import { systemClock } from "../../../../../src/rules/time/clock.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { peopleEditor, searchForPeople } from "../../../../support/fixtures/new-kronos-people.js";

const election = PayRuleTargetSchema.parse({
  emplId: "10000001", currentPayRule: "SX-8-CT-30", newPayRule: "SX-8-OT-30", effectiveDate: "2026-07-01",
});
const originalRule = { code: election.currentPayRule, effectiveDate: "2025-07-01" };
const target = { ...election, historyDigest: payRuleHistoryDigest(election, [originalRule]) };
const origin = "https://ucsd-sso.prd.mykronos.com";
let browser: Browser;
beforeAll(async () => { browser = await chromium.launch({ headless: true }); });
afterEach(async () => { await Promise.all(browser.contexts().map(context => context.close())); });
afterAll(async () => { await browser.close(); });

function capability(budget = 30_000) {
  return mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => budget);
}

async function fixture(options: Parameters<typeof peopleEditor>[2] & {
  fullPage?: boolean;
  selected?: number;
  employee?: string;
  addRow?: boolean;
} = {}) {
  const page = await browser.newPage({ serviceWorkers: "block" });
  const stop = new AbortController();
  let visits = 0;
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/wfd/home") return route.fulfill({ contentType: "text/html", body: searchForPeople(options.fullPage ?? false, options.selected ?? 1) });
    if (url.pathname !== (options.fullPage ? "/wfd/managePeople" : "/managePeople")) return route.abort();
    visits++;
    return route.fulfill({ contentType: "text/html", body: peopleEditor(
      options.employee ?? target.emplId, options.addRow ?? false, options,
    ) });
  });
  await page.goto(`${origin}/wfd/home`);
  const driver = createNewKronosTimecardDriver(() => stop.signal.throwIfAborted(), page, systemClock);
  const saves = () => page.evaluate(() => Number(sessionStorage.getItem("saves") ?? "0"));
  return { page, driver, saves, stop, visits: () => visits };
}

async function assertVisibleEmployeeSaved(concealment: string) {
  const f = await fixture({ fullPage: true });
  await f.driver.stagePayRule(target);
  await f.page.locator(".empName").evaluate((node, attribute) => {
    node.insertAdjacentHTML("afterend", `<div class="empName" title="Other 10000002" ${attribute}>Other 10000002</div>`);
  }, concealment);
  await f.driver.savePayRule(target, capability());
  assert.equal(await f.saves(), 1);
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

  it("refuses a top-level People location outside the authenticated app", async () => {
    const f = await fixture({ fullPage: true });
    await f.page.evaluate(() => history.replaceState(null, "", "/managePeople"));
    await assert.rejects(f.driver.readPayRules(target), /authenticated Kronos application/u);
    assert.equal(f.visits(), 0);
    assert.equal(await f.saves(), 0);
  });

  it("keeps the employee out of search actions and selection errors", async () => {
    const f = await fixture({ selected: 0 });
    const read = withBrowserActionNotes(systemClock, () => f.driver.readPayRules(target), actions => {
      assert.ok(actions.some(action => action.kind === "typed"));
      assert.doesNotMatch(JSON.stringify(actions), /Example, Alex|10000001/u);
    });
    await assert.rejects(read, error => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /Selected \[0\]/u);
      assert.doesNotMatch(error.message, /Example, Alex|10000001/u);
      return true;
    });
    assert.equal(await f.saves(), 0);
  });

  it.each(["6/30/2026", ""])("refuses an ended or unproved assignment (%s) before editing", async assignmentEnd => {
    const f = await fixture({ fullPage: true, assignmentEnd });
    await assert.rejects(f.driver.stagePayRule(target), /assignment|changed before staging/iu);
    assert.equal(await f.page.locator("#lookup").getAttribute("data-confirmations"), "0");
    assert.equal(await f.saves(), 0);
  });

  it("waits for the existing July row before deciding whether a change is needed", async () => {
    const f = await fixture({ fullPage: true, hydrating: true });
    assert.equal(payRuleVerdict(target, await f.driver.readPayRules(target)).state, "present");
    await assert.rejects(f.driver.stagePayRule(target), /changed before staging/u);
    assert.equal(await f.saves(), 0);
  });

  it.each(["assignment", "busy", "before Save"])("blocks %s drift before the Save click", async change => {
    const f = await fixture({ fullPage: true });
    await f.driver.stagePayRule(target);
    await f.page.evaluate(kind => {
      const end = document.querySelector<HTMLInputElement>('[aria-label="Assignment End Date"]');
      if (!end) throw new Error("Missing assignment");
      if (kind === "before Save") end.value = "6/30/2026";
      window.addEventListener("pointerdown", () => {
        if (kind === "busy") document.querySelector("#payRuleGrid")?.setAttribute("aria-busy", "true");
        else end.value = "6/30/2026";
      }, { once: true });
    }, change);
    await assert.rejects(f.driver.savePayRule(target, capability()), /assignment|dispatch was not observed/iu);
    assert.equal(await f.saves(), 0);
  });

  it("stages and saves with several earlier dated assignments", async () => {
    const f = await fixture({ earlierDate: "7/1/2024", addRow: true });
    const original = (await f.driver.readPayRules(election)).rows;
    const reviewed = { ...election, historyDigest: payRuleHistoryDigest(election, original) };
    assert.equal(original.length, 2);
    assert.deepEqual(await f.driver.stagePayRule(reviewed), reviewed);
    await f.driver.savePayRule(reviewed, capability());
    assert.deepEqual((await f.driver.readPayRules(reviewed)).rows, [
      ...original, { code: reviewed.newPayRule, effectiveDate: reviewed.effectiveDate },
    ]);
    const fresh = createNewKronosTimecardDriver(() => f.stop.signal.throwIfAborted(), f.page, systemClock);
    assert.equal(payRuleVerdict(reviewed, await fresh.readPayRules(reviewed)).state, "present");
    assert.equal(await f.saves(), 1);
  });

  it("stages through DOM lookup OK when pointer activation is blocked", async () => {
    const f = await fixture({ fullPage: true, lookupMode: "pointer-blocked" });
    assert.deepEqual(await f.driver.stagePayRule(target), target);
    assert.equal(await f.page.locator("#lookup").getAttribute("data-confirmations"), "1");
    assert.equal(await f.page.locator("#code").innerText(), target.newPayRule);
    assert.equal(await f.saves(), 0);
  });

  it("refuses ambiguous lookup OK before activating either control", async () => {
    const f = await fixture({ fullPage: true, lookupMode: "duplicate-ok" });
    await assert.rejects(f.driver.stagePayRule(target), /strict mode violation/u);
    assert.equal(await f.page.locator("#lookup").getAttribute("data-confirmations"), "0");
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
    assert.equal(await f.saves(), 0);
  });

  it("refuses an unproved lookup code after one OK activation", async () => {
    const f = await fixture({ fullPage: true, lookupMode: "uncommitted" });
    await assert.rejects(f.driver.stagePayRule(target), /selected code did not reach the pay rule grid/u);
    assert.equal(await f.page.locator("#lookup").getAttribute("data-confirmations"), "1");
    assert.equal(await f.page.locator("#dateCell").textContent(), "");
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
    assert.equal(await f.saves(), 0);
  });

  it("refuses duplicate history dates before editing", async () => {
    const f = await fixture({ earlierDate: "7/1/2025" });
    await assert.rejects(f.driver.stagePayRule(target), /changed before staging/u);
    assert.equal(await f.saves(), 0);
  });

  it.each(["7/2/2025", "7/1/2026", "7/1/2024"])("refuses changed or duplicate history after Save (%s)", async savedOriginalDate => {
    const f = await fixture({ fullPage: true, earlierDate: "7/1/2024", savedOriginalDate });
    const original = await f.driver.readPayRules(election);
    const reviewed = { ...election, historyDigest: payRuleHistoryDigest(election, original.rows) };
    await f.driver.stagePayRule(reviewed);
    await f.driver.savePayRule(reviewed, capability());
    await assert.rejects(f.driver.readPayRules(reviewed), /original history changed/u);
    await assert.rejects(f.driver.readPayRules(reviewed), /original history changed/u);
    await assert.rejects(f.driver.savePayRule(reviewed, capability()), /not staged/u);
    const fresh = createNewKronosTimecardDriver(() => f.stop.signal.throwIfAborted(), f.page, systemClock);
    const verdict = payRuleVerdict(reviewed, await fresh.readPayRules(reviewed));
    assert.equal(verdict.state, savedOriginalDate === "7/1/2026" ? "ambiguous" : "unknown");
    await assert.rejects(fresh.savePayRule(reviewed, capability()), /not staged/u);
    assert.equal(await f.saves(), 1);
  });

  it.each([
    { selected: 2, failure: /one selected employee/u },
    { employee: "10000002", failure: /does not match/u },
  ])("refuses an unproved People subject %# before staging", async options => {
    const f = await fixture(options);
    await assert.rejects(f.driver.stagePayRule(target), options.failure);
    assert.equal(await f.saves(), 0);
  });

  it("refuses drift between the history checkpoint and staging", async () => {
    const f = await fixture({ originalDate: "7/2/2025" });
    await assert.rejects(f.driver.stagePayRule(target), /changed before staging/u);
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
    assert.equal(await f.saves(), 0);
  });

  it("refuses a different earlier date while preparing the election", async () => {
    const f = await fixture({ changedDate: "6/30/2025" });
    await assert.rejects(f.driver.stagePayRule(target), /disagree with the staged election/u);
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
    assert.equal(await f.saves(), 0);
  });

  it("accepts the captured original day with different padding", async () => {
    const f = await fixture({ fullPage: true, originalDate: "3/9/2024", changedDate: "03/09/2024" });
    const reviewed = { ...election, historyDigest: payRuleHistoryDigest(election, [{ ...originalRule, effectiveDate: "2024-03-09" }]) };
    assert.deepEqual(await f.driver.stagePayRule(reviewed), reviewed);
    assert.equal(await f.saves(), 0);
    await f.driver.savePayRule(reviewed, capability());
    assert.equal(await f.saves(), 1);
  });

  it("blocks a changed original date after preparation and consumes the staged edit", async () => {
    const f = await fixture({ fullPage: true });
    await f.driver.stagePayRule(target);
    const date = f.page.locator("#originalDate");
    await date.evaluate(node => { node.textContent = "7/2/2025"; });
    await assert.rejects(f.driver.savePayRule(target, capability()), /disagree with the staged election/u);
    await date.evaluate(node => { node.textContent = "7/1/2025"; });
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
    assert.equal(await f.saves(), 0);
  });

  it.each(["", "7/1/2026"])("blocks a missing or conflicting original date %#", async value => {
    const f = await fixture({ fullPage: true });
    await f.driver.stagePayRule(target);
    await f.page.locator("#originalDate").evaluate((node, date) => { node.textContent = date; }, value);
    await assert.rejects(f.driver.savePayRule(target, capability()), /missing or invalid|disagree with the staged election/u);
    assert.equal(await f.saves(), 0);
  });

  it("blocks original date drift during the Save gesture", async () => {
    const f = await fixture({ fullPage: true });
    await f.driver.stagePayRule(target);
    await f.page.locator("#originalDate").evaluate(node => {
      window.addEventListener("pointerdown", () => { node.textContent = "6/30/2025"; }, { once: true });
    });
    await assert.rejects(f.driver.savePayRule(target, capability()), /dispatch was not observed/u);
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
    assert.equal(await f.saves(), 0);
  });

  it.each(["replacement before press", "replacement during press", "duplicate during press"])(
    "blocks Save after %s",
    async change => {
      const f = await fixture();
      await f.driver.stagePayRule(target);
      const editor = f.page.frameLocator("iframe");
      await editor.locator("#save").evaluate((node, kind) => {
        const event = kind === "replacement before press" ? "pointermove" : "pointerdown";
        window.addEventListener(event, () => {
          const copy = node.cloneNode(true);
          if (kind === "duplicate during press") node.after(copy);
          else node.replaceWith(copy);
          document.body.dataset.saveChange = kind;
        }, { once: true });
        document.addEventListener("click", () => { document.body.dataset.saveClick = "received"; });
      }, change);
      await assert.rejects(f.driver.savePayRule(target, capability()), /dispatch was not observed|not attached/u);
      assert.equal(await editor.locator("body").getAttribute("data-save-change"), change);
      assert.equal(await editor.locator("body").getAttribute("data-save-click"), null);
      assert.equal(await f.saves(), 0);
      await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
    },
  );

  it.each([true, false])("blocks employee drift during the Save gesture, full page = %s", async fullPage => {
    const f = await fixture({ fullPage });
    assert.deepEqual(await f.driver.stagePayRule(target), target);
    const editor = fullPage ? f.page : f.page.frameLocator("iframe");
    const employee = editor.locator(".empName");
    const other = "Other 10000002";
    await employee.evaluate((node, title) => {
      window.addEventListener("pointerdown", () => { node.setAttribute("title", title); }, { once: true });
    }, other);
    const saveButton = editor.locator("#save");
    await saveButton.evaluate(button => {
      for (const event of ["mousedown", "pointerup", "mouseup", "focus"]) {
        button.addEventListener(event, () => { button.setAttribute("data-unsafe-event", event); });
      }
    });
    const save = f.driver.savePayRule(target, capability());
    await assert.rejects(save);
    assert.equal(await employee.getAttribute("title"), other);
    assert.equal(await saveButton.getAttribute("data-unsafe-event"), null);
    assert.equal(await f.saves(), 0);
    await assert.rejects(save, /dispatch was not observed/u);
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
  });

  it.each(["missing", "hidden", "duplicated", "conflicting", "rendered contents"])("blocks %s employee identity during the Save gesture", async identity => {
    const f = await fixture({ fullPage: true });
    await f.driver.stagePayRule(target);
    await f.page.locator(".empName").evaluate((node, change) => {
      window.addEventListener("pointerdown", () => {
        document.body.dataset.identityChange = change;
        if (change === "missing") node.removeAttribute("title");
        if (change === "hidden") node.setAttribute("style", "visibility:hidden");
        if (change === "duplicated") document.body.append(node.cloneNode(true));
        if (change === "conflicting") node.textContent = "Other 10000002";
        if (change === "rendered contents") {
          node.insertAdjacentHTML("afterend", '<div class="empName" style="display:contents"><span>Other 10000002</span></div>');
        }
      }, { once: true });
    }, identity);
    await assert.rejects(f.driver.savePayRule(target, capability()), /dispatch was not observed/u);
    assert.equal(await f.page.locator("body").getAttribute("data-identity-change"), identity);
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
    assert.equal(await f.saves(), 0);
  });

  it("saves the visible employee when a hidden header names another", () => {
    return assertVisibleEmployeeSaved("hidden");
  });

  it("saves the visible employee when a visibility:hidden header names another", () => {
    return assertVisibleEmployeeSaved('style="visibility:hidden"');
  });

  it("continues to settlement when Save reloads People", async () => {
    const f = await fixture({ fullPage: true });
    await f.driver.stagePayRule(target);
    await f.page.locator("#save").evaluate(button => {
      button.addEventListener("click", () => location.reload(), { once: true });
    });
    await f.driver.savePayRule(target, capability());
    assert.equal(f.visits(), 2);
    assert.equal(await f.saves(), 1);
    await assert.rejects(f.driver.savePayRule(target, capability()), /not staged/u);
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
