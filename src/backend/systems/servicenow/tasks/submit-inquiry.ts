import { SubmitInquiry } from "../../../../models/systems/servicenow/submit-inquiry.js";
import { sameInquiry, InquiryTicketSchema, InquiryObservedAttachmentSchema } from "../../../../models/systems/servicenow/inquiry.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { servicenowDriver } from "../driver-declaration.js";

export const submitInquiryTask = defineTask(servicenowDriver, SubmitInquiry, {
  sessions: [{ system: "servicenow", access: "transaction", session: "reuse-worker" }],
  async run({ input, ctx }) {
    ctx.signal.throwIfAborted();
    assertMintedMutationCapability(ctx.mutation);
    if (ctx.driver.inquiryReceipt === undefined) return ctx.fail("OATH_INQUIRY_UNPROVED", "Submission requires a verifiable saved attachment.");
    const ticketNumber = InquiryTicketSchema.parse(await ctx.driver.submit(input, ctx.mutation));
    ctx.recordData({ direction: "write", field: "ticketNumber", value: ticketNumber });
    const observed = InquiryObservedAttachmentSchema.safeParse(await ctx.driver.inquiryReceipt.readAttachment(ticketNumber));
    if (!observed.success) return ctx.fail("OATH_INQUIRY_UNPROVED", "The ticket and its attachment could not be verified.");
    const { document, ...attachment } = observed.data;
    const receipt = SubmitInquiry.output.safeParse({ ticketNumber, attachment: { ...attachment, ...document },
      submission: { ticketNumber, bindingDigest: ctx.mutation.bindingDigest } });
    if (!receipt.success || !sameInquiry(input, receipt.data)) return ctx.fail("OATH_INQUIRY_UNPROVED", "The ticket and its attachment could not be verified.");
    ctx.recordData({ direction: "read", field: "attachment", value: receipt.data.attachment });
    return receipt.data;
  },
});
