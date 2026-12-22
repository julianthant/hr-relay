import type { PublicAccountDeletionNotice } from "../../models/profiles/account-deletion-notice.js";

const REASONS: Record<PublicAccountDeletionNotice["reason"], string> = {
  "storage-full": "disk full",
  "file-unavailable": "file unavailable",
  "work-unfinished": "work unfinished",
  "check-failed": "check failed",
};

const ASSISTANT: Record<PublicAccountDeletionNotice["assistant"], string | undefined> = {
  "not-needed": undefined,
  local: "Sign in to the Assistant again.",
  confirmed: "Sign in to the Assistant again.",
  unconfirmed: "Sign in to the Assistant again. ChatGPT settings may list Relay.",
};

export function deletionNoticeText({ reason, assistant }: PublicAccountDeletionNotice): Readonly<{ sentence: string; detail?: string }> {
  const detail = ASSISTANT[assistant];
  return { sentence: `Account not deleted: ${REASONS[reason]}.`, ...(detail !== undefined && { detail }) };
}
