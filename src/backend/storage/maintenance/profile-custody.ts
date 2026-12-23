import { fileStatus } from "../file-identity.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { WORKFLOW_BROWSER_DIRECTORIES, type StoppedBrowserRoot } from "../browser-root-contract.js";
import { dirname,isAbsolute,join,relative,resolve,sep } from "node:path";
import { ProfileBrowserRootRefusalError,requireRuntimeAdmission } from "../admission/admission-identity.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { privatePathRejects } from "../private-path.js";
import type { AuthorityDatabase } from "../sqlite/authority-database.js";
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
  if (facts.writeIntents.some(intent => intent.status !== "committed" && intent.status !== "observed-present") || facts.pendingArtifacts.length > 0
    || facts.runs.some(run => run.lifecycle.state !== "terminal")) throw new Error("credential-maintenance-custody-unproved");
}

type CustodyRun = CredentialMembershipCustody["runs"][number];
type CustodySave = CredentialMembershipCustody["writeIntents"][number];

function ownsSave({ envelope }: CustodyRun, intent: CustodySave): boolean {
  return "runId" in intent && envelope.runId === intent.runId && envelope.workflow === intent.workflowId
    && envelope.itemId === intent.itemId && envelope.attempt === intent.runAttempt;
}

function endedWithProof(facts: Pick<CredentialMembershipCustody, "failedReadBackWriteAttempts" | "provedAbsentWriteAttempts">,
  { lifecycle }: CustodyRun, intent: CustodySave): boolean {
  if (lifecycle.state !== "terminal") return false;
  if (intent.status === "retryable") return facts.provedAbsentWriteAttempts?.includes(intent.currentAttemptId) === true;
  return lifecycle.outcome === "failed" && intent.status === "parked" && intent.recheck === undefined
    && facts.failedReadBackWriteAttempts?.includes(intent.currentAttemptId) === true;
}

export function savesWithoutProof(facts: Pick<CredentialMembershipCustody,
  "runs" | "writeIntents" | "failedReadBackWriteAttempts" | "provedAbsentWriteAttempts">): readonly CustodySave[] {
  return facts.writeIntents.filter(intent => intent.status !== "committed" && intent.status !== "observed-present"
    && !facts.runs.some(run => ownsSave(run, intent) && endedWithProof(facts, run, intent)));
}

export function assertLogoutResourcesClosed(facts: CredentialMembershipCustody) {
  assertCredentialCopyResourcesClosed({ ...facts, runs: facts.runs.filter(run => run.pause?.state !== "paused"),
    writeIntents: [...savesWithoutProof(facts)] });
}

function parkedOnSave(run: CustodyRun, intent: CustodySave): boolean {
  return ownsSave(run, intent) && run.lifecycle.state === "parked-write"
    && run.lifecycle.writeIntentId === intent.writeIntentId && run.lifecycle.intentGeneration === intent.generation;
}

export function assertShutdownResourcesClosed(facts: CredentialMembershipCustody) {
  assertStoppedProfileResourcesClosed(facts);
  const unproved = savesWithoutProof(facts);
  if (facts.pendingArtifacts.length > 0 || facts.runs.some(run => runClaim(run) !== undefined
    || run.lifecycle.state !== "terminal" && run.pause?.state !== "paused" && run.lifecycle.state !== "parked-write"
    || run.lifecycle.state === "parked-write" && !unproved.some(intent => parkedOnSave(run, intent)))
    || unproved.some(intent => !facts.runs.some(run => parkedOnSave(run, intent)))) {
    throw new Error("profile-shutdown-custody-unproved");
  }
}
