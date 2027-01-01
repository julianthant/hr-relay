import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import type { AccountDeletionNoticeReasonSchema } from "../../../models/profiles/account-deletion-notice.js";
import { advanceProfileRegistryDocument, LogoutOperationSchema, type LogoutOperation } from "../../../models/profiles/profile.js";
import { IsoInstantSchema } from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { acquireEntrypointAdmission } from "../admission/bootstrap-admission.js";
import type { RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { inspectStoppedStore, storeOwner } from "../admission/stopped-store-witness.js";
import { forgetRetiredChatGptCredentials } from "../configuration/chatgpt-credential-repository.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { hasUnprovedSourceClosure, IdleLogoutRolledBackError, retainAuthoritySourceClosure } from "../source-closure.js";
import { inspectNativeAuthority } from "../sqlite/authority-inspection.js";
import { assertCanonicalProfileBinding } from "../sqlite/profile-local-databases.js";
import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { AccountDeletionRefusedError, readAccountDeletionCredentials } from "./account-deletion.js";
import { AccountDeletionIntentUnresolvedError, readAccountDeletionNotice, writeAccountDeletionNotice, type InterruptedAccountDeletion } from "./interrupted-account-deletion.js";
import { startupStandingForProfile } from "./startup-standing.js";

const SQLITE_FULL = 13;
const logoutMaxBytes = 1_048_576;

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
  let databaseFull = false;
  for (let current = error; current instanceof Error && codes.length < 16; current = current.cause) {
    const sqlite: unknown = Reflect.get(current, "errcode");
    databaseFull ||= typeof sqlite === "number" && (sqlite & 0xff) === SQLITE_FULL;
    codes.push(Reflect.get(current, "code"), current.message);
  }
  if (databaseFull || codes.some(code => code === "ENOSPC" || code === "EDQUOT")) return "storage-full";
  if (codes.some(code => code === "EACCES" || code === "EPERM" || code === "EBUSY" || code === "EIO")) return "file-unavailable";
  if (codes.includes("runtime-control: account-deletion-operation-pending") || codes.includes("account-deletion-unresolved-write")) return "work-unfinished";
  return "check-failed";
}

function pendingLogout(machine: RuntimeAdmission, { intent }: InterruptedAccountDeletion) {
  return machine.machine.readProfileOperations().find(row => row.kind === "logout" && row.operationId === intent.operationId);
}

function rollbackRegistryMatches(machine: RuntimeAdmission, interrupted: InterruptedAccountDeletion): boolean {
  const { intent } = interrupted, registry = machine.readProfileRegistry();
  const row = registry.profiles.find(entry => entry.profileId === intent.profileId);
  return registry.installationId === intent.installationId && registry.activeProfileId === null && registry.sessionGeneration === intent.confirmedEpoch + 1
    && (row?.lifecycle === "cancelling" || row?.lifecycle === "ready" && accountDeletionWithdrawalDecided(interrupted));
}

function assertRollbackOwner(machine: RuntimeAdmission, interrupted: InterruptedAccountDeletion, logout: LogoutOperation): void {
  const { intent, control } = interrupted;
  if (startupStandingForProfile(machine.lifetime, intent.profileId)?.standing === "held" || logout.phase === "complete"
    || logout.profileId !== intent.profileId || logout.sessionGeneration !== intent.confirmedEpoch || !rollbackRegistryMatches(machine, interrupted)
    || !interrupted.unpublished() || lstatSync(join(control, "profile-publication.json"), { throwIfNoEntry: false }) !== undefined) {
    throw new Error("account-deletion-logout-unsettled");
  }
  machine.checks.assertExclusive();
  machine.machine.assertColdPendingLogout(logout);
}

export function deletionLogoutRolledBack(machine: RuntimeAdmission, interrupted: InterruptedAccountDeletion): boolean {
  const { intent } = interrupted, logout = pendingLogout(machine, interrupted);
  if (logout?.kind !== "logout" || logout.settlement?.phase !== "commit-intent") return false;
  const { before, after } = logout.settlement;
  if (after === undefined || before === after && !accountDeletionWithdrawalDecided(interrupted)) return false;
  assertRollbackOwner(machine, interrupted, logout);
  const path = join(machine.stateRoot, "profiles", intent.profileId, "state.db");
  const image = withReadonlyAuthoritySnapshot(path, database => inspectNativeAuthority(database));
  if (image.installationId !== intent.installationId || image.profileId !== intent.profileId) throw new Error("account-deletion-logout-unsettled");
  if (image.authorityContentFingerprint !== before) return false;
  inspectStoppedStore(storeOwner(machine, intent.profileId), "stop");
  machine.machine.assertColdPendingLogout(logout);
  return true;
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
  if (logout?.kind === "logout" && logout.settlement !== undefined && logout.settlement.phase !== "prepared"
    && !deletionLogoutRolledBack(machine, interrupted)) throw new Error("account-deletion-logout-unsettled");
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

function writeWithdrawalNotice({ intent, control }: InterruptedAccountDeletion, clock: Clock, error: unknown): void {
  writeAccountDeletionNotice(control, { schemaVersion: 1, installationId: intent.installationId, operationId: intent.operationId,
    profileId: intent.profileId, reason: reasonFor(error), assistant: intent.assistant ?? "unconfirmed", withdrawnAt: IsoInstantSchema.parse(clock.now().toISOString()) });
}

function provedIdleRollback(error: unknown, logout: LogoutOperation): boolean {
  if (logout.settlement?.phase !== "commit-intent" || logout.settlement.before !== logout.settlement.after) return false;
  const seen = new Set<Error>();
  for (let cause = error; cause instanceof Error && !seen.has(cause); cause = cause.cause) {
    seen.add(cause);
    if (cause instanceof IdleLogoutRolledBackError) return cause.operationId === logout.operationId;
  }
  return false;
}

function logoutProvedUncommitted(workspace: string, { intent, control }: InterruptedAccountDeletion, error: unknown): boolean {
  if (lstatSync(join(control, "profile-publication.json"), { throwIfNoEntry: false }) !== undefined) return false;
  const file = readPrivateFile(join(workspace, rebuildRuntimeIsolation.stateRoot, "machine", "operations", `${intent.operationId}.json`), { label: "lock", maxBytes: logoutMaxBytes });
  if (file === undefined) return false;
  const logout = LogoutOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
  return logout.operationId === intent.operationId && logout.profileId === intent.profileId && logout.sessionGeneration === intent.confirmedEpoch
    && logout.phase !== "complete" && (logout.settlement === undefined || logout.settlement.phase === "prepared" || provedIdleRollback(error, logout));
}

export function refuseUnsettledAccountDeletion({ workspace, lifetime, clock, interrupted }: Settlement, error: unknown): never {
  let cause = error;
  try {
    lifetime.assertHeld();
    if (interrupted.unpublished() && logoutProvedUncommitted(workspace, interrupted, error)) writeWithdrawalNotice(interrupted, clock, error);
  } catch (recording) { cause = new AggregateError([error, recording], "account-deletion-withdrawal-unrecorded", { cause: error }); }
  interrupted.attempt.release();
  throw new AccountDeletionRefusedError(cause);
}

async function withdraw(machine: RuntimeAdmission, { interrupted, clock }: Settlement, failure: Failure | undefined): Promise<void> {
  assertNothingErased(machine, interrupted);
  interrupted.discardStage();
  if (!accountDeletionWithdrawalDecided(interrupted)) writeWithdrawalNotice(interrupted, clock, failure?.error);
  restoreProfile(machine, interrupted);
  await forgetRetiredChatGptCredentials(machine, interrupted.intent.profileId);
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
