import assert from "node:assert/strict";
import { it } from "vitest";
import { deletionNoticeText } from "../../../src/dashboard/app/deletion-notice-model.js";

it.each([
  ["storage-full", "unconfirmed", { sentence: "Could not delete account · disk full", detail: "· Sign back in to Assistant · ChatGPT may still list Relay" }],
  ["file-unavailable", "confirmed", { sentence: "Could not delete account · file unavailable", detail: "· Sign back in to Assistant" }],
  ["work-unfinished", "local", { sentence: "Could not delete account · work unfinished", detail: "· Sign back in to Assistant" }],
  ["check-failed", "not-needed", { sentence: "Could not delete account · check failed" }],
] as const)("explains a withdrawn deletion for %s with a %s disconnect", (reason, assistant, expected) => {
  assert.deepEqual(deletionNoticeText({ noticeId: "00000000-0000-4000-8000-000000000001", reason, assistant }), expected);
});
