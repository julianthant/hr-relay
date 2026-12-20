import { SubmitInquiry } from "../../../../models/systems/servicenow/submit-inquiry.js";
import { sameInquiry, InquiryTicketSchema } from "../../../../models/systems/servicenow/inquiry.js";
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
    const attachment = await ctx.driver.inquiryReceipt.readAttachment(ticketNumber);
    const receipt = SubmitInquiry.output.safeParse({ ticketNumber, attachment });
    if (!receipt.success || !sameInquiry(input, receipt.data)) return ctx.fail("OATH_INQUIRY_UNPROVED", "The ticket and its attachment could not be verified.");
    ctx.recordData({ direction: "read", field: "attachment", value: receipt.data.attachment });
    return receipt.data;
  },
});
