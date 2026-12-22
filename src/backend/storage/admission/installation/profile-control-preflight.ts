import { join } from "node:path";
import { z } from "zod";
import { profileObservation } from "./registry-file-witness.js";
import type { ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { lstatMaybe } from "../process-root.js";
import type { RuntimeLocator } from "../installation.js";
import { assertLoginMembership, registryWithoutLogin } from "../../stopped-login-formats.js";
import { assertCompletedRestoreCustody, checkRestoreInput, JournalSchema, restoreJournalFormat } from "./authority-restore-evidence.js";
import { assertBrowserFormats, atomicJson, controlUpgradeFile, DigestSchema, fail, privateDirectory, readProfileEvidence, readStrict } from "./control-files.js";
import { readControlUpgradeReceipt } from "./control-upgrade-receipt.js";
import { assertPriorRegistryLogicalBinding, priorControlUpgradeEvidence, validateStoppedControlUpgrade } from "./control-upgrade-source.js";
import { preflightFlatStartClean } from "./flat-start-clean.js";
import { assertLoginUpgradeCustody, hasLocalAdmission } from "./lease-custody.js";
import { LoginAuthorityBackupRequiredError, loginControlDigest as digest, stoppedLoginBackupPaths } from "../stopped-login-plan.js";
import { prepareIncompleteProfileDraft, stoppedLoginErasedHead } from "./profile-draft.js";
import {
  assertCurrentProfileFormats, assertInspectionLoginFiles, assertPriorRestoreInvalidation, assertProfileOperationFormats,
  checkLoginStage, recoverCheckedLoginControl, type ProfileControlPaths, type Recovery,
} from "./profile-login-recovery.js";
import { createLoginConversion } from "./profile-login-conversion.js";
import { finishProfileControlVersionUpgrade } from "./profile-control-version-cleanup.js";
import { rawLocator, type InstallationLocator } from "./locator-records.js";
import {
  LegacyInventoryOperationSchema,
  StoppedOperationV5Schema,
  StoppedLogicalProfileContinuitySchema,
  StoppedRegistryV5Schema,
  ProfileContinuitySchema, ProfileVerifierDocumentSchema,
  StoppedProfileContinuitySchema,
  StoppedProfileOperationSchema,
  StoppedProfileRegistryDocumentSchema, StoppedProfileRegistryDocumentV3Schema, StoppedProfileRegistryDocumentV4Schema,
  StoppedRestoreProfileContinuitySchema, securityKeyOnlyOperation, securityKeyOnlyRegistry, seededTimekeeperInitials,
} from "./profile-control-formats.js";
import {
  profileRegistryWitness, assertConvertibleSetup, assertLoginPublicationFile,
  LoginPublicationEvidenceSchema, ProfilePublicationSchema, readLoginPublication, readProfileOperations, readProfilePublicationSource,
  registeredLoginSuccessor, stoppedPublicationSource,
} from "./profile-registry-evidence.js";
function upgradeRestoreControl(control: string, locator: InstallationLocator): void {
  if (hasLocalAdmission(control)) fail("restore-control-upgrade-admission-busy");
  const path = join(control, "profile-registry.json"), markerPath = join(locator.stateRoot, "machine", "profile-registry-version.json"),
    intentPath = join(control, "restore-control-upgrade.json"), registryPath = join(locator.stateRoot, "machine", "profiles.json");
  const schema = z.strictObject({ schemaVersion: z.literal(1), prior: StoppedRestoreProfileContinuitySchema, current: ProfileContinuitySchema });
  let intent = lstatMaybe(intentPath) ? readStrict(intentPath, schema) : undefined;
  if (intent === undefined) {
    const marker = readStrict(markerPath, z.strictObject({ schemaVersion: z.number().int() }));
    if (marker.schemaVersion !== 7) return;
    for (const name of ["journal.json", "profile-publication.json", "profile-control-upgrade.json"]) if (lstatMaybe(join(control, name))) fail("restore-control-upgrade-pending-unsupported");
    const prior = readStrict(path, StoppedRestoreProfileContinuitySchema), document = readStrict(registryPath, StoppedProfileRegistryDocumentV3Schema);
    assertPriorRegistryLogicalBinding(locator, prior, document);
    for (const row of prior.completedRestores) assertCompletedRestoreCustody(locator, row);
    intent = schema.parse({ schemaVersion: 1, prior, current: profileRegistryWitness(locator.installationId, registryPath, document, StoppedProfileOperationSchema) });
    atomicJson(intentPath, intent);
  }
  const document = readStrict(registryPath, StoppedProfileRegistryDocumentV3Schema), actual = readStrict(path, z.union([StoppedRestoreProfileContinuitySchema, ProfileContinuitySchema]));
  if (canonicalJsonStringify(profileRegistryWitness(locator.installationId, registryPath, document, StoppedProfileOperationSchema)) !== canonicalJsonStringify(intent.current)
    || canonicalJsonStringify(actual) !== canonicalJsonStringify(intent.prior) && canonicalJsonStringify(actual) !== canonicalJsonStringify(intent.current)) fail("restore-control-upgrade-source-changed");
  const marker = readStrict(markerPath, z.strictObject({ schemaVersion: z.union([z.literal(7), z.literal(8)]) }));
  if (marker.schemaVersion === 8 && actual.schemaVersion !== 7) fail("restore-control-upgrade-prefix-invalid");
  atomicJson(path, intent.current); atomicJson(markerPath, { schemaVersion: 8 });
  finishProfileControlVersionUpgrade(control, intentPath);
}
const RegistryInitialsUpgradeIntentSchema = z.strictObject({ schemaVersion: z.literal(1), priorDocument: StoppedProfileRegistryDocumentV3Schema,
  document: StoppedProfileRegistryDocumentV4Schema, prior: ProfileContinuitySchema, current: ProfileContinuitySchema });
function upgradeRegistryTimekeeperInitials(control: string, locator: InstallationLocator): void {
  if (hasLocalAdmission(control)) fail("registry-initials-upgrade-admission-busy");
  const registryPath = join(locator.stateRoot, "machine", "profiles.json"), witnessPath = join(control, "profile-registry.json"),
    versionPath = join(locator.stateRoot, "machine", "profile-registry-version.json"), intentPath = join(control, "registry-initials-upgrade.json");
  let intent = lstatMaybe(intentPath) ? readStrict(intentPath, RegistryInitialsUpgradeIntentSchema) : undefined;
  if (intent === undefined) {
    if (readStrict(versionPath, z.strictObject({ schemaVersion: z.number().int() })).schemaVersion !== 8) return;
    for (const name of ["journal.json", "profile-publication.json", "profile-control-upgrade.json", "account-deletion.json"]) if (lstatMaybe(join(control, name))) fail("registry-initials-upgrade-pending-unsupported");
    const priorDocument = readStrict(registryPath, StoppedProfileRegistryDocumentV3Schema), prior = readStrict(witnessPath, ProfileContinuitySchema);
    if (canonicalJsonStringify(profileRegistryWitness(locator.installationId, registryPath, priorDocument, StoppedProfileOperationSchema)) !== canonicalJsonStringify(prior)) fail("profile-registry-continuity-mismatch");
    const document = seededTimekeeperInitials(priorDocument);
    intent = RegistryInitialsUpgradeIntentSchema.parse({ schemaVersion: 1, priorDocument, document, prior, current: profileRegistryWitness(locator.installationId, registryPath, document, StoppedProfileOperationSchema) });
    atomicJson(intentPath, intent);
  }
  const step = (value: unknown, before: unknown, after: unknown): number => canonicalJsonStringify(value) === canonicalJsonStringify(before) ? 0
    : canonicalJsonStringify(value) === canonicalJsonStringify(after) ? 1 : fail("registry-initials-upgrade-source-changed");
  const steps = [step(readStrict(registryPath, z.union([StoppedProfileRegistryDocumentV3Schema, StoppedProfileRegistryDocumentV4Schema])), intent.priorDocument, intent.document),
    step(readStrict(witnessPath, ProfileContinuitySchema), intent.prior, intent.current),
    readStrict(versionPath, z.strictObject({ schemaVersion: z.union([z.literal(8), z.literal(9)]) })).schemaVersion === 9 ? 1 : 0];
  if (steps.some((done, index) => index > 0 && done > (steps[index - 1] ?? 0))) fail("registry-initials-upgrade-prefix-invalid");
  if (canonicalJsonStringify(profileRegistryWitness(locator.installationId, registryPath, intent.document, StoppedProfileOperationSchema)) !== canonicalJsonStringify(intent.current)) fail("registry-initials-upgrade-source-changed");
  atomicJson(registryPath, intent.document); atomicJson(witnessPath, intent.current); atomicJson(versionPath, { schemaVersion: 9 });
  finishProfileControlVersionUpgrade(control, intentPath);
}
const SecurityKeyOnlyUpgradeIntentSchema = z.strictObject({ schemaVersion: z.literal(1), priorDocument: StoppedProfileRegistryDocumentV4Schema,
  document: StoppedRegistryV5Schema, prior: ProfileContinuitySchema, current: ProfileContinuitySchema,
  operations: z.array(z.strictObject({ operationId: z.uuid(), prior: StoppedProfileOperationSchema, next: StoppedOperationV5Schema })).max(10_000) });
function upgradeSecurityKeyOnly(control: string, locator: InstallationLocator): void {
  if (hasLocalAdmission(control)) fail("security-key-upgrade-admission-busy");
  const machine = join(locator.stateRoot, "machine"), registryPath = join(machine, "profiles.json"), witnessPath = join(control, "profile-registry.json"),
    versionPath = join(machine, "profile-registry-version.json"), intentPath = join(control, "security-key-only-upgrade.json");
  const operationPath = (operationId: string) => join(machine, "operations", `${operationId}.json`);
  let intent = lstatMaybe(intentPath) ? readStrict(intentPath, SecurityKeyOnlyUpgradeIntentSchema) : undefined;
  if (intent === undefined) {
    if (readStrict(versionPath, z.strictObject({ schemaVersion: z.number().int() })).schemaVersion !== 9) return;
    for (const name of ["journal.json", "profile-publication.json", "profile-control-upgrade.json", "account-deletion.json"]) if (lstatMaybe(join(control, name))) fail("security-key-upgrade-pending-unsupported");
    const priorDocument = readStrict(registryPath, StoppedProfileRegistryDocumentV4Schema), prior = readStrict(witnessPath, ProfileContinuitySchema);
    if (canonicalJsonStringify(profileRegistryWitness(locator.installationId, registryPath, priorDocument, StoppedProfileOperationSchema)) !== canonicalJsonStringify(prior)) fail("profile-registry-continuity-mismatch");
    const operations = prior.operations.map(({ operationId }) => {
      const before = readStrict(operationPath(operationId), StoppedProfileOperationSchema);
      return { operationId, prior: before, next: securityKeyOnlyOperation(before) };
    }).filter(row => digest(row.prior) !== digest(row.next));
    const document = securityKeyOnlyRegistry(priorDocument), changed = new Map(operations.map(row => [row.operationId, digest(row.next)]));
    intent = SecurityKeyOnlyUpgradeIntentSchema.parse({ schemaVersion: 1, priorDocument, document, prior, operations,
      current: { ...prior, digest: digest(document), operations: prior.operations.map(row => ({ ...row, digest: changed.get(row.operationId) ?? row.digest })) } });
    atomicJson(intentPath, intent);
  }
  const step = (value: unknown, before: unknown, after: unknown): number => canonicalJsonStringify(value) === canonicalJsonStringify(before) ? 0
    : canonicalJsonStringify(value) === canonicalJsonStringify(after) ? 1 : fail("security-key-upgrade-source-changed");
  const steps = [...intent.operations.map(row => step(readStrict(operationPath(row.operationId), z.union([StoppedProfileOperationSchema, StoppedOperationV5Schema])), row.prior, row.next)),
    step(readStrict(registryPath, z.union([StoppedProfileRegistryDocumentV4Schema, StoppedRegistryV5Schema])), intent.priorDocument, intent.document),
    step(readStrict(witnessPath, ProfileContinuitySchema), intent.prior, intent.current),
    readStrict(versionPath, z.strictObject({ schemaVersion: z.union([z.literal(9), z.literal(10)]) })).schemaVersion === 10 ? 1 : 0];
  if (steps.some((done, index) => index > 0 && done > (steps[index - 1] ?? 0))) fail("security-key-upgrade-prefix-invalid");
  for (const row of intent.operations) atomicJson(operationPath(row.operationId), row.next);
  atomicJson(registryPath, intent.document);
  if (canonicalJsonStringify(profileRegistryWitness(locator.installationId, registryPath, intent.document, StoppedOperationV5Schema)) !== canonicalJsonStringify(intent.current)) fail("security-key-upgrade-source-changed");
  atomicJson(witnessPath, intent.current); atomicJson(versionPath, { schemaVersion: 10 });
  finishProfileControlVersionUpgrade(control, intentPath);
}
type LocatorChecks = Readonly<{ assertOwnership(locator: InstallationLocator): void;
  assertCurrent(locator: InstallationLocator, reason?: string): void; lockRoot: string }>;
export function preflightProfileFormats(input: Readonly<{ control: string; workspace: string; stoppedForward: boolean; inspectOnly?: true }>,
  recovery: Recovery & { assertBackupHeld: () => void }, locatorChecks: LocatorChecks): void {
  const { control, workspace, stoppedForward, inspectOnly } = input;
  const { restoreOperationId } = recovery;
  const stoppedOrRestoring = stoppedForward || restoreOperationId !== undefined;
  if (!lstatMaybe(join(control, "installation.json"))) return;
  const locator = rawLocator(control, workspace), machine = join(locator.stateRoot, "machine");
  if (stoppedOrRestoring) locatorChecks.assertOwnership(locator);
  checkLoginStage(control, machine, recoveryPorts);
  if (preflightFlatStartClean(control, workspace, locator)) return inspectOnly ? fail("profile-control-upgrade-recovery-required") : undefined;
  if (!lstatMaybe(machine)) return;
  assertProfileOperationFormats(machine, recoveryPorts);
  if (restoreOperationId !== undefined) assertPendingRestoreBinding(control, locator, restoreOperationId);
  if (stoppedForward && !inspectOnly) upgradeControlVersions(control, locator);
  const marker = readProfileEvidence(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() }));
  const paths = { control, machine, resolvedLocator: locator };
  if ([10, 11].includes(marker.schemaVersion)) assertBrowserFormats(paths, stoppedForward, restoreOperationId);
  if (inspectOnly) return inspectProfileFormats(paths, marker.schemaVersion);
  if (marker.schemaVersion === 10 && stoppedOrRestoring
    && recoverCheckedLoginControl(paths, recovery, stoppedForward, recoveryPorts)) return;
  convertAndReconcileProfileControl(paths, { workspace, stoppedForward }, recovery, locatorChecks);
}
function convertAndReconcileProfileControl(paths: ProfileControlPaths, { workspace, stoppedForward }: Readonly<{ workspace: string; stoppedForward: boolean }>,
  recovery: Pick<Recovery, "assertStopped"> & { assertBackupHeld: () => void }, locatorChecks: LocatorChecks): void {
  const { control, machine } = paths;
  if (!lstatMaybe(join(control, "profile-control-upgrade.json"))) {
    convertStoppedLogin({ control, workspace, locator: paths.resolvedLocator }, () => {
      if (!stoppedForward) fail("profile-control-upgrade-required");
      recovery.assertStopped();
      assertLoginUpgradeCustody(control);
    }, locatorChecks, recovery.assertBackupHeld);
  }
  reconcileProfileControl(paths, readStrict(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() })).schemaVersion, stoppedForward);
}
function inspectProfileFormats(paths: ProfileControlPaths, marker: number): void {
  const { control, machine } = paths;
  if (["login-removal.json", ".login-removal.stage", "journal.json", "account-deletion.json", "restore-control-upgrade.json", "registry-initials-upgrade.json",
    "security-key-only-upgrade.json", "profile-publication.json"].some(name => lstatMaybe(join(control, name)))) fail("profile-control-upgrade-recovery-required");
  if (marker >= 7 && marker <= 10) fail("profile-control-upgrade-inspection-unsupported");
  if (marker === 11) assertInspectionLoginFiles(machine, fail);
  reconcileProfileControl(paths, marker, true);
}
function upgradeControlVersions(control: string, locator: InstallationLocator) {
  if (["journal.json", "profile-publication.json", "account-deletion.json"].some(name => lstatMaybe(join(control, name)))
    && ["restore-control-upgrade.json", "registry-initials-upgrade.json", "security-key-only-upgrade.json"].some(name => lstatMaybe(join(control, name)))) {
    fail("profile-login-upgrade-conflicting-journals");
  }
  upgradeRestoreControl(control, locator);
  upgradeRegistryTimekeeperInitials(control, locator);
  upgradeSecurityKeyOnly(control, locator);
}
function reconcileProfileControl({ control, machine, resolvedLocator: locator }: ProfileControlPaths, markerVersion: number, stoppedForward: boolean): void {
  const pending = join(control, "profile-control-upgrade.json");
  if (lstatMaybe(join(control, "device-recertification.json"))) fail("profile-control-upgrade-pending-conversion-unsupported");
  if (lstatMaybe(pending)) {
    if (!stoppedForward) fail("profile-control-upgrade-pending");
    for (const name of ["profile-publication.json", "journal.json"]) if (lstatMaybe(join(control, name))) fail("profile-control-upgrade-pending-conversion-unsupported");
    validateStoppedControlUpgrade(control, locator, readControlUpgradeReceipt(pending));
    return;
  }
  if (markerVersion === 11) return assertCurrentProfileFormats({ control, machine, resolvedLocator: locator }, currentFormatChecks);
  if (!stoppedForward) fail("profile-control-upgrade-required");
  if (![2, 3, 4, 5, 6].includes(markerVersion)) fail("profile-control-upgrade-pending-conversion-unsupported");
  for (const name of ["profile-publication.json", "journal.json"]) if (lstatMaybe(join(control, name))) fail("profile-control-upgrade-pending-conversion-unsupported");
  const prior = readProfileEvidence(join(control, "profile-registry.json"), StoppedProfileContinuitySchema);
  if (markerVersion !== prior.schemaVersion + 1) fail("profile-control-upgrade-prior-mismatch");
  assertPriorRegistryLogicalBinding(locator, prior, readProfileEvidence(join(machine, "profiles.json"), StoppedProfileRegistryDocumentSchema));
}
const { prepareLoginConversion, publishStoppedLogin } = createLoginConversion({ digestSchema: DigestSchema, witnessSchema: ProfileContinuitySchema,
  operationSchema: StoppedOperationV5Schema, publicationSchema: LoginPublicationEvidenceSchema,
  atomicJson, controlUpgradeFile, fail, privateDirectory, readStrict, readProfileOperations,
  assertConvertibleSetup, assertLoginPublicationFile, profileRegistryWitness, readLoginPublication, registeredLoginSuccessor, erasedDraftHead: stoppedLoginErasedHead });
const recoveryPorts = { fail, privateDirectory, readStrict, readProfileEvidence, hasLocalAdmission, assertLoginUpgradeCustody, checkPriorRestore,
  hasRegisteredProfiles: (control: string, locator: InstallationLocator) => stoppedPublicationSource(control, locator).document.profiles.length !== 0 };
type ConversionInput = Readonly<{ control: string; workspace: string; locator: RuntimeLocator }>;
export function convertStoppedLogin(input: ConversionInput, assertStopped: () => void, checks: LocatorChecks,
  assertBackupHeld?: () => void): void {
  publishStoppedLogin(input, () => {
    assertStopped();
    checks.assertCurrent(input.locator);
  }, () => {
    throw new LoginAuthorityBackupRequiredError(() => {
      if (assertBackupHeld === undefined) fail("profile-login-upgrade-verified-authority-backup-required");
      return prepareStoppedLoginBackup(input, checks, assertBackupHeld);
    });
  });
}
function prepareStoppedLoginBackup({ control, workspace, locator }: ConversionInput, checks: LocatorChecks, assertOffline: () => void) {
  checks.assertCurrent(locator, "profile-login-upgrade-locator-changed");
  const paths = stoppedLoginBackupPaths(locator, { fail });
  const identity = paths.rootEvidence();
  const held = () => {
    assertOffline();
    privateDirectory(checks.lockRoot);
    assertLoginUpgradeCustody(control);
    checks.assertCurrent(locator, "profile-login-upgrade-locator-changed");
    if (paths.rootEvidence() !== identity) fail("profile-login-upgrade-locator-changed");
  };
  const conversion = prepareLoginConversion({ control, workspace, locator }, held, identity);
  if (conversion === undefined) fail("profile-login-upgrade-verified-authority-backup-required");
  return { ...conversion, locator, roots: paths.roots, backupDirectory: (stateRoot: string) => paths.backupDirectory(stateRoot),
    manifestDigest: (path: string) => controlUpgradeFile(path, 64_000).digest };
}
export function readStoppedRegistry(control: string, locator: InstallationLocator, stoppedControlForward: boolean,
  assertHeld: () => void): ProfileRegistryDocument | undefined {
  if (stoppedControlForward
    && readProfileEvidence(join(locator.stateRoot, "machine", "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() })).schemaVersion === 5) {
    if (lstatMaybe(join(control, "profile-publication.json")) || lstatMaybe(join(control, "profile-control-upgrade.json"))) fail("profile-registry-publication-pending");
    const before = profileObservation(control, locator, LegacyInventoryOperationSchema);
    const prior = readProfileEvidence(join(control, "profile-registry.json"), StoppedLogicalProfileContinuitySchema);
    const document = readProfileEvidence(join(locator.stateRoot, "machine", "profiles.json"), StoppedProfileRegistryDocumentV3Schema);
    priorControlUpgradeEvidence({ resolvedLocator: locator, prior, document });
    assertHeld();
    if (before !== profileObservation(control, locator, LegacyInventoryOperationSchema)) fail("profile-registry-observation-changed");
    return registryWithoutLogin(securityKeyOnlyRegistry(seededTimekeeperInitials(document)));
  }
  return undefined;
}
function checkPriorRestore(control: string, locator: InstallationLocator, operationId: string) {
  const journal = restoreJournalFormat(locator).parse(readStrict(join(control, "journal.json"), z.unknown()));
  const { restore, invalidation } = journal;
  if (journal.installationId !== locator.installationId || restore.operationId !== operationId
    || canonicalJsonStringify(journal.source) !== canonicalJsonStringify(locator)) fail("profile-restore-context-unavailable");
  checkRestoreInput(locator, restore);
  const source = stoppedPublicationSource(control, locator);
  const prior = invalidation?.priorDocument ?? source.document;
  const continuity = restore.profile.continuity;
  if (prior.schemaVersion !== 5 || !prior.profiles.some(row => row.profileId === restore.profile.binding.profileId)
    || !same(profileRegistryWitness(locator.installationId, source.path, prior, StoppedOperationV5Schema), continuity)) fail("profile-restore-control-changed");
  if (invalidation) assertPriorRestoreInvalidation(invalidation, prior, continuity, { stagedPath: restore.stagedPath, fail });
  assertPriorRestorePublication(locator, source, { prior, invalidated: invalidation?.document ?? null, continuity });
  assertLoginMembership(source.document, readStrict(join(locator.stateRoot, "machine", "profile-verifiers.json"), ProfileVerifierDocumentSchema));
}

function assertPriorRestorePublication(locator: InstallationLocator, { document, witness, path }: ReturnType<typeof stoppedPublicationSource>,
  expected: Readonly<{ prior: unknown; invalidated: unknown; continuity: unknown }>): void {
  const before = same(document, expected.prior);
  if (!before && !same(document, expected.invalidated)) fail("profile-restore-invalidation-control-changed");
  if (!same(witness, expected.continuity)) {
    const published = profileRegistryWitness(locator.installationId, path, document, StoppedOperationV5Schema);
    if (before || !same(witness, published)) fail("profile-restore-invalidation-control-changed");
  }
}

function assertPendingRestoreBinding(control: string, locator: InstallationLocator, restoreOperationId: string): void {
  const pending = restoreJournalFormat(locator).safeParse(readStrict(join(control, "journal.json"), z.unknown()));
  if (!pending.success) fail("profile-restore-journal-invalid");
  if (pending.data.restore.operationId !== restoreOperationId || pending.data.installationId !== locator.installationId) fail("profile-restore-context-unavailable");
}
const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);

const currentFormatChecks = {
  fail, readProfileEvidence, witnessSchema: ProfileContinuitySchema, profileRegistryWitness,
  assertPublication(control: string, locator: InstallationLocator, value: unknown) {
    const intent = ProfilePublicationSchema.safeParse(value);
    if (!intent.success) fail("profile-control-upgrade-pending-conversion-unsupported");
    if (intent.data.kind === "incomplete-profile-draft") prepareIncompleteProfileDraft(control, locator, intent.data);
  },
  assertJournal(value: unknown) {
    if (!JournalSchema.safeParse(value).success) fail("profile-control-upgrade-pending-conversion-unsupported");
  },
};
export function readPublishedWorkspace(control: string, locator: InstallationLocator, profileId: string) {
  const source = readProfilePublicationSource(control, locator), { document, path, witness } = source;
  const row = document.profiles.find(entry => entry.profileId === profileId);
  if (row === undefined) return undefined;
  const publicationPath = join(control, "profile-publication.json");
  if (lstatMaybe(publicationPath) || lstatMaybe(join(control, "account-deletion.json"))) throw new Error("profile-startup-workspace-publication-pending");
  if (!same(profileRegistryWitness(locator.installationId, path, document), witness)) throw new Error("profile-registry-continuity-mismatch");
  return { ...source, row, publicationPath };
}
