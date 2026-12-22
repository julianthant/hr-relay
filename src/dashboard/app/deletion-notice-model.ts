import type { PublicAccountDeletionNotice } from "../../models/profiles/account-deletion-notice.js";

const REASONS: Record<PublicAccountDeletionNotice["reason"], string> = {
  "storage-full": "the disk was full",
  "file-unavailable": "a file was unavailable",
  "work-unfinished": "work was unfinished",
  "check-failed": "a check failed",
};

const ASSISTANT: Record<PublicAccountDeletionNotice["assistant"], string | undefined> = {
  "not-needed": undefined,
  confirmed: "Sign in to the Assistant again.",
  unconfirmed: "ChatGPT may still show Relay connected. Check its settings.",
};

export function deletionNoticeText({ reason, assistant }: PublicAccountDeletionNotice): Readonly<{ sentence: string; detail?: string }> {
  const detail = ASSISTANT[assistant];
  return { sentence: `Account not deleted: ${REASONS[reason]}.`, ...(detail !== undefined && { detail }) };
}
