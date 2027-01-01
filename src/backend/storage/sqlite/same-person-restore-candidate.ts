import { witnessDigest } from "./restore-fence-digest.js";
import { join,resolve } from "node:path";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { assertLoss } from "../admission/lost-store.js";
import { assertReadableStore, storeOwner } from "../admission/stopped-store-witness.js";
import type { ProfileRestoreContext } from "../admission/installation.js";
import { captureRestoreWriteFenceProof, type RestoreWriteFenceProof } from "./restore-write-fences.js";
import { withReadonlyAuthoritySnapshot } from "./readonly-authority-snapshot.js";
import { AuthorityDatabase } from "./authority-database.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import type { VerifiedBackup } from "./backup-service.js";
import { assertProfileRestoreDatabaseBinding } from "./profile-local-databases.js";

function refuse(reason: string): never { throw new Error(`same-person-restore-candidate: ${reason}`); }

export function validateSamePersonRestoreCandidate(input: Readonly<{
  admission: RuntimeAdmission;
  activeAuthorityPath: string;
  verifiedBackup: VerifiedBackup;
  loss?: ProfileRestoreContext["loss"];
}>): void {
  const admission = requireRuntimeAdmission(input.admission);
  const context = admission.readInstallationContext();
  if (context === undefined) refuse("profile installation context required");
  const binding = admission.profileBinding;
  const activeAuthorityPath = resolve(input.activeAuthorityPath);
  if (binding.installationId !== context.locator.installationId || activeAuthorityPath !== join(context.locator.stateRoot, "profiles", binding.profileId, "state.db")) refuse("active authority path differs from issued profile");
  try {
    if (input.loss) assertLoss(storeOwner(admission, binding.profileId), input.loss);
    else assertProfileRestoreDatabaseBinding(activeAuthorityPath, binding);
  }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); }
    throw error;
  }
  assertWitnessCandidate(input.loss, input.verifiedBackup.manifest);
  if (input.verifiedBackup.manifest.installationId !== binding.installationId || input.verifiedBackup.manifest.profileId !== binding.profileId) refuse("backup profile binding differs from issued profile");
  if (input.verifiedBackup.manifest.sourceDatabaseIdentity !== AuthorityDatabase.stopped.sourceDatabaseIdentity(admission.upgrade.authorityBackupExpectedSource())) refuse("logical authority identity differs from issued profile");
}

export function assertRestoreRuntimePaths(input: Readonly<{ stateRoot: string; artifactRoot: string;
  activePaths: Readonly<{ artifactRoot: string; browserProfileRoot: string }>; savedBrowserRoot?: string }>): void {
  const browserRoot = join(input.stateRoot, "browsers");
  if (input.activePaths.artifactRoot !== input.artifactRoot || input.activePaths.browserProfileRoot !== browserRoot
    || input.savedBrowserRoot !== undefined && input.savedBrowserRoot !== browserRoot) refuse("backup runtime paths differ from current person");
}

export function assertWitnessCandidate(loss: ProfileRestoreContext["loss"], manifest: VerifiedBackup["manifest"]) {
  if (loss && (manifest.schemaVersion !== loss.witness.schemaVersion || manifest.authorityGeneration > loss.witness.generation)) {
    refuse("backup differs from stopped-store generation or schema");
  }
}

export function captureSnapshotWriteFences(path: string, loss: ProfileRestoreContext["loss"]): RestoreWriteFenceProof {
  if (!loss) return captureRestoreWriteFenceProof(read => withReadonlyAuthoritySnapshot(path, read));
  const digest = loss.witness.fences;
  const check: RestoreWriteFenceProof["assertPreservedBy"] = database => {
    if (witnessDigest(database, loss.witness.version) !== digest) refuse("backup differs from stopped-store fences");
  };
  return { digest, assertPreservedBy: check, assertCurrent: check, [Symbol.dispose]() {} };
}

export function assertRestoreSource(admission: RuntimeAdmission, profile: ProfileRestoreContext, path: string, proof: RestoreWriteFenceProof) {
  if (profile.loss) assertLoss(storeOwner(admission, profile.binding.profileId), profile.loss);
  else withReadonlyAuthoritySnapshot(path, database => {
    proof.assertCurrent(database);
    assertReadableStore(storeOwner(admission, profile.binding.profileId), { database, fences: proof.digest });
  });
}
