import { createHash } from "node:crypto";
import { ReadAttachment } from "../../../../models/systems/servicenow/read-attachment.js";
import { defineTask } from "../../../../workflow-kit/task.js";
import { servicenowDriver } from "../driver-declaration.js";

export const readAttachmentTask = defineTask(servicenowDriver, ReadAttachment, {
  sessions: [{ system: "servicenow", access: "read", session: "reuse-worker" }],
  async run({ input, ctx }) {
    const { preview, ...target } = input;
    if (!preview && ctx.driver.inquiryReceipt === undefined) return ctx.fail("OATH_INQUIRY_UNPROVED", "Live submission requires a verifiable saved attachment.");
    const stream = await ctx.artifacts.open(target.document);
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of stream) {
      ctx.signal.throwIfAborted();
      if (!(chunk instanceof Uint8Array) || (size += chunk.length) > target.document.bytes) return ctx.fail("OATH_INQUIRY_UNPROVED", "Invalid PDF stream.");
      chunks.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    if (size !== target.document.bytes || createHash("sha256").update(bytes).digest("hex") !== target.document.sha256) {
      return ctx.fail("OATH_INQUIRY_UNPROVED", "The PDF bytes do not match the reviewed document.");
    }
    ctx.driver.bindAttachment(target, bytes);
    ctx.recordData(Object.entries<unknown>(target).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return target;
  },
});
