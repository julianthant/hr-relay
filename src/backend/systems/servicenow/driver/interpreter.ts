import { createHash } from "node:crypto";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import type { Page } from "playwright";
import { IsoInstantSchema } from "../../../../rules/identity/ids.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import type { ServicenowDriver } from "../driver-declaration.js";
import { attachInquiryPdf, submitInquiryButton, chooseInquiryField, chosenInquiryValue, description, inquiryRoute, subject } from "./ui-registry.js";

export function createServicenowDriver(page: Page, clock: Clock, assertCurrent: () => void): ServicenowDriver {
  let attachment: { key: string; bytes: Buffer; staged: boolean } | undefined;
  return {
    system: "servicenow",
    bindAttachment(target, bytes) {
      assertCurrent();
      attachment = { key: canonicalJsonStringify(target), bytes: Buffer.from(bytes), staged: false };
    },
    async stage(target) {
      assertCurrent();
      if (attachment?.key !== canonicalJsonStringify(target) || !inquiryRoute(page.url()) || !(await page.title()).includes("HR General Inquiry")) {
        throw new Error("The HR inquiry or reviewed PDF is unavailable.");
      }
      attachment.staged = false;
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
      attachment.staged = true;
    },
    async lookup() {
      assertCurrent();
      return { state: "unknown", reason: "ServiceNow has no verified lookup linking a ticket to the original PDF bytes.",
        observedAt: IsoInstantSchema.parse(clock.now().toISOString()) };
    },
    async submit(target, capability) {
      assertMintedMutationCapability(capability);
      assertCurrent();
      const bound = attachment;
      attachment = undefined;
      if (!bound?.staged || bound.key !== canonicalJsonStringify(target) || bound.bytes.length !== target.document.bytes
        || createHash("sha256").update(bound.bytes).digest("hex") !== target.document.sha256) {
        throw new Error("OATH_INQUIRY_UNPROVED: The reviewed PDF changed.");
      }
      await attachInquiryPdf(page, target.fileName, bound.bytes, assertCurrent);
      assertCurrent();
      await submitInquiryButton(page).click();
      await page.waitForURL(url => !inquiryRoute(String(url)), { timeout: 60_000 });
    },
  };
}
