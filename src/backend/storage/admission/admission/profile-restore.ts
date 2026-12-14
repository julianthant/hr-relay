import { join } from "node:path";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../../rules/validation/immutability.js";
import { captureStoppedCanonicalCredentialHead } from "../../configuration/canonical-credential-store.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import type { RuntimeAdmission } from "../admission.js";
import type { AuthorityRestoreInput, AuthorityRestoreVerifier } from "../installation.js";
import { AuthorityRestoreInputSchema } from "../installation-recovery.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { recordOf, type AdmissionAuthority, type IssueAdmission } from "./admission-record.js";
import { readLaneFacet } from "./liveness-scope.js";
import { exclusiveInstallationLease } from "./machine-lease.js";

type RestoreOperation = { input: AuthorityRestoreInput; restore: OfflineMaintenanceOperation };

type ProfileRestoreCustody = {
  pending: RestoreOperation | undefined;
  settled: boolean;
};

function assertRestoreBinding(custody: ProfileRestoreCustody, input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void {
  const pending = custody.pending;
  if (pending === undefined || pending.restore !== restore || canonicalJsonStringify(pending.input) !== canonicalJsonStringify(input)) {
    throw new Error("profile-restore-custody-mismatch");
  }
}

export function profileRestoreCustody(machine: RuntimeAdmission, profileId: string, loss: AuthorityRestoreInput["profile"]["loss"]) {
  const custody: ProfileRestoreCustody = { pending: undefined, settled: false };
  const authority = {
    captureRestoreContext: credentials => exclusiveInstallationLease(machine).captureProfileRestore(profileId, credentials, loss),
    beginAuthorityRestore: (input, restore) => {
      if (canonicalJsonStringify(loss ?? null) !== canonicalJsonStringify(input.profile.loss ?? null)
        || input.profile.binding.profileId !== profileId || input.profile.binding.installationId !== machine.locator.installationId) {
        throw new Error("profile-restore-binding-mismatch");
      }
      exclusiveInstallationLease(machine).beginAuthorityRestore(input, restore);
      custody.pending = { input, restore };
    },
    settleAuthorityRestore: (input, verify, restore) => {
      assertRestoreBinding(custody, input, restore);
      exclusiveInstallationLease(machine).settleAuthorityRestore(input, verify, restore);
      custody.settled = true;
    },
    assertAuthorityRestoreCurrent: (input, restore) => {
      assertRestoreBinding(custody, input, restore);
      exclusiveInstallationLease(machine).assertProfileRestoreHeld(input, restore);
    },
    readAuthorityRestore: operationId => {
      if (custody.pending?.input.operationId !== operationId) throw new Error("profile-restore-custody-mismatch");
      return exclusiveInstallationLease(machine).readAuthorityRestore(operationId);
    },
  } satisfies Pick<AdmissionAuthority, "captureRestoreContext" | "beginAuthorityRestore" | "settleAuthorityRestore" | "assertAuthorityRestoreCurrent" | "readAuthorityRestore">;
  const state: Readonly<ProfileRestoreCustody> = custody;
  return { custody: state, authority };
}

function captureProfileRestore(self: RuntimeAdmission, operation: OfflineMaintenanceOperation) {
  self.stopped.assertStoppedProfile(operation);
  assertMaintenanceCustodyAvailable("restore");
  const r = recordOf(self);
  if (r.authority.captureRestoreContext === undefined) throw new Error("profile-restore-authority-required");
  const credentials = captureStoppedCanonicalCredentialHead(self, operation);
  self.stopped.assertStoppedProfile(operation);
  return r.authority.captureRestoreContext(credentials);
}

function beginAuthorityRestore(self: RuntimeAdmission, input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void {
  self.checks.assertExclusive();
  const r = recordOf(self);
  if (r.authority.beginAuthorityRestore === undefined) throw new Error("profile-restore-authority-required");
  r.authority.beginAuthorityRestore(input, restore);
  r.automaticRestore = deepFreeze(AuthorityRestoreInputSchema.parse(input));
}

function settleAuthorityRestore(self: RuntimeAdmission, input: AuthorityRestoreInput, verify: AuthorityRestoreVerifier, restore: OfflineMaintenanceOperation): void {
  self.checks.assertExclusive();
  const { authority } = recordOf(self);
  if (authority.settleAuthorityRestore === undefined) throw new Error("profile-restore-authority-required");
  authority.settleAuthorityRestore(input, verify, restore);
}

function assertAuthorityRestoreCurrent(self: RuntimeAdmission, input: AuthorityRestoreInput, restore: OfflineMaintenanceOperation): void {
  self.checks.assertExclusive();
  const { authority } = recordOf(self);
  if (authority.assertAuthorityRestoreCurrent === undefined) throw new Error("profile-restore-authority-required");
  authority.assertAuthorityRestoreCurrent(input, restore);
}

function readAuthorityRestore(self: RuntimeAdmission, operationId: string): AuthorityRestoreInput {
  self.checks.assertExclusive();
  const { authority } = recordOf(self);
  if (authority.readAuthorityRestore === undefined) throw new Error("profile-restore-authority-required");
  return authority.readAuthorityRestore(operationId);
}

function hasCapturedAuthorityRestore(self: RuntimeAdmission): boolean {
  self.assertLive();
  const r = recordOf(self);
  return r.automaticRestore !== undefined && (r.scope === "profile-restore" || r.scope === "profile-maintenance");
}

function resumeProfileAuthorityRestore(machine: RuntimeAdmission, issue: IssueAdmission, operationId: string, restore: OfflineMaintenanceOperation): RuntimeAdmission {
  const lease = exclusiveInstallationLease(machine);
  const input = lease.readAuthorityRestore(operationId);
  let settled = false;
  const held = () => {
    if (settled) throw new Error("profile-restore-context-expired");
    machine.assertLive(); lease.assertProfileRestoreHeld(input, restore);
  };
  const root = join(recordOf(machine).stateRoot, "profiles", input.profile.binding.profileId);
  const recovered = issue({
    authority: { assertHeld: held,
      readInstallationContext: () => machine.readInstallationContext(),
      assertAuthorityRestoreCurrent: (binding, handle) => { held(); if (handle !== restore || canonicalJsonStringify(binding) !== canonicalJsonStringify(input)) throw new Error("profile-restore-custody-mismatch"); },
      readAuthorityRestore: id => { held(); if (id !== operationId) throw new Error("profile-restore-custody-mismatch"); return input; },
      settleAuthorityRestore: (binding, verify, handle) => {
        held();
        if (handle !== restore || canonicalJsonStringify(binding) !== canonicalJsonStringify(input)) throw new Error("profile-restore-custody-mismatch");
        lease.settleAuthorityRestore(binding, verify, handle); settled = true;
      }, release: () => machine.release() },
    stateRoot: root, artifactRoot: join(root, "artifacts"), authorityDatabasePaths: [join(root, "state.db")],
    scope: "profile-restore", mode: "exclusive", locator: recordOf(machine).locator, binding: input.profile.binding, profileParent: machine,
  });
  recordOf(recovered).automaticRestore = input;
  return recovered;
}

export type AdmissionRestore = ReturnType<typeof createRestore>;

export function createRestore(self: RuntimeAdmission, issue: IssueAdmission) {
  const restore = {
    captureProfileRestore: (operation: OfflineMaintenanceOperation) => captureProfileRestore(self, operation),
    beginAuthorityRestore: (input: AuthorityRestoreInput, operation: OfflineMaintenanceOperation) => beginAuthorityRestore(self, input, operation),
    settleAuthorityRestore: (input: AuthorityRestoreInput, verify: AuthorityRestoreVerifier, operation: OfflineMaintenanceOperation) => settleAuthorityRestore(self, input, verify, operation),
    assertAuthorityRestoreCurrent: (input: AuthorityRestoreInput, operation: OfflineMaintenanceOperation) => assertAuthorityRestoreCurrent(self, input, operation),
    readAuthorityRestore: (operationId: string) => readAuthorityRestore(self, operationId),
    hasCapturedAuthorityRestore: () => hasCapturedAuthorityRestore(self),
    resumeProfileAuthorityRestore: (operationId: string, operation: OfflineMaintenanceOperation) => resumeProfileAuthorityRestore(self, issue, operationId, operation),
  };
  return Object.freeze(recordOf(self).scope === "read-lane" ? readLaneFacet(restore) : restore);
}
