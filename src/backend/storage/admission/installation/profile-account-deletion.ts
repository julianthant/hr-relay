import { join } from "node:path";
import { z } from "zod";
import type { AssistantDisconnect } from "../../../../models/profiles/account-deletion-notice.js";
import type { ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { AccountDeletionSchema, assertAccountDeletionRetainedBrowserBackups, AccountDeletionRefusedError, captureAccountDeletion,
  publishAccountDeletion, resumeAccountDeletion } from "../../maintenance/account-deletion.js";
import { removeAccountDeletionNotice } from "../../maintenance/interrupted-account-deletion.js";
import { assertCanonicalProfileBinding } from "../../sqlite/profile-local-databases.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { lstatMaybe } from "../process-root.js";
import { assertRetainedControlUpgradeExcludesProfile } from "../release-control.js";
import { atomicJson, fail } from "./control-files.js";
import type { InstallationMutation } from "./installation-types.js";
import type { InstallationLocator } from "./locator-records.js";
import { dropProfileRegistryProof } from "./profile-registry-proof.js";
import { stoppedOperations, profileOperationInventory, profileRegistryWitness, readProfilePublicationSource, stoppedPublicationSource } from "./profile-registry-evidence.js";
import { AccountDeletionIntentSchema, AccountDeletionIntentUnresolvedError, assertAccountDeletionAttempt, assertAccountDeletionIntentResolved,
  assertAccountDeletionPublicationClear, hasAccountDeletionPublicationStage, publishAccountDeletionRecord, readAccountDeletionIntent,
  retireAccountDeletionPublicationStage, startAccountDeletionIntent, type AccountDeletionAttempt } from "./account-deletion-intent.js";

const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);

function assertAccountDeletionRetainedBackups(control: string, locator: InstallationLocator, profileId: string): void {
  try { assertRetainedControlUpgradeExcludesProfile(control, locator.installationId, profileId); }
  catch (cause) { throw new Error("account-deletion-retained-installation-backup", { cause }); }
  assertAccountDeletionRetainedBrowserBackups(control, locator, profileId);
}

function assertConfirmation(document: ProfileRegistryDocument, profileId: string, epoch: number): void {
  if (document.activeProfileId !== profileId || document.sessionGeneration !== epoch
    || !document.profiles.some(row => row.profileId === profileId && row.lifecycle === "ready")) fail("account-deletion-session-changed");
}

function capturePlan(control: string, locator: InstallationLocator, document: ProfileRegistryDocument,
  { profileId, epoch, operationId }: Readonly<{ profileId: string; epoch: number; operationId?: string }>) {
  if (profileOperationInventory(locator.stateRoot).length !== 0
    || lstatMaybe(join(locator.stateRoot, "machine", "credential-operations", `${z.uuid().parse(profileId)}.json`))) fail("account-deletion-operation-pending");
  assertAccountDeletionRetainedBackups(control, locator, profileId);
  assertCanonicalProfileBinding(join(locator.stateRoot, "profiles", profileId, "state.db"), { installationId: locator.installationId, profileId });
  return captureAccountDeletion(locator, document, profileId, { epoch, ...(operationId !== undefined && { operationId }) });
}

function validateAbandonedPublication(control: string, locator: InstallationLocator, journal: string, value: unknown): void {
  const { document, path, witness } = readProfilePublicationSource(control, locator);
  if (lstatMaybe(join(control, "profile-publication.json"))
    || !same(witness, profileRegistryWitness(locator.installationId, path, document))) fail("account-deletion-registry-changed");
  if (!lstatMaybe(journal)) {
    const intent = AccountDeletionIntentSchema.parse(value);
    if (intent.installationId !== locator.installationId) fail("account-deletion-intent-changed");
    assertConfirmation(document, intent.profileId, intent.confirmedEpoch);
    assertAccountDeletionRetainedBackups(control, locator, intent.profileId);
    return;
  }
  const intent = readAccountDeletionIntent(journal), plan = AccountDeletionSchema.parse(value);
  if (intent === undefined || intent.installationId !== locator.installationId || intent.profileId !== plan.profileId
    || intent.operationId !== plan.operationId || intent.confirmedEpoch + 1 !== document.sessionGeneration
    || !same(document, plan.priorDocument)) fail("account-deletion-intent-changed");
  const expected = capturePlan(control, locator, document, { profileId: intent.profileId, epoch: document.sessionGeneration, operationId: intent.operationId });
  const currentIntent = readAccountDeletionIntent(journal);
  if (!same(expected, plan) || currentIntent === undefined || !same(currentIntent, intent)) fail("account-deletion-publication-stage-changed");
}

export function recoverAccountDeletionPublication(control: string, locator: InstallationLocator, assertHeld: () => void): void {
  const journal = join(control, "account-deletion.json");
  try {
    assertMaintenanceCustodyAvailable("account-deletion");
    retireAccountDeletionPublicationStage(journal, value => validateAbandonedPublication(control, locator, journal, value), assertHeld);
  } catch (cause) {
    throw new AccountDeletionRefusedError(cause);
  }
}

export function finishAccountDeletion(control: string, locator: InstallationLocator, assertHeld: () => void, stoppedForward: boolean | "login" = false): void {
  const journal = join(control, "account-deletion.json");
  const read = stoppedForward === "login" ? stoppedPublicationSource : readProfilePublicationSource;
  try {
    assertHeld();
    if (hasAccountDeletionPublicationStage(journal)) fail("account-deletion-publication-stage-changed");
    assertAccountDeletionIntentResolved(journal);
    resumeAccountDeletion(locator, journal, assertHeld, {
      stoppedForward,
      assertBackupsClear: profileId => assertAccountDeletionRetainedBackups(control, locator, profileId),
      registry: {
        validate(prior, next) {
          const source = read(control, locator);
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
      },
    });
  } catch (cause) {
    if (cause instanceof AccountDeletionIntentUnresolvedError) throw cause;
    throw new AccountDeletionRefusedError(cause);
  }
}

type DeletionOwner = Readonly<{
  beginOfflineMaintenance(): OfflineMaintenanceOperation;
  assertStopped(operation: OfflineMaintenanceOperation): void;
}>;

type DeletionPorts = Readonly<{
  control: string;
  resolvedLocator: InstallationLocator;
  assertHeld(): void;
  assertCurrentLocator(): void;
  mutate: InstallationMutation;
  readRegistry(recoverPublication?: boolean): ProfileRegistryDocument;
}>;

function deleteProfileAccount({ control, resolvedLocator: locator, assertHeld, mutate, readRegistry }: DeletionPorts,
  target: Readonly<{ profileId: string; epoch: number; attempt?: AccountDeletionAttempt }>, owner: DeletionOwner): void {
  const { profileId, epoch, attempt } = target;
  assertHeld();
  assertMaintenanceCustodyAvailable("account-deletion");
  const restore = owner.beginOfflineMaintenance();
  try { mutate(held => {
    const guard = () => {
      held.assertHeld();
      owner.assertStopped(restore);
    };
    guard();
    const journal = join(control, "account-deletion.json");
    assertAccountDeletionPublicationClear(journal);
    if (attempt !== undefined) assertAccountDeletionAttempt(journal, attempt, { installationId: locator.installationId, profileId, epoch });
    else if (lstatMaybe(journal)) fail("account-deletion-pending");
    const document = readRegistry(false);
    const plan = capturePlan(control, locator, document, { profileId, epoch, ...(attempt && { operationId: attempt.operationId }) });
    guard();
    if (attempt === undefined) publishAccountDeletion(journal, plan);
    else publishAccountDeletionRecord(journal, plan, () => {
      guard();
      assertAccountDeletionAttempt(journal, attempt, { installationId: locator.installationId, profileId, epoch });
    });
    finishAccountDeletion(control, locator, guard);
    readRegistry(false);
  }); } finally { restore.release(); }
}

function assertProfileAccountDeletionArchiveClear({ control, resolvedLocator, assertHeld, assertCurrentLocator, readRegistry }: DeletionPorts,
  profileId: string, confirmedEpoch: number): void {
  assertHeld();
  assertCurrentLocator();
  assertConfirmation(readRegistry(false), profileId, confirmedEpoch);
  assertAccountDeletionRetainedBackups(control, resolvedLocator, profileId);
}

function prepareProfileAccountDeletion({ control, resolvedLocator: locator, assertHeld, assertCurrentLocator, mutate, readRegistry }: DeletionPorts,
  profileId: string, confirmedEpoch: number, assistant: AssistantDisconnect): AccountDeletionAttempt {
  assertHeld();
  assertMaintenanceCustodyAvailable("account-deletion");
  return mutate(held => {
    held.assertHeld();
    assertCurrentLocator();
    assertConfirmation(readRegistry(false), profileId, confirmedEpoch);
    assertAccountDeletionRetainedBackups(control, locator, profileId);
    const attempt = startAccountDeletionIntent(join(control, "account-deletion.json"),
      { installationId: locator.installationId, profileId, confirmedEpoch, assistant }, () => {
        held.assertHeld();
        assertCurrentLocator();
      }, () => {
        assertHeld();
        assertCurrentLocator();
      });
    try { removeAccountDeletionNotice(control); }
    catch (error) {
      attempt.release();
      throw error;
    }
    return attempt;
  });
}

export function createProfileAccountDeletion(ports: DeletionPorts) {
  return {
    assertProfileAccountDeletionArchiveClear: assertProfileAccountDeletionArchiveClear.bind(null, ports),
    prepareProfileAccountDeletion: prepareProfileAccountDeletion.bind(null, ports),
    deleteProfileAccount: deleteProfileAccount.bind(null, ports),
  };
}
