import assert from "node:assert/strict";
import { PDFDocument } from "@cantoo/pdf-lib";
import { it } from "vitest";
import { attachmentPdfPageCount, AssistantAttachmentRefusal } from "../../../src/backend/assistant/attachments.js";

it("counts every page of a PDF, including pages beyond the run limit", async () => {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  for (let page = 0; page < 121; page++) pdf.addPage();
  const bytes = await pdf.save();
  assert.equal(await attachmentPdfPageCount(bytes), 121);
});

it("refuses a PDF with a valid header but no readable pages", async () => {
  await assert.rejects(attachmentPdfPageCount(new TextEncoder().encode("%PDF-1.7\n%%EOF")),
    error => error instanceof AssistantAttachmentRefusal && error.code === "ASSISTANT_ATTACHMENT_INVALID");
});
