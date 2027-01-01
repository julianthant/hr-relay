import { lstatSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { CatalogedError } from "../../../models/failures/cataloged-error.js";
import { AccountDeletionNoticeReasonSchema, AssistantDisconnectSchema, type AssistantDisconnect } from "../../../models/profiles/account-deletion-notice.js";
import { IsoInstantSchema } from "../../../rules/identity/ids.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import type { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { readPrivateFile, removeExactPath } from "../configuration/credential-safe-file.js";
import { fsyncPath, replacePrivateFile, writePrivateStage } from "../private-path.js";
import { assertProfileCensusSupported } from "./process-closure.js";

export type AccountDeletionAttempt = Readonly<{ operationId: string; recordAssistant(result: AssistantDisconnect): void; release(): void }>;
export const AccountDeletionIntentSchema = z.strictObject({
  schemaVersion: z.literal(1), phase: z.literal("intent"), installationId: z.uuid(), operationId: z.uuid(), profileId: z.uuid(),
  confirmedEpoch: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 2), assistant: AssistantDisconnectSchema.optional(),
});
export const accountDeletionIntentMaxBytes = 1_048_576;

export class AccountDeletionIntentUnresolvedError extends CatalogedError<"PROFILE_ACCOUNT_DELETION_REFUSED"> {
  override readonly name = "AccountDeletionIntentUnresolvedError";
  constructor() {
    super("PROFILE_ACCOUNT_DELETION_REFUSED", { disposition: "refused", retryable: false, wireText: "catalog" }, "account-deletion-intent-unresolved");
  }
}
export function assertAccountDeletionSupported(): void {
  assertProfileCensusSupported();
}
export function accountDeletionRecorded(workspace: string): boolean {
  return lstatSync(join(workspace, ".tracker", "control", "account-deletion.json"), { throwIfNoEntry: false }) !== undefined;
}
export function assertAccountDeletionIntentResolved(path: string): void {
  const size = lstatSync(path, { throwIfNoEntry: false })?.size;
  if (size === undefined || size > accountDeletionIntentMaxBytes) return;
  const source = readPrivateFile(path, { label: "lock", maxBytes: accountDeletionIntentMaxBytes });
  if (source === undefined) throw new Error("account-deletion-journal-changed");
  if (AccountDeletionIntentSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.bytes))).success) throw new AccountDeletionIntentUnresolvedError();
}

const noticeMaxBytes = 4_096;
const AccountDeletionNoticeRecordSchema = z.strictObject({
  schemaVersion: z.literal(1), installationId: z.uuid(), operationId: z.uuid(), profileId: z.uuid(),
  reason: AccountDeletionNoticeReasonSchema, assistant: AssistantDisconnectSchema, withdrawnAt: IsoInstantSchema,
});
type AccountDeletionNoticeRecord = z.infer<typeof AccountDeletionNoticeRecordSchema>;

export type InterruptedAccountDeletion = Readonly<{
  intent: z.infer<typeof AccountDeletionIntentSchema>;
  attempt: AccountDeletionAttempt;
  control: string;
  unpublished(): boolean;
  discardStage(): void;
  retire(assertHeld: () => void): void;
}>;

const recoveries = new WeakMap<RuntimeLifetimeLock, { interrupted?: InterruptedAccountDeletion }>();

export function permitAccountDeletionRecovery(lifetime: RuntimeLifetimeLock): void {
  if (!recoveries.has(lifetime)) recoveries.set(lifetime, {});
}

export function accountDeletionRecoveryPermitted(lifetime: RuntimeLifetimeLock): boolean {
  return recoveries.has(lifetime);
}

export function recordInterruptedAccountDeletion(lifetime: RuntimeLifetimeLock, interrupted: InterruptedAccountDeletion): void {
  const recovery = recoveries.get(lifetime);
  if (recovery === undefined || recovery.interrupted !== undefined) throw new Error("account-deletion-recovery-conflict");
  recovery.interrupted = interrupted;
}

export function takeInterruptedAccountDeletion(lifetime: RuntimeLifetimeLock): InterruptedAccountDeletion | undefined {
  const recovery = recoveries.get(lifetime), interrupted = recovery?.interrupted;
  if (recovery !== undefined) delete recovery.interrupted;
  return interrupted;
}

function noticeFile(path: string) {
  return readPrivateFile(path, { label: "erasure journal", maxBytes: noticeMaxBytes });
}

function removeNoticeFile(path: string): void {
  const file = noticeFile(path);
  if (file === undefined) return;
  removeExactPath(path, file.identity, false, "account-deletion-notice-changed");
  fsyncPath(dirname(path));
}

export function readAccountDeletionNotice(control: string): AccountDeletionNoticeRecord | undefined {
  const file = noticeFile(join(control, "account-deletion-notice.json"));
  return file === undefined ? undefined
    : AccountDeletionNoticeRecordSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
}

export function writeAccountDeletionNotice(control: string, notice: AccountDeletionNoticeRecord): void {
  const path = join(control, "account-deletion-notice.json"), stage = `${path}.stage`;
  removeNoticeFile(stage);
  writePrivateStage(stage, Buffer.from(canonicalJsonStringify(AccountDeletionNoticeRecordSchema.parse(notice))));
  replacePrivateFile(stage, path);
  fsyncPath(control);
}

export function removeAccountDeletionNotice(control: string): void {
  const path = join(control, "account-deletion-notice.json");
  removeNoticeFile(`${path}.stage`);
  removeNoticeFile(path);
}
