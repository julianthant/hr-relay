import type { Page } from "playwright";
import { expect, it } from "vitest";
import { createServicenowDriver } from "../../../../../src/backend/systems/servicenow/driver/interpreter.js";
import { inquiryPage } from "../../../../support/fixtures/servicenow-page.js";
import { createHash } from "node:crypto";
import { inquiryExample, InquiryTargetSchema } from "../../../../../src/models/systems/servicenow/inquiry.js";
import { FingerprintSchema, PositiveIntSchema } from "../../../../../src/rules/identity/ids.js";
import { mintMutationCapability } from "../../../../../src/workflow-kit/mutation-capability.js";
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

const pdf = Buffer.from("%PDF-1.4 reviewed oath");
const reviewed = InquiryTargetSchema.parse({ ...inquiryExample,
  document: { ...inquiryExample.document, bytes: pdf.length, sha256: createHash("sha256").update(pdf).digest("hex") } });

async function submitWith(bytes: Buffer, staged: boolean, leavesForm = true) {
  let clicks = 0;
  const { page } = inquiryPage(undefined, () => { clicks += 1; }, leavesForm);
  const driver = createServicenowDriver(page, manualClock(new Date("2026-11-02T12:00:00Z")), () => undefined);
  driver.bindAttachment(reviewed, new Uint8Array(bytes));
  if (staged) await driver.stage(reviewed);
  const submitted = driver.submit(reviewed, mintMutationCapability(PositiveIntSchema.parse(1), FingerprintSchema.parse("a".repeat(64)), () => 60_000));
  return { submitted, clicks: () => clicks };
}

it("attaches the reviewed PDF by its exact name and clicks Submit once", async () => {
  const { submitted, clicks } = await submitWith(pdf, true);
  await expect(submitted).resolves.toBeUndefined();
  expect(clicks()).toBe(1);
});

it("reports a lost reply after one click when the form never closes", async () => {
  const { submitted, clicks } = await submitWith(pdf, true, false);
  await expect(submitted).rejects.toThrow("The inquiry form stayed open.");
  expect(clicks()).toBe(1);
});

it.each([
  ["changed bytes", Buffer.from("%PDF-1.4 another oath"), true],
  ["an unstaged form", pdf, false],
] as const)("refuses Submit with %s and clicks nothing", async (_case, bytes, staged) => {
  const { submitted, clicks } = await submitWith(bytes, staged);
  await expect(submitted).rejects.toThrow(/^OATH_INQUIRY_UNPROVED/u);
  expect(clicks()).toBe(0);
});
