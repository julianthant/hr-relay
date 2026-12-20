import { join } from "node:path";
import { z } from "zod";
import type { ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { assertAccountDeletionRetainedBackups, AccountDeletionRefusedError, captureAccountDeletion, publishAccountDeletion, resumeAccountDeletion } from "../../maintenance/account-deletion.js";
import { assertCanonicalProfileBinding } from "../../sqlite/profile-local-databases.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { lstatMaybe } from "../process-root.js";
import { atomicJson, fail } from "./control-files.js";
import type { InstallationMutation } from "./installation-types.js";
import type { InstallationLocator } from "./locator-records.js";
import { dropProfileRegistryProof } from "./profile-registry-proof.js";
import { stoppedOperations, profileOperationInventory, profileRegistryWitness, readProfilePublicationSource, stoppedPublicationSource } from "./profile-registry-evidence.js";

export function finishAccountDeletion(control: string, locator: InstallationLocator, assertHeld: () => void, stoppedForward: boolean | "login" = false): void {
  const journal = join(control, "account-deletion.json");
  const read = stoppedForward === "login" ? stoppedPublicationSource : readProfilePublicationSource;
  try { resumeAccountDeletion(locator, journal, assertHeld, { registry: {
    validate(prior, next) {
      const source = read(control, locator);
      const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);
      const operations = stoppedForward === "login" ? stoppedOperations(locator.stateRoot) : profileOperationInventory(locator.stateRoot);
      if (operations.length !== 0 || lstatMaybe(join(control, "profile-publication.json"))
        || !same(source.document, prior) && !same(source.document, next)
        || !same(source.witness, profileRegistryWitness(locator.installationId, source.path, prior))
          && (!same(source.document, next) || !same(source.witness, profileRegistryWitness(locator.installationId, source.path, next)))) fail("account-deletion-registry-changed");
    },
    publish() {
      const source = read(control, locator);
      atomicJson(source.witnessPath, profileRegistryWitness(locator.installationId, source.path, source.document));
      dropProfileRegistryProof(control, locator);
    },
  }, stoppedForward }); } catch (cause) { throw new AccountDeletionRefusedError(cause); }
}

type DeletionOwner = Readonly<{
  beginOfflineMaintenance(): OfflineMaintenanceOperation;
  assertStopped(operation: OfflineMaintenanceOperation): void;
}>;

type DeletionPorts = Readonly<{
  control: string;
  resolvedLocator: InstallationLocator;
  assertHeld(): void;
  mutate: InstallationMutation;
  readRegistry(recoverPublication?: boolean): ProfileRegistryDocument;
}>;

function deleteProfileAccount({ control, resolvedLocator: locator, assertHeld, mutate, readRegistry }: DeletionPorts,
  profileId: string, epoch: number, owner: DeletionOwner): void {
  assertHeld();
  assertMaintenanceCustodyAvailable("account-deletion");
  const restore = owner.beginOfflineMaintenance();
  try { mutate(() => {
    const guard = () => owner.assertStopped(restore);
    guard();
    const journal = join(control, "account-deletion.json");
    if (lstatMaybe(journal)) fail("account-deletion-pending");
    const document = readRegistry();
    if (profileOperationInventory(locator.stateRoot).length !== 0
      || lstatMaybe(join(locator.stateRoot, "machine", "credential-operations", `${z.uuid().parse(profileId)}.json`))) fail("account-deletion-operation-pending");
    assertAccountDeletionRetainedBackups(control, locator, profileId);
    assertCanonicalProfileBinding(join(locator.stateRoot, "profiles", profileId, "state.db"), { installationId: locator.installationId, profileId });
    const plan = captureAccountDeletion(locator, document, profileId, epoch);
    guard(); publishAccountDeletion(journal, plan);
    finishAccountDeletion(control, locator, guard);
    readRegistry(false);
  }); } finally { restore.release(); }
}

export function createProfileAccountDeletion(ports: DeletionPorts) {
  return (profileId: string, epoch: number, owner: DeletionOwner) => deleteProfileAccount(ports, profileId, epoch, owner);
}
