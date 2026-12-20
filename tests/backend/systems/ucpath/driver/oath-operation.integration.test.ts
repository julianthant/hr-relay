import { UCPATH_PUBLIC_ORIGIN } from "../../../../../src/models/trust/sign-in-registry.js";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { describe, expect, it } from "vitest";
import { createUcpathPersonOrgDriver } from "../../../../../src/backend/systems/ucpath/driver/interpreter.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";
import { OATH_TARGET } from "../../../../support/fixtures/oath-signature.js";

const html = readFileSync(new URL("../../../../support/fixtures/ui/ucpath/oath-profile.html", import.meta.url), "utf8");
const origin = UCPATH_PUBLIC_ORIGIN;
const capability = () => mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => 1_000);

async function browserFixture(options: {
  dates?: string[]; foreign?: boolean; ignoreSave?: boolean; noEmpty?: boolean;
  extraDate?: { id: string; className: string; hidden: boolean }; afterSaveOnly?: boolean;
} = {}) {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const state = { profile: false, dates: options.dates ?? [], saves: 0, searches: [] as string[] };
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
      if (options.ignoreSave !== true) state.dates = [body.get("date") ?? ""];
    }
    await route.fulfill({ contentType: "text/html", body: html.replace("__FIXTURE__", JSON.stringify({
      profile: state.profile, dates: state.dates,
      noEmpty: options.noEmpty && (!options.afterSaveOnly || state.saves > 0),
      extraDate: !options.afterSaveOnly || state.saves > 0 ? options.extraDate : undefined, emplId: options.foreign === true ? "10000002" : OATH_TARGET.emplId,
    })) });
  });
  await page.goto(origin);
  let current = true;
  const driver = createUcpathPersonOrgDriver(() => { if (!current) throw new Error("fixture-cancelled"); }, page, manualClock(new Date("2026-11-01T12:00:00.000Z")));
  return { browser, driver, state, cancel: () => { current = false; } };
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
});
