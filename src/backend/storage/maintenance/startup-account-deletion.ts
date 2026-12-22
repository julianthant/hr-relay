import { join } from "node:path";
import type { z } from "zod";
import type { AccountDeletionNoticeReasonSchema } from "../../../models/profiles/account-deletion-notice.js";
import { advanceProfileRegistryDocument } from "../../../models/profiles/profile.js";
import type { Clock } from "../../../rules/time/clock.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { acquireEntrypointAdmission } from "../admission/bootstrap-admission.js";
import type { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { createChatGptCredentialRepository, forgotten } from "../configuration/chatgpt-credential-repository.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { assertCanonicalProfileBinding } from "../sqlite/profile-local-databases.js";
import { AccountDeletionIntentUnresolvedError, AccountDeletionRefusedError, readAccountDeletionCredentials } from "./account-deletion.js";
import { readAccountDeletionNotice, writeAccountDeletionNotice, type InterruptedAccountDeletion } from "./interrupted-account-deletion.js";

type Failure = Readonly<{ error: unknown }>;
type Settlement = Readonly<{ workspace: string; lifetime: RuntimeLifetimeLock; clock: Clock; interrupted: InterruptedAccountDeletion; failure?: Failure }>;

export function isAccountDeletionRefusal(error: unknown): boolean {
  return error instanceof AccountDeletionRefusedError || error instanceof AccountDeletionIntentUnresolvedError;
}

export function accountDeletionWithdrawalDecided({ control, intent }: InterruptedAccountDeletion): boolean {
  const notice = readAccountDeletionNotice(control);
  return notice?.operationId === intent.operationId && notice.installationId === intent.installationId && notice.profileId === intent.profileId;
}

function reasonFor(error: unknown): z.infer<typeof AccountDeletionNoticeReasonSchema> {
  const codes: unknown[] = [];
  for (let current = error; current instanceof Error && codes.length < 16; current = current.cause) codes.push(Reflect.get(current, "code"), current.message);
  if (codes.some(code => code === "ENOSPC" || code === "EDQUOT")) return "storage-full";
  if (codes.some(code => code === "EACCES" || code === "EPERM" || code === "EBUSY" || code === "EIO")) return "file-unavailable";
  if (codes.includes("account-deletion-operation-pending")) return "work-unfinished";
  return "check-failed";
}

function pendingLogout(machine: RuntimeAdmission, { intent }: InterruptedAccountDeletion) {
  return machine.machine.readProfileOperations().find(row => row.kind === "logout" && row.operationId === intent.operationId);
}

function assertNothingErased(machine: RuntimeAdmission, interrupted: InterruptedAccountDeletion): void {
  const { intent } = interrupted, registry = machine.readProfileRegistry();
  machine.assertWritable();
  machine.checks.assertExclusive();
  const row = registry.profiles.find(profile => profile.profileId === intent.profileId);
  const before = registry.activeProfileId === intent.profileId && registry.sessionGeneration === intent.confirmedEpoch;
  const after = registry.activeProfileId === null && registry.sessionGeneration === intent.confirmedEpoch + 1;
  if (!interrupted.unpublished() || row === undefined || !before && !after) throw new Error("account-deletion-withdrawal-unproved");
  const logout = pendingLogout(machine, interrupted);
  if (row.lifecycle !== "ready" && logout === undefined) throw new Error("account-deletion-withdrawal-unproved");
  if (logout?.kind === "logout" && logout.settlement !== undefined && logout.settlement.phase !== "prepared") throw new Error("account-deletion-logout-unsettled");
  assertCanonicalProfileBinding(join(machine.stateRoot, "profiles", intent.profileId, "state.db"),
    { installationId: intent.installationId, profileId: intent.profileId });
  readAccountDeletionCredentials({ stateRoot: machine.stateRoot, installationId: intent.installationId }, intent.profileId);
}

function restoreProfile(machine: RuntimeAdmission, interrupted: InterruptedAccountDeletion): void {
  const registry = machine.readProfileRegistry(), { profileId } = interrupted.intent;
  if (registry.profiles.some(row => row.profileId === profileId && row.lifecycle !== "ready")) {
    machine.machine.publishProfileRegistry(registry, advanceProfileRegistryDocument(registry, {
      profiles: registry.profiles.map(row => row.profileId === profileId ? { ...row, lifecycle: "ready" as const } : row),
    }));
  }
  if (pendingLogout(machine, interrupted) !== undefined) machine.machine.publishProfileOperation(interrupted.intent.operationId);
}

async function forgetAssistant(machine: RuntimeAdmission, profileId: string): Promise<void> {
  const admission = machine.profiles.admitProfile(profileId);
  try {
    await createChatGptCredentialRepository({ admission, stateRoot: admission.stateRoot }).withLock(async transaction => {
      const current = transaction.read();
      if (current !== undefined && (current.registration !== null || current.clientId !== null)) transaction.replace(forgotten(current), current.revision);
    });
  } finally { admission.release(); }
}

async function withdraw(machine: RuntimeAdmission, { interrupted, clock }: Settlement, failure: Failure | undefined): Promise<void> {
  const { intent, control } = interrupted;
  assertNothingErased(machine, interrupted);
  if (!accountDeletionWithdrawalDecided(interrupted)) {
    writeAccountDeletionNotice(control, { schemaVersion: 1, installationId: intent.installationId, operationId: intent.operationId,
      profileId: intent.profileId, reason: reasonFor(failure?.error), assistant: intent.assistant ?? "unconfirmed", withdrawnAt: clock.now().toISOString() });
  }
  restoreProfile(machine, interrupted);
  await forgetAssistant(machine, intent.profileId);
  interrupted.retire(() => {
    machine.assertWritable();
    machine.checks.assertExclusive();
  });
}

async function settle(machine: RuntimeAdmission, settlement: Settlement): Promise<void> {
  const { interrupted } = settlement, { intent, attempt } = interrupted;
  let failure = settlement.failure;
  if (failure === undefined && !accountDeletionWithdrawalDecided(interrupted)) {
    try {
      machine.machine.deleteProfileAccount(intent.profileId, intent.confirmedEpoch + 1, attempt);
      return;
    } catch (error) {
      if (hasUnprovedSourceClosure(error) || !interrupted.unpublished()) throw error;
      failure = { error };
    }
  }
  try { await withdraw(machine, settlement, failure); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    throw new AccountDeletionRefusedError(failure === undefined ? error : new AggregateError([failure.error, error], "account-deletion-withdrawal-failed", { cause: error }));
  }
}

export async function settleInterruptedAccountDeletion(settlement: Settlement): Promise<void> {
  const machine = acquireEntrypointAdmission(settlement.workspace, "exclusive", settlement.lifetime);
  let failure: Failure | undefined;
  try { await settle(machine, settlement); }
  catch (error) { failure = { error }; }
  settlement.interrupted.attempt.release();
  if (failure !== undefined && hasUnprovedSourceClosure(failure.error)) throw retainAuthoritySourceClosure([failure.error], { admission: { machine } });
  try { machine.release(); }
  catch (error) { throw retainAuthoritySourceClosure(failure === undefined ? [error] : [failure.error, error], { admission: { machine } }); }
  if (failure !== undefined) throw failure.error;
}
