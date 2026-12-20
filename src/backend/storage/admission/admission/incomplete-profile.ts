import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { ProfileVerifierDocumentSchema, SignUpOperationSchema, type ProfileRegistryDocument, type SignUpOperation } from "../../../../models/profiles/profile.js";
import type { Clock } from "../../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { captureStoppedIncompleteCredentials } from "../../configuration/canonical-credential-store.js";
import { noSymlinkAncestry, readPrivateFile, unpublishedDraftAbortMembership, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { authenticateDocument } from "../../configuration/credential-store.js";
import { emailKey, passwordMatches } from "../../configuration/synthetic-verifier.js";
import { PROFILE_LOG_FILES } from "../../events/log-mutations.js";
import { profileAuthorityFileWitnesses } from "../../maintenance/existing-data-backup-files.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../../source-closure.js";
import { assertCanonicalProfileBinding, assertExistingLogPair } from "../../sqlite/profile-local-databases.js";
import type { RuntimeAdmission } from "../admission.js";
import { assertStoppedMachineMaintenance, type InstallationLease } from "../installation.js";
import { recordOf, type IssueAdmission } from "./admission-record.js";
import { stoppedMachineMaintenance } from "./machine-lease.js";

type BrowserProfileProbeFactory = import("../../browser-roots.js").BrowserProfileProbeFactory;
type RegistryRow = ProfileRegistryDocument["profiles"][number];
type Captured = ReturnType<typeof captureStoppedIncompleteCredentials>;
type Document = ReturnType<typeof authenticateDocument>;

const COPY_MEMBERS = ["", "credentials", "credentials/protected.json", "credentials/chatgpt-account.json", "artifacts", "state.db", "state.db-wal", "state.db-shm", "state.db-journal"];

function forStoppedIncompleteProfileInventory(self: RuntimeAdmission, issue: IssueAdmission, profileId: string): RuntimeAdmission {
  const { lease, restore } = stoppedMachineMaintenance(self);
  const id = z.uuid().parse(profileId), document = lease.readProfileRegistry();
  const row = document.profiles.find(profile => profile.profileId === id);
  if (row === undefined || (row.registration.onboardingCompletion !== undefined || row.registration.workspace)) throw new Error("profile-incomplete-publication-required");
  const source = canonicalJsonStringify(document), root = join(recordOf(self).stateRoot, "profiles", id);
  const binding = { installationId: self.locator.installationId, profileId: id };
  const ancestry = new Map<string, DirectoryIdentity>();
  noSymlinkAncestry(root, ancestry);
  const assertHeld = () => {
    self.assertLive(); assertStoppedMachineMaintenance(lease, restore);
    if (canonicalJsonStringify(lease.readProfileRegistry()) !== source || !noSymlinkAncestry(root, ancestry)) throw new Error("profile-incomplete-publication-changed");
    assertCanonicalProfileBinding(join(root, "state.db"), binding);
  };
  assertHeld();
  return issue({ authority: { assertHeld, release() {}, readInstallationContext: () => self.readInstallationContext() },
    stateRoot: root, artifactRoot: join(root, "artifacts"), authorityDatabasePaths: [join(root, "state.db")], scope: "stopped-incomplete-profile-inventory",
    mode: "exclusive", locator: recordOf(self).locator, binding, profileParent: self });
}

function assertStoppedIncompleteProfileInventory(self: RuntimeAdmission): void {
  self.assertLive();
  if (recordOf(self).scope !== "stopped-incomplete-profile-inventory") throw new Error("profile-incomplete-inventory-purpose-required");
}

function incompleteRow(self: RuntimeAdmission, lease: InstallationLease): RegistryRow {
  const row = lease.readProfileRegistry().profiles.find(profile => profile.profileId === self.profileBinding.profileId);
  if (row === undefined || (row.registration.onboardingCompletion !== undefined || row.registration.workspace) || row.duoState !== "not-set-up" || row.lifecycle !== "ready"
    || row.credentialState !== "saved" || row.migratedFromLegacy !== undefined) throw new Error("profile-incomplete-publication-required");
  return row;
}

function originalApply(self: RuntimeAdmission, row: RegistryRow) {
  const captured = captureStoppedIncompleteCredentials(self), document = authenticateDocument(captured.record.value);
  if (captured.record.revision !== document.record.revision || document.latestRequest?.kind !== "apply"
    || document.record.revision !== row.registration.credentialRevision || document.history.length !== 1
    || document.retiredLegacy.commandIds.length !== 0 || document.retiredLegacy.writeIds.length !== 0 || document.retiredLegacy.valueIds.length !== 0) throw new Error("profile-incomplete-original-apply-required");
  const request = document.latestRequest.request;
  if (request.commandId !== row.registration.commandId || request.writeId !== row.registration.writeId) throw new Error("profile-incomplete-original-apply-required");
  return { captured, document, request };
}

function verifiedEmailKey(machineRoot: string, row: RegistryRow, document: Document): string {
  const verifiers = readPrivateFile(join(machineRoot, "machine", "profile-verifiers.json"), { label: "lock", maxBytes: 1_048_576 });
  if (verifiers === undefined) throw new Error("profile-incomplete-verifier-required");
  const verifier = ProfileVerifierDocumentSchema.parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(verifiers.bytes))).profiles.find(profile => profile.profileId === row.profileId);
  const pepper = readPrivateFile(join(machineRoot, "machine", "profile-pepper"), { label: "lock", maxBytes: 32 });
  const email = document.record.entries.ucpathUserId?.value, password = document.record.entries.ucpathPassword?.value;
  if (pepper === undefined || pepper.bytes.length !== 32 || verifier === undefined || email === undefined || password === undefined
    || emailKey(pepper.bytes, email) !== verifier.emailKey || !passwordMatches(password, verifier)) throw new Error("profile-incomplete-verifier-binding-mismatch");
  return verifier.emailKey;
}

function incompleteMembership(self: RuntimeAdmission) {
  const membership = unpublishedDraftAbortMembership(self.stateRoot);
  const allowed = new Set([...COPY_MEMBERS, ...PROFILE_LOG_FILES]);
  if (membership.some(entry => PROFILE_LOG_FILES.includes(entry.path))) assertExistingLogPair(self.stateRoot, self.profileBinding, "stopped");
  if (membership.some(entry => !allowed.has(entry.path)) || membership.some(entry => entry.path === "artifacts" && !entry.directory)) throw new Error("profile-incomplete-copy-membership-unproved");
  return membership;
}

type SignUpInput = Readonly<{ row: RegistryRow; captured: Captured; request: ReturnType<typeof originalApply>["request"]; key: string; expected: SignUpOperation | undefined }>;

function incompleteSignUp({ row, captured, request, key, expected }: SignUpInput): SignUpOperation {
  return SignUpOperationSchema.parse({ schemaVersion: 2, kind: "sign-up", operationId: row.registration.operationId, profileId: row.profileId,
    commandId: request.commandId, writeId: request.writeId, emailKey: key, firstName: row.firstName, lastName: row.lastName,
    createdAt: request.updatedAt, commandFingerprint: request.commandFingerprint, expectedRevision: request.expectedRevision,
    credentials: { operationId: row.registration.operationId, keyId: captured.keyId, generation: captured.generation, phase: "ready", protectedRevision: captured.record.revision },
    onboarding: { accountId: expected?.onboarding?.accountId ?? randomUUID(), generation: 1, attempts: [] }, phase: "applying" });
}

function readRegistration(self: RuntimeAdmission, lease: InstallationLease, expected: SignUpOperation | undefined) {
  assertStoppedIncompleteProfileInventory(self);
  const parent = recordOf(self).profileParent;
  if (parent === undefined || recordOf(parent).authority !== lease) throw new Error("profile-incomplete-owner-mismatch");
  const row = incompleteRow(self, lease);
  const { captured, document, request } = originalApply(self, row);
  const key = verifiedEmailKey(parent.stateRoot, row, document);
  const membership = incompleteMembership(self);
  const operation = incompleteSignUp({ row, captured, request, key, expected });
  if (expected !== undefined && canonicalJsonStringify(operation) !== canonicalJsonStringify(expected)) throw new Error("profile-incomplete-source-changed");
  return { operation, credentials: captured.credentials, membership, databases: profileAuthorityFileWitnesses(self.stateRoot) };
}

function readIncompleteProfileRegistration(self: RuntimeAdmission, lease: InstallationLease, expected?: SignUpOperation) {
  try { return readRegistration(self, lease, expected); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) { self.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: self }); }
    throw error;
  }
}

async function reclassifyIncompleteProfileAsDraft(self: RuntimeAdmission, issue: IssueAdmission, profileId: string): Promise<void> {
  const { AuthorityDatabase } = await import("../../sqlite/authority-database.js");
  const { lease, restore } = stoppedMachineMaintenance(self);
  if (lease.resumeIncompleteProfileDraft(profileId, restore)) return;
  const admission = forStoppedIncompleteProfileInventory(self, issue, profileId);
  try {
    if (!AuthorityDatabase.stopped.readIncompleteOnboardingInventory(admission).empty) throw new Error("profile-incomplete-activity-present");
    lease.reclassifyIncompleteProfile(admission);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { self.retainSourceClosure(error); admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { owner: self, admission } }); throw error; }
    throw error;
  } finally { admission.release(); }
}

async function upgradeBrowserRoots(self: RuntimeAdmission, createProbe: BrowserProfileProbeFactory, clock: Clock): Promise<"current" | "upgraded" | "deferred"> {
  const { lease, restore } = stoppedMachineMaintenance(self);
  const { upgradeBrowserRoots: upgrade } = await import("../../maintenance/browser-root-upgrade.js");
  return upgrade(lease, restore, createProbe, clock);
}

export function incompleteProfileMembers(self: RuntimeAdmission, issue: IssueAdmission) {
  return {
    forStoppedIncompleteProfileInventory: (profileId: string) => forStoppedIncompleteProfileInventory(self, issue, profileId),
    readIncompleteProfileRegistration: (lease: InstallationLease, expected?: SignUpOperation) => readIncompleteProfileRegistration(self, lease, expected),
    reclassifyIncompleteProfileAsDraft: (profileId: string) => reclassifyIncompleteProfileAsDraft(self, issue, profileId),
    assertStoppedIncompleteProfileInventory: () => { assertStoppedIncompleteProfileInventory(self); },
    upgradeBrowserRoots: (createProbe: BrowserProfileProbeFactory, clock: Clock) => upgradeBrowserRoots(self, createProbe, clock),
  };
}
