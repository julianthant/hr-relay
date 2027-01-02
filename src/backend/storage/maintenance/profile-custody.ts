import { withReadonlyAuthoritySnapshot } from "../sqlite/readonly-authority-snapshot.js";
import { provesSettledAbsence } from "../../../rules/write-safety/settled-absence.js";
import { authenticateStoredWriteResolution, readRunPages, timelineEvidenceRepositories } from "../sqlite/authority-run-evidence.js";
import { runRecordFromRow } from "../sqlite/run-record-row.js";
import { readUnresolvedRestoreWrites } from "../sqlite/restore-write-fences.js";
import { fileStatus } from "../file-identity.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { WORKFLOW_BROWSER_DIRECTORIES, type StoppedBrowserRoot } from "../browser-root-contract.js";
import { dirname,isAbsolute,join,relative,resolve,sep } from "node:path";
import { ProfileBrowserRootRefusalError,requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { privatePathRejects } from "../private-path.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
import { cancelledSave } from "../sqlite/cancelled-save.js";
import { runClaim } from "../../../models/run/record.js";
import { BrowserSystemIdSchema } from "../../../rules/identity/ids.js";
import type { ProfileBrowserClosure,RetainedBrowserProfile } from "./profile-inventory.js";

type CredentialMembershipCustody = ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]>;
export type BrowserProfileCustody = Pick<CredentialMembershipCustody, "slots" | "configSnapshots">;

export function configuredBrowserRoots(root: string, custody: BrowserProfileCustody, savedBrowserRoot: string): string[] {
  const historical = custody.configSnapshots.map(snapshot => snapshot.config.paths.browserProfileRoot).filter(path => {
    const child = relative(root, path);
    return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
  });
  return [...new Set([savedBrowserRoot, ...historical])];
}

export type BrowserRegistryMembership = Readonly<{ machineRoot: string; profileId: string; roots: readonly StoppedBrowserRoot[] }>;
export function retainedBrowserProfiles(root: string, custody: BrowserProfileCustody, savedBrowserRoot: string,
  { browserClosure, registry }: Readonly<{ browserClosure: Pick<ProfileBrowserClosure, "workerDirectory">; registry?: BrowserRegistryMembership }>) {
  const profiles = new Map<string, RetainedBrowserProfile>();
  for (const path of configuredBrowserRoots(root, custody, savedBrowserRoot)) assertBrowserRoot(root, path);
  const profileRoot = join(root, "browsers");
  for (const slot of custody.slots) for (const system of BrowserSystemIdSchema.options) {
    const profileDirectory = browserClosure.workerDirectory({ profileRoot, slotOrdinal: slot.ordinal, system });
    if (fileStatus(profileDirectory, true) === undefined) continue;
    assertBrowserRoot(root, profileRoot);
    profiles.set(profileDirectory, { profileRoot, profileDirectory, cleanupCompleted: slot.retiredAt !== null });
  }
  if (registry !== undefined) for (const row of registry.roots) {
    if (row.profileId !== registry.profileId || (row.owner.kind !== "command" && row.owner.kind !== "workflow-host")) continue;
    const profileRoot = join(registry.machineRoot, row.profileRoot), profileDirectory = join(registry.machineRoot, row.directory);
    const leaves = row.owner.kind === "command" ? [join("commands", "sharepoint")] : WORKFLOW_BROWSER_DIRECTORIES;
    assertBrowserRoot(root, profileRoot);
    if (!configuredBrowserRoots(root, custody, savedBrowserRoot).includes(profileRoot) || !leaves.some(leaf => profileDirectory === join(profileRoot, leaf))
      || profiles.has(profileDirectory)) throw new Error('profile-inventory-browser-membership-unavailable');
    profiles.set(profileDirectory, { profileRoot, profileDirectory, cleanupCompleted: row.launch.state === 'closed' && row.native === undefined });
  }
  return [...profiles.values()];
}

export function assertRetainedProfileBrowserRoot(admissionInput: RuntimeAdmission, path: string): void {
  const admission = requireRuntimeAdmission(admissionInput), root = admission.stateRoot;
  assertBrowserRoot(root, path);
  admission.checks.assertStateRoot(path);
}

function assertBrowserRoot(root: string, path: string): void {
  const child = relative(root, path);
  if (!isAbsolute(path) || resolve(path) !== path || child === "" || child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child)) throw new ProfileBrowserRootRefusalError();
  if (["credentials", "backups", "artifacts", "logs", "scratch", "state.db", "state.db-wal", "state.db-shm", ...PROFILE_LOG_FILES].includes(child.split(sep)[0] ?? "")) throw new ProfileBrowserRootRefusalError();
  for (let current = path;; current = dirname(current)) {
    const info = fileStatus(current, true);
    if (info !== undefined && (!info.isDirectory() || info.isSymbolicLink() || privatePathRejects(current, info, "group-write"))) throw new ProfileBrowserRootRefusalError();
    if (current === root) break;
  }
}

export function assertStoppedProfileResourcesClosed(facts: Pick<ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]>, "duoLeases" | "exclusiveSessionLeases">) {
  if (facts.exclusiveSessionLeases.some(lease => lease.releasedAt === null)
    || facts.duoLeases.some(lease => lease.state === "held")) throw new Error("credential-maintenance-custody-unproved");
}

export function assertCredentialCopyResourcesClosed(facts: ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]>) {
  assertStoppedProfileResourcesClosed(facts);
  if (facts.unreadableWriteRunIds !== undefined
    || facts.writeIntents.some(intent => intent.status !== "committed" && intent.status !== "observed-present") || facts.pendingArtifacts.length > 0
    || facts.runs.some(run => run.lifecycle.state !== "terminal")) throw new Error("credential-maintenance-custody-unproved");
}

type WriteCustody = Pick<CredentialMembershipCustody, "runs" | "writeIntents" | "provedAbsentWriteAttempts">;

function ownsWrite(run: WriteCustody["runs"][number], intent: WriteCustody["writeIntents"][number]) {
  return "runId" in intent && run.envelope.runId === intent.runId && run.envelope.workflow === intent.workflowId
    && run.envelope.itemId === intent.itemId && run.envelope.attempt === intent.runAttempt;
}

export function logoutBlockingWrites(facts: WriteCustody) {
  return facts.writeIntents.filter(intent => intent.status !== "committed" && intent.status !== "observed-present"
    && !(intent.status === "retryable" && facts.runs.some(run => ownsWrite(run, intent) && endedWithProof(facts, run, intent))));
}

export function assertLogoutResourcesClosed(facts: CredentialMembershipCustody) {
  assertCredentialCopyResourcesClosed({ ...facts, runs: facts.runs.filter(run => run.pause?.state !== "paused"),
    writeIntents: logoutBlockingWrites(facts) });
}

export function stoppedAbsenceProofs(writeAttempts: ReturnType<typeof timelineEvidenceRepositories>["writeAttempts"], intents: WriteCustody["writeIntents"]) {
  return intents.flatMap(intent => intent.status === "retryable" && provesSettledAbsence(intent, writeAttempts.get(intent.currentAttemptId))
    ? [intent.currentAttemptId] : []);
}

export function hasUnresolvedDeletionWrite(path: string): boolean {
  return withReadonlyAuthoritySnapshot(path, database => {
    const unresolved = readUnresolvedRestoreWrites(database);
    if (unresolved.length === 0) return false;
    const { writeIntents, writeAttempts } = timelineEvidenceRepositories(database);
    const intents = unresolved.flatMap(id => {
      const intent = writeIntents.get(id);
      if (intent?.status !== "retryable") return [];
      if (intent.resolution !== undefined) authenticateStoredWriteResolution(database, intent);
      return [intent];
    });
    if (intents.length !== unresolved.length) return true;
    const runs = Array.from(readRunPages(database), runRecordFromRow);
    return runs.some(run => run.lifecycle.state === "parked-write")
      || logoutBlockingWrites({ runs, writeIntents: intents, provedAbsentWriteAttempts: stoppedAbsenceProofs(writeAttempts, intents) }).length > 0;
  });
}

function endedWithProof(facts: Pick<CredentialMembershipCustody, "failedReadBackWriteAttempts" | "provedAbsentWriteAttempts">,
  { lifecycle }: CredentialMembershipCustody["runs"][number], intent: CredentialMembershipCustody["writeIntents"][number]): boolean {
  if (lifecycle.state !== "terminal") return false;
  if (intent.status === "retryable") return facts.provedAbsentWriteAttempts?.includes(intent.currentAttemptId) === true;
  return lifecycle.outcome === "failed" && intent.status === "parked" && intent.recheck === undefined
    && facts.failedReadBackWriteAttempts?.includes(intent.currentAttemptId) === true;
}

function endsAtNextClaim(facts: Pick<CredentialMembershipCustody, "recordedEndingWriteAttempts">,
  { lifecycle, pause }: CredentialMembershipCustody["runs"][number], intent: CredentialMembershipCustody["writeIntents"][number]): boolean {
  return lifecycle.state === "queued" && pause?.state === "paused" && intent.status === "parked" && intent.recheck !== undefined
    && facts.recordedEndingWriteAttempts?.includes(intent.currentAttemptId) === true;
}

function cancelledWithProof(authority: AuthorityDatabase["authority"] | undefined, run: CredentialMembershipCustody["runs"][number],
  intent: CredentialMembershipCustody["writeIntents"][number]): boolean {
  if (authority === undefined || run.lifecycle.state !== "terminal" || run.lifecycle.outcome !== "cancelled"
    || intent.status !== "parked" || intent.recheck !== undefined) return false;
  const current = authority.runs.get(run.envelope.runId);
  if (current?.version !== run.version) return false;
  const saved = cancelledSave(authority, current);
  return saved?.intent.currentAttemptId === intent.currentAttemptId && saved.intent.writeIntentId === intent.writeIntentId
    && saved.intent.generation === intent.generation && authority.dependencies.cancellationOutcome(intent.runId).cancelledBy === "operator";
}

export function assertShutdownResourcesClosed(facts: CredentialMembershipCustody, authority?: AuthorityDatabase["authority"]) {
  assertStoppedProfileResourcesClosed(facts);
  const unresolved = facts.writeIntents.filter(intent => intent.status !== "committed" && intent.status !== "observed-present");
  const owns = (run: typeof facts.runs[number], intent: typeof unresolved[number]) => ownsWrite(run, intent)
    && ((run.lifecycle.state === "parked-write" && run.lifecycle.writeIntentId === intent.writeIntentId
      && run.lifecycle.intentGeneration === intent.generation)
      || endedWithProof(facts, run, intent) || endsAtNextClaim(facts, run, intent) || cancelledWithProof(authority, run, intent));
  if (facts.unreadableWriteRunIds !== undefined || facts.pendingArtifacts.length > 0 || facts.runs.some(run => runClaim(run) !== undefined
    || run.lifecycle.state !== "terminal" && run.pause?.state !== "paused" && run.lifecycle.state !== "parked-write"
    || run.lifecycle.state === "parked-write" && !unresolved.some(intent => owns(run, intent)))
    || unresolved.some(intent => !facts.runs.some(run => owns(run, intent)))) {
    throw new Error("profile-shutdown-custody-unproved");
  }
}
