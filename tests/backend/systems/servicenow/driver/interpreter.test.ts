import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createServicenowDriver } from "../../../../../src/backend/systems/servicenow/driver/interpreter.js";
import { inquiryPage } from "../../../../support/fixtures/servicenow-page.js";
import { inquiryExample } from "../../../../../src/models/systems/servicenow/inquiry.js";
import { manualClock } from "../../../../../src/rules/time/clock.js";

function stage(page: Page) {
  const driver = createServicenowDriver(page, manualClock(new Date("2026-11-02T12:00:00Z")), () => undefined);
  driver.bindAttachment(inquiryExample, new Uint8Array(inquiryExample.document.bytes));
  return driver.stage(inquiryExample);
}

it("fills the inquiry and reads every value back", async () => {
  const { page, values } = inquiryPage();
  await expect(stage(page)).resolves.toBeUndefined();
  expect(Object.fromEntries(values)).toEqual({ Subject: "HDH New Hire Oaths",
    Description: "Please see attached oaths for employees hired under HDH.",
    Specifically: "Signing Ceremony (Oath)", Category: "Payroll" });
});

it.each(["Specifically", "Subject", "Description"])("refuses the inquiry when choosing Category clears %s", async field => {
  await expect(stage(inquiryPage(field).page)).rejects.toThrow("HR inquiry readback failed.");
});

it("refuses the inquiry when Category does not keep its value", async () => {
  await expect(stage(inquiryPage("Category").page)).rejects.toThrow("The chosen inquiry option did not persist.");
});
