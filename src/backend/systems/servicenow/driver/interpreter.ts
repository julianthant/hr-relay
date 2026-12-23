import type { Page } from "playwright";
import { IsoInstantSchema } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { ServicenowDriver } from "../driver-declaration.js";
import { chooseInquiryField, chosenInquiryValue, description, inquiryRoute, subject } from "./ui-registry.js";

export function createServicenowDriver(page: Page, clock: Clock, assertCurrent: () => void): ServicenowDriver {
  let attachment: string | undefined;
  return {
    system: "servicenow",
    bindAttachment(target) {
      assertCurrent();
      attachment = canonicalJsonStringify(target);
    },
    async stage(target) {
      assertCurrent();
      if (attachment !== canonicalJsonStringify(target) || !inquiryRoute(page.url()) || !(await page.title()).includes("HR General Inquiry")) {
        throw new Error("The HR inquiry or reviewed PDF is unavailable.");
      }
      const title = "HDH New Hire Oaths", body = "Please see attached oaths for employees hired under HDH.";
      const topic = "Signing Ceremony (Oath)", category = "Payroll";
      assertCurrent();
      await subject(page).fill(title);
      assertCurrent();
      await description(page).fill(body);
      await chooseInquiryField(page, "Specifically", topic, assertCurrent);
      await chooseInquiryField(page, "Category", category, assertCurrent);
      assertCurrent();
      if (await subject(page).inputValue() !== title || await description(page).inputValue() !== body
        || await chosenInquiryValue(page, "Specifically") !== topic || await chosenInquiryValue(page, "Category") !== category) {
        throw new Error("HR inquiry readback failed.");
      }
    },
    async lookup() {
      assertCurrent();
      return { state: "unknown", reason: "ServiceNow has no verified lookup linking a ticket to the original PDF bytes.",
        observedAt: IsoInstantSchema.parse(clock.now().toISOString()) };
    },
    async submit() {
      throw new Error("ServiceNow attachment verification is unavailable. Upload and Submit are disabled.");
    },
  };
}
