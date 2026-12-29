import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CURRENT_AUTHORITY_SCHEMA_VERSION, OPENABLE_AUTHORITY_SCHEMA_VERSIONS, type OpenableAuthoritySchemaVersion } from "../../../../models/config/authority-schema-versions.js";
import { SignUpOperationSchema, type ProfileDatabaseBinding } from "../../../../models/profiles/profile.js";
import { ensureChildDirectory, noSymlinkAncestry, outermostOperationProof, PROFILE_CUSTODY_PROOF, readPrivateFile, type DirectoryIdentity } from "../../configuration/credential-safe-file.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { readLiveAuthorityMeta, readSeededAuthorityMeta } from "../../sqlite/live-authority-read.js";
import { assertCanonicalProfileBinding, assertLiveProfileDatabaseBinding, assertProfileRestoreDatabaseBinding, readProfileDatabaseBinding } from "../../sqlite/profile-local-databases.js";
import { AuthoritySourceChangedError } from "../../sqlite/readonly-authority-snapshot.js";
import type { RuntimeAdmission } from "../admission.js";
import { assertInstallationLease, type InstallationLease, type ProfilePublicationRead } from "../installation.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { admittedLoss } from "../lost-store.js";
import { requireStoreWitness, storeOwner } from "../stopped-store-witness.js";
import { recordOf, type AdmissionAuthority, type IssueAdmission } from "./admission-record.js";
import { readLaneFacet } from "./liveness-scope.js";
import { assertMachineRuntime, exclusiveInstallationLease } from "./machine-lease.js";
import { captureProfileAccess, captureSettlementAccess, type ProfileAccess } from "./profile-access.js";
import { registrationMembers } from "./profile-registration.js";
import { profileRestoreCustody } from "./profile-restore.js";

type ProfileIssueOptions = Readonly<{
  maintenance?: OfflineMaintenanceOperation;
  publication?: boolean;
  seeded?: true;
  stoppedPurpose?: "repair" | "backup" | "settings";
}>;

function admitProfilePublication(machine: RuntimeAdmission, issue: IssueAdmission, operationId: string): RuntimeAdmission {
  assertMachineRuntime(machine);
  if (!(machine.lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-publication-controller-required");
  const id = z.uuid().parse(operationId), file = readPrivateFile(join(recordOf(machine).stateRoot, "machine", "operations", `${id}.json`), { label: "lock", maxBytes: 1_048_576 });
  if (file === undefined) throw new Error("profile-publication-operation-required");
  const operation = SignUpOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
  if (operation.operationId !== id || operation.phase !== "publishing" || !operation.workspace && operation.onboarding?.finish === undefined
    || operation.onboarding?.abort !== undefined || operation.credentials.phase !== "ready") throw new Error("profile-publication-operation-required");
  const access = captureProfileAccess(machine, operation.profileId);
  if (access.phase !== "setup") throw new Error("profile-publication-operation-required");
  return admitProfile(machine, issue, access, { publication: true });
}

function admitProfileAbort(machine: RuntimeAdmission, issue: IssueAdmission, operationId: string): RuntimeAdmission {
  assertMachineRuntime(machine);
  if (!(machine.lifetime instanceof RuntimeLifetimeLock)) throw new Error("profile-abort-controller-required");
  const id = z.uuid().parse(operationId), file = readPrivateFile(join(recordOf(machine).stateRoot, "machine", "operations", `${id}.json`), { label: "lock", maxBytes: 1_048_576 });
  if (file === undefined) throw new Error("profile-abort-operation-required");
  const operation = SignUpOperationSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
  if (operation.operationId !== id || operation.phase !== "applying" || operation.onboarding?.abort === undefined
    || operation.onboarding.finish !== undefined) throw new Error("profile-abort-operation-required");
  const access = captureProfileAccess(machine, operation.profileId);
  if (access.phase !== "setup") throw new Error("profile-abort-operation-required");
  return admitProfile(machine, issue, access, { publication: true });
}

function admitStoppedProfile(machine: RuntimeAdmission, issue: IssueAdmission, profileId: string, maintenance: OfflineMaintenanceOperation): RuntimeAdmission {
  machine.checks.assertExclusive(); machine.machine.assertOfflineMaintenance(maintenance);
  const access = captureProfileAccess(machine, profileId);
  if (access.phase !== "runtime") throw new Error("profile-onboarding-incomplete");
  access.verify("runtime");
  return admitProfile(machine, issue, access, { maintenance });
}

function admitStoppedProfileSettingsUpgrade(machine: RuntimeAdmission, issue: IssueAdmission, profileId: string, maintenance: OfflineMaintenanceOperation): RuntimeAdmission {
  machine.checks.assertExclusive(); machine.machine.assertOfflineMaintenance(maintenance);
  const access = captureProfileAccess(machine, profileId);
  if (access.phase !== "runtime") throw new Error("profile-onboarding-incomplete");
  return admitProfile(machine, issue, access, { maintenance, stoppedPurpose: "settings" });
}

function admitStoppedProfileBackup(machine: RuntimeAdmission, issue: IssueAdmission, profileId: string, maintenance: OfflineMaintenanceOperation): RuntimeAdmission {
  machine.checks.assertExclusive(); machine.machine.assertOfflineMaintenance(maintenance);
  assertMaintenanceCustodyAvailable("backup");
  const access = captureProfileAccess(machine, profileId);
  if (access.phase !== "runtime") throw new Error("profile-onboarding-incomplete");
  return admitProfile(machine, issue, access, { maintenance, stoppedPurpose: "backup" });
}

function admitStoppedProfileRepair(machine: RuntimeAdmission, issue: IssueAdmission, profileId: string, maintenance: OfflineMaintenanceOperation): RuntimeAdmission {
  machine.checks.assertExclusive(); machine.machine.assertOfflineMaintenance(maintenance);
  const registry = machine.readProfileRegistry();
  if (!registry.profiles.some(row => row.profileId === profileId && row.lifecycle === "ready" && row.credentialState === "saved")) throw new Error("profile-repair-registration-required");
  return admitProfile(machine, issue, captureProfileAccess(machine, profileId), { maintenance, stoppedPurpose: "repair" });
}

function assertStoppedStartupRecoveryDatabase(self: RuntimeAdmission, path: string): void {
  const r = recordOf(self);
  if (r.scope !== "profile-maintenance" || r.repairSchemaVersion !== CURRENT_AUTHORITY_SCHEMA_VERSION
    || path !== join(r.stateRoot, "state.db")) throw new Error("startup-recovery-admission-required");
  self.stopped.assertStoppedProfile(self.machine.maintenanceOperation());
}

function verifyStoppedClaim(machine: RuntimeAdmission, claim: ProfileAccess, stoppedPurpose: ProfileIssueOptions["stoppedPurpose"]): void {
  if (stoppedPurpose !== "settings") {
    claim.verify(stoppedPurpose === "repair" ? "repair" : stoppedPurpose === undefined ? "runtime" : "issue");
    return;
  }
  claim.verify("custody");
  const row = machine.readProfileRegistry().profiles.find(row => row.profileId === claim.profileId);
  if (row?.lifecycle !== "ready" || row.credentialState !== "saved" || (row.registration.onboardingCompletion === undefined && !row.registration.workspace)) throw new Error("profile-settings-upgrade-registration-changed");
}

type SeedImage = ReturnType<typeof readSeededAuthorityMeta>;
const seededImages = new WeakMap<RuntimeAdmission, SeedImage>();
type ProfileDatabaseProof = Readonly<{ repairSchema?: OpenableAuthoritySchemaVersion; seed?: SeedImage }>;

function verifyProfileDatabase(machine: RuntimeAdmission, root: string, claim: ProfileAccess, options: ProfileIssueOptions): ProfileDatabaseProof {
  const { maintenance, publication, stoppedPurpose } = options;
  const path = join(root, "state.db");
  const binding = (): ProfileDatabaseBinding => ({ installationId: machine.locator.installationId, profileId: claim.profileId });
  if (options.seeded) {
    if (claim.phase !== "runtime") throw new Error("seeded-profile-not-ready");
    let seed: SeedImage | undefined;
    requireStoreWitness(storeOwner(machine, claim.profileId), path, source => {
      seed = readSeededAuthorityMeta(source, binding());
      return seed.meta;
    });
    if (!seed) throw new Error("seeded-authority-copy-required");
    return { seed };
  } else if (claim.phase === "setup" && !publication) {
    const base = recordOf(machine).stateRoot;
    ensureChildDirectory(base, join(base, "profiles"), "profiles", { creationMode: 0o700, requiredMode: 0o700 });
    ensureChildDirectory(join(base, "profiles"), root, "profile", { creationMode: 0o700, requiredMode: 0o700 });
    ensureChildDirectory(root, join(root, "artifacts"), "profile artifacts", { creationMode: 0o700, requiredMode: 0o700 });
    if (existsSync(path) && readProfileDatabaseBinding(path).state === "bound") assertCanonicalProfileBinding(path, binding());
  } else if (stoppedPurpose === "repair") {
    if (admittedLoss(machine, claim.profileId, maintenance)) return {};
    assertProfileRestoreDatabaseBinding(path, binding());
    return { repairSchema: z.literal(OPENABLE_AUTHORITY_SCHEMA_VERSIONS).parse(readProfileDatabaseBinding(path).schemaVersion) };
  } else if (!publication && claim.phase === "runtime") {
    assertLiveProfileDatabaseBinding(path, binding(), maintenance !== undefined);
    if (!maintenance) requireStoreWitness(storeOwner(machine, claim.profileId), path, readLiveAuthorityMeta);
  } else if (!publication) {
    assertCanonicalProfileBinding(path, binding());
  }
  return {};
}

function assertClaimCustody(claim: ProfileAccess, root: string, ancestry: Map<string, DirectoryIdentity>, publication?: ProfilePublicationRead): void {
  const proof = outermostOperationProof();
  const verified = proof?.slots.get(PROFILE_CUSTODY_PROOF);
  if (verified instanceof WeakSet && verified.has(claim)) return;
  if (!noSymlinkAncestry(root, ancestry)) throw new Error("profile-storage-root-disappeared");
  claim.verify("custody", publication);
  if (proof === undefined) return;
  if (verified instanceof WeakSet) verified.add(claim);
  else proof.slots.set(PROFILE_CUSTODY_PROOF, new WeakSet([claim]));
}

function profileAuthority(machine: RuntimeAdmission, root: string, claim: ProfileAccess, options: ProfileIssueOptions & ProfileDatabaseProof): AdmissionAuthority {
  const { maintenance, stoppedPurpose } = options;
  const ancestry = new Map<string, DirectoryIdentity>();
  noSymlinkAncestry(root, ancestry);
  const { custody, authority } = profileRestoreCustody(machine, claim.profileId, admittedLoss(machine, claim.profileId, maintenance));
  const lease = recordOf(machine).authority as InstallationLease;
  assertInstallationLease(lease);
  return {
    ...authority,
    assertHeld: publication => {
      machine.assertLive();
      if (custody.settled) throw new Error("profile-restore-context-expired");
      if (maintenance !== undefined) machine.machine.assertOfflineMaintenance(maintenance);
      if (custody.pending !== undefined) {
        exclusiveInstallationLease(machine).assertProfileRestoreHeld(custody.pending.input, custody.pending.restore);
        return;
      }
      if (maintenance !== undefined) verifyStoppedClaim(machine, claim, stoppedPurpose);
      assertClaimCustody(claim, root, ancestry, publication);
    },
    assertProfileRuntime: publication => {
      if (custody.pending !== undefined || custody.settled) throw new Error("profile-restore-runtime-refused");
      if (stoppedPurpose === "settings" || stoppedPurpose === "repair") verifyStoppedClaim(machine, claim, stoppedPurpose);
      else claim.verify(stoppedPurpose === undefined ? "runtime" : "issue", publication);
      options.seed?.assertCurrent();
    },
    observeDashboardReadCustody: path => {
      const unchanged = lease.observeDashboardReadCustody(path);
      if (unchanged === undefined) return undefined;
      return () => {
        if (custody.pending !== undefined || custody.settled) throw new Error("profile-restore-runtime-refused");
        return unchanged();
      };
    },
    assertPendingLogoutCustody: operationId => {
      machine.assertLive();
      if (custody.settled) throw new Error("profile-restore-context-expired");
      if (custody.pending !== undefined) {
        exclusiveInstallationLease(machine).assertProfileRestoreHeld(custody.pending.input, custody.pending.restore);
      } else if (!noSymlinkAncestry(root, ancestry)) throw new Error("profile-storage-root-disappeared");
      if (claim.phase !== "settlement" || claim.operationId !== operationId) throw new Error("profile-settlement-operation-unavailable");
    },
    readInstallationContext: () => machine.readInstallationContext(),
    release() {},
  };
}

function admitProfile(machine: RuntimeAdmission, issue: IssueAdmission, claim: ProfileAccess, options: ProfileIssueOptions = {}): RuntimeAdmission {
  const { maintenance, publication, stoppedPurpose } = options;
  machine.assertWritable();
  const r = recordOf(machine);
  if (r.scope !== "installation") throw new Error("profile-machine-authority-required");
  if (maintenance !== undefined) {
    machine.machine.assertOfflineMaintenance(maintenance);
    verifyStoppedClaim(machine, claim, stoppedPurpose);
  } else claim.verify(publication ? "custody" : "issue");
  const root = join(r.stateRoot, "profiles", claim.profileId);
  machine.checks.assertStateRoot(root);
  const proof = verifyProfileDatabase(machine, root, claim, options);
  const authority = profileAuthority(machine, root, claim, { ...options, ...proof });
  const admitted = issue({
    authority, stateRoot: root, artifactRoot: join(root, "artifacts"), authorityDatabasePaths: [join(root, "state.db")],
    scope: maintenance !== undefined ? "profile-maintenance" : claim.phase === "setup" ? "profile-initialization" : claim.phase === "settlement" ? "profile-settlement" : "profile",
    mode: r.mode, locator: r.locator, binding: { installationId: machine.locator.installationId, profileId: claim.profileId }, profileParent: machine,
  });
  const admittedRecord = recordOf(admitted);
  if (proof.seed) seededImages.set(admitted, proof.seed);
  admittedRecord.repairSchemaVersion = proof.repairSchema;
  if (stoppedPurpose === "settings") admittedRecord.protectedSettingsUpgrade = { kind: "inspection" };
  return admitted;
}

export type AdmissionProfiles = ReturnType<typeof createProfiles>;

export function createProfiles(self: RuntimeAdmission, issue: IssueAdmission) {
  const profiles = {
    admitProfile: (profileId: string) => {
      assertMachineRuntime(self);
      return admitProfile(self, issue, captureProfileAccess(self, profileId));
    },
    assertSeededPreview(files: SeedImage["files"]) {
      self.assertProfileRuntime();
      const seed = seededImages.get(self);
      if (!seed) throw new Error("seeded-authority-copy-required");
      if (files.main !== seed.files.main || files.wal !== seed.files.wal) throw new AuthoritySourceChangedError();
      return seed.meta.authority_generation;
    },
    admitSeededProfile: (profileId: string) => {
      assertMachineRuntime(self);
      try { return admitProfile(self, issue, captureProfileAccess(self, profileId), { seeded: true }); }
      catch (error) {
        self.retainSourceClosure(error);
        throw error;
      }
    },
    admitProfilePublication: (operationId: string) => admitProfilePublication(self, issue, operationId),
    admitProfileAbort: (operationId: string) => admitProfileAbort(self, issue, operationId),
    admitStoppedProfile: (profileId: string, operation: OfflineMaintenanceOperation) => admitStoppedProfile(self, issue, profileId, operation),
    admitStoppedProfileSettingsUpgrade: (profileId: string, operation: OfflineMaintenanceOperation) => admitStoppedProfileSettingsUpgrade(self, issue, profileId, operation),
    admitStoppedProfileBackup: (profileId: string, operation: OfflineMaintenanceOperation) => admitStoppedProfileBackup(self, issue, profileId, operation),
    admitProfileSettlement: (operationId: string) => admitProfile(self, issue, captureSettlementAccess(self, operationId)),
    admitStoppedProfileRepair: (profileId: string, operation: OfflineMaintenanceOperation) => admitStoppedProfileRepair(self, issue, profileId, operation),
    assertStoppedStartupRecoveryDatabase: (path: string) => assertStoppedStartupRecoveryDatabase(self, path),
    ...registrationMembers(self),
  };
  return Object.freeze(recordOf(self).scope === "read-lane" ? readLaneFacet(profiles) : profiles);
}
