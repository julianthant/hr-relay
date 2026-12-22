import assert from "node:assert/strict";
import { it } from "vitest";
import { deletionNoticeText } from "../../../src/dashboard/app/deletion-notice-model.js";

it.each([
  ["storage-full", "unconfirmed", { sentence: "Account not deleted: disk full.", detail: "Sign in to the Assistant again. ChatGPT settings may list Relay." }],
  ["file-unavailable", "confirmed", { sentence: "Account not deleted: file unavailable.", detail: "Sign in to the Assistant again." }],
  ["work-unfinished", "local", { sentence: "Account not deleted: work unfinished.", detail: "Sign in to the Assistant again." }],
  ["check-failed", "not-needed", { sentence: "Account not deleted: check failed." }],
] as const)("explains a withdrawn deletion for %s with a %s disconnect", (reason, assistant, expected) => {
  assert.deepEqual(deletionNoticeText({ noticeId: "00000000-0000-4000-8000-000000000001", reason, assistant }), expected);
});
