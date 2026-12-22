import assert from "node:assert/strict";
import { it } from "vitest";
import { deletionNoticeText } from "../../../src/dashboard/app/deletion-notice-model.js";

it.each([
  ["storage-full", "unconfirmed", /disk was too full.*may still be listed as connected in your ChatGPT account.*connected apps/u],
  ["file-unavailable", "confirmed", /could not be read or changed.*connection has ended/u],
  ["work-unfinished", "not-needed", /not settled.*Assistant was not connected/u],
  ["check-failed", "not-needed", /check needed to continue it failed/u],
] as const)("explains a withdrawn deletion for %s with a %s disconnect", (reason, assistant, detail) => {
  const text = deletionNoticeText({ noticeId: "00000000-0000-4000-8000-000000000001", reason, assistant });
  assert.equal(text.sentence, "Your account was not deleted.");
  assert.match(text.detail, detail);
  assert.match(text.detail, /stay stopped until you resume them/u);
});
