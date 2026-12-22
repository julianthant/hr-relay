import assert from "node:assert/strict";
import { it } from "vitest";
import { AssistantM1RequestSchema } from "../../../../src/models/dashboard/assistant/edits.js";

it("keeps attachment IDs in send order and refuses client-supplied file details", () => {
  const attachments = ["b0000000-0000-4000-8000-000000000002", "a0000000-0000-4000-8000-000000000001"];
  const request = { conversationId: attachments[0], expectedRevision: 1, messageId: attachments[1], message: "Read these", attachments };
  assert.deepEqual(AssistantM1RequestSchema.parse(request).attachments, attachments);
  assert.equal(AssistantM1RequestSchema.safeParse({ ...request, attachments: [{ id: attachments[0], name: "Notes.txt", size: 1 }] }).success, false);
});
