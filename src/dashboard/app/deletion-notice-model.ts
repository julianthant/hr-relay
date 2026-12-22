import type { PublicAccountDeletionNotice } from "../../models/profiles/account-deletion-notice.js";

const REASONS: Record<PublicAccountDeletionNotice["reason"], string> = {
  "storage-full": "Relay stopped before the deletion finished, and the disk was too full to continue it.",
  "file-unavailable": "Relay stopped before the deletion finished, and a workspace file could not be read or changed.",
  "work-unfinished": "Relay stopped before the deletion finished, and other workspace work was not settled.",
  "check-failed": "Relay stopped before the deletion finished, and a check needed to continue it failed.",
};

const ASSISTANT: Record<PublicAccountDeletionNotice["assistant"], string> = {
  "not-needed": "The Assistant was not connected.",
  confirmed: "The Assistant connection has ended. Connect it again in Settings to use it.",
  unconfirmed: "Relay removed its Assistant sign-in but could not confirm that the connection ended. Relay may still be listed as connected in your ChatGPT account. Check the connected apps in your ChatGPT settings.",
};

export function deletionNoticeText({ reason, assistant }: PublicAccountDeletionNotice): Readonly<{ sentence: string; detail: string }> {
  return { sentence: "Your account was not deleted.",
    detail: `${REASONS[reason]} No run, history, setting or credential for work systems was removed. ${ASSISTANT[assistant]} Runs that were stopped stay stopped until you resume them. To delete the account, choose Delete account again.` };
}
