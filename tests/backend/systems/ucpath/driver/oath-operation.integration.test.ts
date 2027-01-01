import { UCPATH_PUBLIC_ORIGIN } from "../../../../../src/models/trust/sign-in-registry.js";
import { readFileSync } from "node:fs";
import { chromium, type ElementHandle, type JSHandle } from "playwright";
import { describe, expect, it, vi } from "vitest";
import { createUcpathPersonOrgDriver } from "../../../../../src/backend/systems/ucpath/driver/interpreter.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { OATH_TARGET } from "../../../../support/fixtures/oath-signature.js";

const html = readFileSync(new URL("../../../../support/fixtures/ui/ucpath/oath-profile.html", import.meta.url), "utf8");
const origin = UCPATH_PUBLIC_ORIGIN;
const foreignEmplId = "10000002";
const capability = () => mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => 1_000);

async function browserFixture(options: {
  dates?: string[]; foreign?: boolean; ignoreSave?: boolean; noEmpty?: boolean;
  extraDate?: { id: string; className: string; hidden: boolean }; afterSaveOnly?: boolean;
} = {}) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const state = { profile: false, dates: options.dates ?? [], saves: 0, searches: [] as string[], postedSaves: [] as { emplId: string | null; date: string | null }[] };
  await page.route("**/*", async route => {
    const request = route.request();
    if (new URL(request.url()).pathname !== "/fixture-frame") {
      await route.fulfill({ contentType: "text/html", body: '<iframe id="ptifrmtgtframe" name="TargetContent" src="/fixture-frame"></iframe>' });
      return;
    }
    const body = new URLSearchParams(request.postData() ?? "");
    if (body.get("action") === "search") {
      state.searches.push(body.get("emplId") ?? "");
      state.profile = true;
    }
    if (body.get("action") === "back") state.profile = false;
    if (body.get("action") === "save") {
      state.saves += 1;
      state.postedSaves.push({ emplId: body.get("emplId"), date: body.get("date") });
      if (options.ignoreSave !== true) state.dates = [body.get("date") ?? ""];
    }
    await route.fulfill({ contentType: "text/html", body: html.replace("__FIXTURE__", JSON.stringify({
      profile: state.profile, dates: state.dates,
      noEmpty: options.noEmpty && (!options.afterSaveOnly || state.saves > 0),
      extraDate: !options.afterSaveOnly || state.saves > 0 ? options.extraDate : undefined, emplId: options.foreign === true ? foreignEmplId : OATH_TARGET.emplId,
    })) });
  });
  await page.goto(origin);
  let current = true;
  const driver = createUcpathPersonOrgDriver(() => { if (!current) throw new Error("fixture-cancelled"); }, page, manualClock(new Date("2026-11-01T12:00:00.000Z")));
  return { browser, driver, page, state, cancel: () => { current = false; } };
}

describe("UCPath Oath Signature source-backed page operations", () => {
  it("stages the supplied date without accepting the default, then saves and reloads the exact employee/date", async () => {
    const f = await browserFixture();
    try {
      const prepared = await f.driver.stageOathSignature(OATH_TARGET);
      expect(prepared).toMatchObject({ observation: "staged", dates: [OATH_TARGET.signatureDate], emplId: OATH_TARGET.emplId });
      expect(f.state.saves).toBe(0);
      const saved = await f.driver.saveOathSignature(OATH_TARGET, capability());
      expect(saved).toMatchObject({ observation: "persisted", dates: [OATH_TARGET.signatureDate], emplId: OATH_TARGET.emplId });
      expect(f.state.saves).toBe(1);
      expect(f.state.searches).toEqual([OATH_TARGET.emplId, OATH_TARGET.emplId]);
    } finally { await f.browser.close(); }
  });
  it("does not confuse an ignored Save response with a persisted row", async () => {
    const f = await browserFixture({ ignoreSave: true });
    try {
      await f.driver.stageOathSignature(OATH_TARGET);
      const saved = await f.driver.saveOathSignature(OATH_TARGET, capability());
      expect(saved).toMatchObject({ observation: "persisted", dates: [], explicitEmpty: true });
      expect(f.state.saves).toBe(1);
    } finally { await f.browser.close(); }
  });
  it.each([
    { phase: "before dispatch", ignoreSave: false },
    { phase: "after dispatch", ignoreSave: false },
    { phase: "after dispatch", ignoreSave: true },
  ])("preserves the Save result when handle disposal fails $phase (ignored Save: $ignoreSave)", async ({ phase, ignoreSave }) => {
    const f = await browserFixture({ ignoreSave });
    try {
      await f.driver.stageOathSignature(OATH_TARGET);
      const handle = await f.page.evaluateHandle(() => null);
      const element = await f.page.waitForSelector("iframe");
      const prototype = Reflect.getPrototypeOf(handle) as Pick<JSHandle<unknown>, "dispose">;
      const elementPrototype = Reflect.getPrototypeOf(element) as Pick<ElementHandle, "click">;
      await handle.dispose();
      await element.dispose();
      const dispose = prototype.dispose;
      const click = elementPrototype.click;
      let failedDisposals = 0;
      let saveClicked = false;
      const clickSpy = vi.spyOn(elementPrototype, "click").mockImplementation(async function (this: ElementHandle, options) {
        await click.call(this, options);
        saveClicked = true;
      });
      const spy = vi.spyOn(prototype, "dispose").mockImplementation(async function (this: JSHandle<unknown>) {
        await dispose.call(this);
        if (phase === "after dispatch" && !saveClicked) return;
        failedDisposals += 1;
        throw new Error("fixture handle disposal failed");
      });
      const saving = f.driver.saveOathSignature(OATH_TARGET, capability()).finally(() => {
        spy.mockRestore();
        clickSpy.mockRestore();
      });
      if (phase === "before dispatch") {
        await expect(saving).rejects.toThrow("fixture handle disposal failed");
        expect(failedDisposals).toBeGreaterThan(0);
        expect(saveClicked).toBe(false);
        expect(f.state.postedSaves).toEqual([]);
        return;
      }
      const saved = await saving;
      expect(failedDisposals).toBeGreaterThanOrEqual(3);
      expect(f.state.postedSaves).toEqual([{ emplId: OATH_TARGET.emplId, date: "11/01/2026" }]);
      expect(saved).toMatchObject({
        observation: "persisted",
        emplId: OATH_TARGET.emplId,
        dates: ignoreSave ? [] : [OATH_TARGET.signatureDate],
        explicitEmpty: ignoreSave,
      });
    } finally { await f.browser.close(); }
  });
  it.each([
    { label: "another displayed employee", foreign: true },
    { label: "an existing different date", dates: ["11/02/2026"] },
    { label: "duplicate existing rows", dates: ["11/01/2026", "11/01/2026"] },
  ])("refuses $label before Save", async options => {
    const f = await browserFixture(options);
    try {
      await expect(f.driver.stageOathSignature(OATH_TARGET)).rejects.toThrow();
      expect(f.state.saves).toBe(0);
    } finally { await f.browser.close(); }
  });
  it.each([
    { label: "hidden matching row", extraDate: { id: "EFFDT$0", className: "PSEDITBOX_DISPONLY", hidden: true }, noEmpty: true },
    { label: "unrelated effective date", extraDate: { id: "EFFDT$5", className: "PSEDITBOX_DISPONLY", hidden: false }, noEmpty: true },
    { label: "unrelated non-display element", extraDate: { id: "EFFDT$0", className: "other", hidden: false }, noEmpty: true },
    { label: "hidden duplicate with a visible exact row", dates: ["11/01/2026"], extraDate: { id: "EFFDT$0", className: "PSEDITBOX_DISPONLY", hidden: true } },
  ])("refuses $label as profile evidence", async options => {
    const f = await browserFixture(options);
    try {
      await expect(f.driver.readOathProfile(OATH_TARGET)).rejects.toThrow();
      expect(f.state.saves).toBe(0);
    } finally { await f.browser.close(); }
  });
  it("refuses a hidden matching row after an ignored Save and on a fresh readback", async () => {
    const f = await browserFixture({ ignoreSave: true, afterSaveOnly: true, noEmpty: true,
      extraDate: { id: "EFFDT$0", className: "PSEDITBOX_DISPONLY", hidden: true } });
    try {
      await f.driver.stageOathSignature(OATH_TARGET);
      await expect(f.driver.saveOathSignature(OATH_TARGET, capability())).rejects.toThrow();
      await expect(f.driver.readOathProfile(OATH_TARGET)).rejects.toThrow();
      expect(f.state.saves).toBe(1);
    } finally { await f.browser.close(); }
  });
  it("cancels a staged page without clicking Save", async () => {
    const f = await browserFixture();
    try {
      await f.driver.stageOathSignature(OATH_TARGET);
      f.cancel();
      await expect(f.driver.saveOathSignature(OATH_TARGET, capability())).rejects.toThrow("fixture-cancelled");
      expect(f.state.saves).toBe(0);
    } finally { await f.browser.close(); }
  });
  it.each([
    ...["pointerdown", "mousedown", "pointerup", "mouseup", "click"].map(eventType => ({ eventType, field: "employee" })),
    { eventType: "click", field: "date" },
  ])("refuses Save when the staged $field changes on $eventType", async ({ eventType, field }) => {
    const f = await browserFixture();
    try {
      const prepared = await f.driver.stageOathSignature(OATH_TARGET);
      expect(prepared).toMatchObject({ observation: "staged", dates: [OATH_TARGET.signatureDate], emplId: OATH_TARGET.emplId });

      const frame = f.page.frameLocator("#ptifrmtgtframe");
      const save = frame.getByRole("button", { name: "Save", exact: true });
      await save.evaluate((button, { emplId, eventType, field }) => {
        const doc = button.ownerDocument;
        const displayedId = doc.getElementById("JPM_PROFILE_EMPLID$1$");
        const displayedName = doc.getElementById("PERSON_NAME_NAME_DISPLAY");
        const formSubject = doc.querySelector<HTMLInputElement>('input[name="emplId"]');
        if (!displayedId || !displayedName || !formSubject) throw new Error("missing fixture employee fields");
        button.addEventListener(eventType, () => {
          if (field === "date") {
            const date = doc.querySelector('span[id="EFFDT$0"]');
            if (!date) throw new Error("missing fixture date");
            date.textContent = "11/02/2026";
            return;
          }
          displayedId.textContent = emplId;
          displayedName.textContent = "Example, Blair";
          formSubject.value = emplId;
        }, { once: true });
      }, { emplId: foreignEmplId, eventType, field });

      const [result] = await Promise.allSettled([f.driver.saveOathSignature(OATH_TARGET, capability())]);
      expect(f.state.saves).toBe(0);
      expect(result).toMatchObject({
        status: "rejected",
        reason: {
          name: "OathRefusalError",
          code: field === "date" ? "OATH_DATE_CONFLICT" : "OATH_IDENTITY_MISMATCH",
          message: field === "date" ? "The Oath Signature dates conflict. Review the existing and requested dates before saving."
            : "The displayed employee does not match the Oath Signature signer.",
        },
      });
      const expectedEmplId = field === "date" ? OATH_TARGET.emplId : foreignEmplId;
      expect(await frame.locator('[id="JPM_PROFILE_EMPLID$1$"]').textContent()).toBe(expectedEmplId);
      expect(await frame.locator('input[name="emplId"]').inputValue()).toBe(expectedEmplId);
      if (field === "date") {
        expect(await frame.locator("#PERSON_NAME_NAME_DISPLAY").textContent()).toBe(prepared.displayedName);
        expect(await frame.locator('span[id="EFFDT$0"]').textContent()).toBe("11/02/2026");
      }
      await expect(f.driver.saveOathSignature(OATH_TARGET, capability())).rejects.toMatchObject({ code: "OATH_DATE_CONFLICT" });
      expect(f.state.saves).toBe(0);
    } finally { await f.browser.close(); }
  });
  it.each([
    { eventType: "submit", field: "employee", code: "OATH_IDENTITY_MISMATCH" },
    { eventType: "submit", field: "date", code: "OATH_DATE_CONFLICT" },
    { eventType: "click", field: "missing date", code: "OATH_PROFILE_UNREADABLE" },
    { eventType: "preflight", field: "employee and unreadable date", code: "OATH_IDENTITY_MISMATCH" },
  ])("refuses $field drift at $eventType with $code", async ({ eventType, field, code }) => {
    const f = await browserFixture();
    try {
      const prepared = await f.driver.stageOathSignature(OATH_TARGET);
      expect(prepared).toMatchObject({ observation: "staged", dates: [OATH_TARGET.signatureDate], emplId: OATH_TARGET.emplId });
      const frame = f.page.frameLocator("#ptifrmtgtframe");
      const save = frame.getByRole("button", { name: "Save", exact: true });
      await save.evaluate((button, { emplId, eventType, field }) => {
        const doc = button.ownerDocument;
        const form = button.closest("form");
        const displayedId = doc.getElementById("JPM_PROFILE_EMPLID$1$");
        const displayedName = doc.getElementById("PERSON_NAME_NAME_DISPLAY");
        const formSubject = doc.querySelector<HTMLInputElement>('input[name="emplId"]');
        const formDate = doc.querySelector<HTMLInputElement>('input[name="date"]');
        const date = doc.querySelector('span[id="EFFDT$0"]');
        if (!form || !displayedId || !displayedName || !formSubject || !formDate || !date) throw new Error("missing fixture Save fields");
        const drift = () => {
          if (field.startsWith("employee")) {
            displayedId.textContent = emplId;
            displayedName.textContent = "Example, Blair";
            formSubject.value = emplId;
          }
          if (field === "employee and unreadable date") date.textContent = "unreadable";
          if (field === "missing date") date.remove();
          if (field === "date") {
            date.textContent = "11/02/2026";
            formDate.value = "11/02/2026";
          }
        };
        if (eventType === "preflight") drift();
        else (eventType === "submit" ? form : button).addEventListener(eventType, drift, { once: true });
      }, { emplId: foreignEmplId, eventType, field });

      const [result] = await Promise.allSettled([f.driver.saveOathSignature(OATH_TARGET, capability())]);
      expect(f.state.postedSaves).toEqual([]);
      expect(f.state.saves).toBe(0);
      expect(result).toMatchObject({ status: "rejected", reason: { name: "OathRefusalError", code } });
      const changedEmployee = field.startsWith("employee");
      expect(await frame.locator('[id="JPM_PROFILE_EMPLID$1$"]').textContent()).toBe(changedEmployee ? foreignEmplId : OATH_TARGET.emplId);
      expect(await frame.locator('input[name="emplId"]').inputValue()).toBe(changedEmployee ? foreignEmplId : OATH_TARGET.emplId);
      expect(await frame.locator("#PERSON_NAME_NAME_DISPLAY").textContent()).toBe(changedEmployee ? "Example, Blair" : prepared.displayedName);
      const date = frame.locator('span[id="EFFDT$0"]');
      if (field === "missing date") expect(await date.count()).toBe(0);
      else expect(await date.textContent()).toBe(field === "date" ? "11/02/2026" : field === "employee" ? "11/01/2026" : "unreadable");
      expect(await frame.locator('input[name="date"]').inputValue()).toBe(field === "date" ? "11/02/2026" : "11/01/2026");
      await expect(f.driver.saveOathSignature(OATH_TARGET, capability())).rejects.toMatchObject({ code: "OATH_DATE_CONFLICT" });
      expect(f.state.postedSaves).toEqual([]);
      expect(f.state.saves).toBe(0);
    } finally { await f.browser.close(); }
  });
  it.each([
    ...["missing", "disabled", "wrong owner", "unchecked"].map(drift => ({ drift, name: "emplId", code: "OATH_IDENTITY_MISMATCH" })),
    ...["missing", "disabled", "wrong owner", "unchecked"].map(drift => ({ drift, name: "date", code: "OATH_PROFILE_UNREADABLE" })),
  ])("refuses a $drift submitted $name while the approved profile is displayed", async ({ drift, name, code }) => {
    const f = await browserFixture();
    try {
      const prepared = await f.driver.stageOathSignature(OATH_TARGET);
      const frame = f.page.frameLocator("#ptifrmtgtframe");
      await frame.locator(`input[name="${name}"]`).evaluate((input, drift) => {
        if (!(input instanceof HTMLInputElement) || !input.form) throw new Error("missing fixture Save field");
        input.form.addEventListener("submit", () => {
          if (drift === "missing") input.remove();
          if (drift === "disabled") input.disabled = true;
          if (drift === "wrong owner") {
            const other = input.ownerDocument.createElement("form");
            other.id = "other-form";
            input.ownerDocument.body.append(other);
            input.setAttribute("form", other.id);
          }
          if (drift === "unchecked") input.type = "checkbox";
        }, { once: true });
      }, drift);
      await expect(f.driver.saveOathSignature(OATH_TARGET, capability())).rejects.toMatchObject({ name: "OathRefusalError", code });
      expect(f.state.postedSaves).toEqual([]);
      expect(f.state.saves).toBe(0);
      expect(await frame.locator('[id="JPM_PROFILE_EMPLID$1$"]').textContent()).toBe(OATH_TARGET.emplId);
      expect(await frame.locator("#PERSON_NAME_NAME_DISPLAY").textContent()).toBe(prepared.displayedName);
      expect(await frame.locator('span[id="EFFDT$0"]').textContent()).toBe("11/01/2026");
      await expect(f.driver.saveOathSignature(OATH_TARGET, capability())).rejects.toMatchObject({ code: "OATH_DATE_CONFLICT" });
      expect(f.state.saves).toBe(0);
    } finally { await f.browser.close(); }
  });
  it.each([
    { label: "a mismatched", dates: ["11/02/2026"], code: "OATH_DATE_CONFLICT" },
    { label: "an empty", dates: [""], code: "OATH_PROFILE_UNREADABLE" },
    { label: "a duplicate", dates: ["11/01/2026", "11/01/2026"], code: "OATH_PROFILE_UNREADABLE" },
  ])("refuses $label posted date with the approved date still displayed", async ({ dates, code }) => {
    const f = await browserFixture();
    try {
      const prepared = await f.driver.stageOathSignature(OATH_TARGET);
      const frame = f.page.frameLocator("#ptifrmtgtframe");
      const posted = frame.locator('input[name="date"]');
      await posted.evaluate((input, [date, duplicate]) => {
        if (!(input instanceof HTMLInputElement) || !input.form || date === undefined) throw new Error("missing fixture date field");
        input.form.addEventListener("submit", () => {
          input.value = date;
          if (duplicate === undefined) return;
          const extra = input.ownerDocument.createElement("input");
          extra.type = input.type;
          extra.name = input.name;
          extra.value = duplicate;
          input.after(extra);
        }, { once: true });
      }, dates);

      const [result] = await Promise.allSettled([f.driver.saveOathSignature(OATH_TARGET, capability())]);
      expect(f.state.postedSaves).toEqual([]);
      expect(f.state.saves).toBe(0);
      expect(result).toMatchObject({ status: "rejected", reason: { name: "OathRefusalError", code } });
      expect(await posted.evaluateAll(inputs => inputs.map(input => input.getAttribute("value")))).toEqual(dates);
      expect(await frame.locator('span[id="EFFDT$0"]').textContent()).toBe("11/01/2026");
      expect(await frame.locator('[id="JPM_PROFILE_EMPLID$1$"]').textContent()).toBe(OATH_TARGET.emplId);
      expect(await frame.locator('input[name="emplId"]').inputValue()).toBe(OATH_TARGET.emplId);
      expect(await frame.locator("#PERSON_NAME_NAME_DISPLAY").textContent()).toBe(prepared.displayedName);
    } finally { await f.browser.close(); }
  });
});
