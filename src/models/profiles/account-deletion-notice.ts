import { z } from "zod";

export const AssistantDisconnectSchema = z.enum(["not-needed", "unconfirmed", "confirmed"]);
export type AssistantDisconnect = z.infer<typeof AssistantDisconnectSchema>;

export type AccountDeletionCommit = (assistant: AssistantDisconnect) => (settled: AssistantDisconnect) => void;

export const AccountDeletionNoticeReasonSchema = z.enum(["storage-full", "file-unavailable", "work-unfinished", "check-failed"]);

export const PublicAccountDeletionNoticeSchema = z.strictObject({
  noticeId: z.uuid(), reason: AccountDeletionNoticeReasonSchema, assistant: AssistantDisconnectSchema,
});
export type PublicAccountDeletionNotice = z.infer<typeof PublicAccountDeletionNoticeSchema>;

export const DismissAccountDeletionNoticeSchema = z.strictObject({ noticeId: z.uuid() });
