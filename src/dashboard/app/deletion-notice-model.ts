import type { PublicAccountDeletionNotice } from "../../models/profiles/account-deletion-notice.js";

const REASONS: Record<PublicAccountDeletionNotice["reason"], string> = {
  "storage-full": "disk full",
  "file-unavailable": "file unavailable",
  "work-unfinished": "work unfinished",
  "check-failed": "check failed",
};

const ASSISTANT: Record<PublicAccountDeletionNotice["assistant"], string | undefined> = {
  "not-needed": undefined,
  local: "· Sign back in to Assistant",
  confirmed: "· Sign back in to Assistant",
  unconfirmed: "· Sign back in to Assistant · ChatGPT may still list Relay",
};

export function deletionNoticeText({ reason, assistant }: PublicAccountDeletionNotice): Readonly<{ sentence: string; detail?: string }> {
  const detail = ASSISTANT[assistant];
  return { sentence: `Could not delete account · ${REASONS[reason]}`, ...(detail !== undefined && { detail }) };
}
