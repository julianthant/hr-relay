import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { profileObservation } from "./registry-file-witness.js";
import { type ProfileRegistryDocument, ProfileRegistryDocumentSchema } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { fsyncPath } from "../../private-path.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { assertCompletedRestoreCustody, JournalSchema, restoreJournalFormat, checkRestoreInput } from "./authority-restore-evidence.js";
import { atomicJson, fail, privateDirectory, readProfileEvidence, readStrict } from "./control-files.js";
import { readControlUpgradeReceipt } from "./control-upgrade-receipt.js";
import { assertPriorRegistryLogicalBinding, priorControlUpgradeEvidence, validateStoppedControlUpgrade } from "./control-upgrade-source.js";
import { preflightFlatStartClean } from "./flat-start-clean.js";
import { assertLoginUpgradeCustody, hasLocalAdmission } from "./lease-custody.js";
import { rawLocator, type InstallationLocator } from "./locator-records.js";
import {
  LegacyInventoryOperationSchema,
  ProfileVerifierDocumentSchema,
  StoppedOperationV5Schema,
  StoppedLogicalProfileContinuitySchema,
  StoppedRegistryV5Schema,
  ProfileContinuitySchema,
  StoppedProfileContinuitySchema,
  StoppedProfileOperationSchema,
  StoppedProfileRegistryDocumentSchema, StoppedProfileRegistryDocumentV3Schema, StoppedProfileRegistryDocumentV4Schema,
  StoppedRestoreProfileContinuitySchema, securityKeyOnlyOperation, securityKeyOnlyRegistry, seededTimekeeperInitials,
} from "./profile-control-formats.js";
import { prepareIncompleteProfileDraft } from "./profile-draft.js";
import {
  publishStoppedLogin,
  assertLoginMembership,
  registryWithoutLogin,
  assertBrowserFormats,
  assertProfileOperationFormats,
  ProfilePublicationSchema,
  profileRegistryWitness,
  stoppedPublicationSource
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
  unlinkSync(intentPath); fsyncPath(control);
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
  unlinkSync(intentPath); fsyncPath(control);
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
  unlinkSync(intentPath); fsyncPath(control);
}

function assertCurrentProfileFormats(control: string, machine: string, locator: InstallationLocator): void {
  const document = readProfileEvidence(join(machine, "profiles.json"), ProfileRegistryDocumentSchema);
  const continuity = readProfileEvidence(join(control, "profile-registry.json"), ProfileContinuitySchema);
  if (document.installationId !== locator.installationId || continuity.installationId !== locator.installationId) fail("profile-registry-installation-mismatch");
  if (lstatMaybe(join(control, "profile-publication.json"))) {
    const file = readPrivateFile(join(control, "profile-publication.json"), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined) fail("profile-control-upgrade-pending-conversion-unsupported");
    const intent = ProfilePublicationSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
    if (!intent.success) fail("profile-control-upgrade-pending-conversion-unsupported");
    if (intent.data.kind === "incomplete-profile-draft") prepareIncompleteProfileDraft(control, locator, intent.data);
  }
  if (lstatMaybe(join(control, "journal.json"))) {
    const file = readPrivateFile(join(control, "journal.json"), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined || !JournalSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes))).success) fail("profile-control-upgrade-pending-conversion-unsupported");
  }
  if (!lstatMaybe(join(control, "profile-publication.json")) && !lstatMaybe(join(control, "journal.json")) && !lstatMaybe(join(control, "account-deletion.json"))
    && canonicalJsonStringify(profileRegistryWitness(locator.installationId, join(machine, "profiles.json"), document)) !== canonicalJsonStringify(continuity)) fail("profile-registry-continuity-mismatch");
}

type Recovery = Readonly<{
  restoreOperationId: string | undefined;
  settle(locator: InstallationLocator): void;
}>;

function checkPriorRestore(control: string, locator: InstallationLocator, operationId: string) {
  const journal = restoreJournalFormat(locator).parse(readStrict(join(control, "journal.json"), z.unknown()));
  const { restore, invalidation } = journal;
  if (journal.installationId !== locator.installationId || restore.operationId !== operationId
    || canonicalJsonStringify(journal.source) !== canonicalJsonStringify(locator)) fail("profile-restore-context-unavailable");
  checkRestoreInput(locator, restore);
  const { document, witness, path } = stoppedPublicationSource(control, locator);
  const prior = invalidation?.priorDocument ?? document;
  const continuity = restore.profile.continuity;
  if (prior.schemaVersion !== 5 || !prior.profiles.some(row => row.profileId === restore.profile.binding.profileId)
    || !same(profileRegistryWitness(locator.installationId, path, prior, StoppedOperationV5Schema), continuity)) fail("profile-restore-control-changed");
  if (invalidation && (!same(invalidation.continuity, continuity)
    || !same(invalidation.document, { ...prior, revision: prior.revision + 1, sessionGeneration: prior.sessionGeneration + 1 })
    || lstatMaybe(restore.stagedPath))) fail("profile-restore-invalidation-uncertain");
  const before = same(document, prior);
  if (!before && !same(document, invalidation?.document ?? null)) fail("profile-restore-invalidation-control-changed");
  if (!same(witness, continuity)) {
    const published = profileRegistryWitness(locator.installationId, path, document, StoppedOperationV5Schema);
    if (before || !same(witness, published)) fail("profile-restore-invalidation-control-changed");
  }
  assertLoginMembership(document, readStrict(join(locator.stateRoot, "machine", "profile-verifiers.json"), ProfileVerifierDocumentSchema));
}

function recoverLoginControl(paths: ProfileControlPaths, recovery: Recovery, stopped: boolean) {
  const { control, machine, resolvedLocator: locator } = paths;
  const exists = (name: string) => !!lstatMaybe(join(control, name));
  const pending = ["journal.json", "account-deletion.json", "profile-publication.json"].filter(exists);
  if (pending.length === 0) return false;
  assertNoSymlinkComponents(control);
  privateDirectory(control);
  assertNoSymlinkComponents(machine);
  privateDirectory(machine);
  if (pending.length !== 1 || ["login-removal.json", "device-recertification.json", "profile-control-upgrade.json",
    "browser-root-upgrade.json", "restore-control-upgrade.json", "registry-initials-upgrade.json", "security-key-only-upgrade.json"].some(exists)) {
    fail("profile-login-upgrade-conflicting-journals");
  }
  if (hasLocalAdmission(control)) fail("profile-login-upgrade-admission-busy");
  if (lstatMaybe(join(machine, "authority-seal-key")) || readPrivateFile(join(machine, "profile-pepper"), { label: "lock", maxBytes: 32 })?.bytes.length !== 32) {
    fail("profile-login-upgrade-key-ambiguous");
  }
  if (recovery.restoreOperationId !== undefined) {
    checkPriorRestore(control, locator, recovery.restoreOperationId);
    return true;
  }
  if (!stopped || pending[0] === "journal.json") fail("profile-login-upgrade-restore-recovery-required");
  assertLoginUpgradeCustody(control);
  recovery.settle(locator);
  return false;
}

function checkLoginStage(control: string, machine: string) {
  if (lstatMaybe(join(control, ".login-removal.stage"))) {
    if (["flat-start-clean.json", "login-removal.json", "journal.json", "account-deletion.json", "profile-publication.json",
      "device-recertification.json", "profile-control-upgrade.json", "browser-root-upgrade.json", "restore-control-upgrade.json",
      "registry-initials-upgrade.json", "security-key-only-upgrade.json"].some(name => lstatMaybe(join(control, name)))) {
      fail("profile-login-upgrade-conflicting-journals");
    }
    assertNoSymlinkComponents(machine);
    readStrict(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.literal(10) }));
  }
}

export function preflightProfileFormats(control: string, workspace: string, stoppedForward: boolean, recovery: Recovery): void {
  const { restoreOperationId } = recovery;
  if (!lstatMaybe(join(control, "installation.json"))) return;
  const locator = rawLocator(control, workspace), machine = join(locator.stateRoot, "machine");
  checkLoginStage(control, machine);
  if (preflightFlatStartClean(control, workspace, locator)) return;
  if (!lstatMaybe(machine)) return;
  assertProfileOperationFormats(machine);
  if (restoreOperationId !== undefined) {
    const pending = restoreJournalFormat(locator).safeParse(readStrict(join(control, "journal.json"), z.unknown()));
    if (!pending.success) fail("profile-restore-journal-invalid");
    if (pending.data.restore.operationId !== restoreOperationId || pending.data.installationId !== locator.installationId) fail("profile-restore-context-unavailable");
  }
  if (stoppedForward) upgradeControlVersions(control, locator);
  const marker = readProfileEvidence(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() }));
  const paths = { control, machine, resolvedLocator: locator };
  if (marker.schemaVersion === 10 || marker.schemaVersion === 11) assertBrowserFormats(paths, stoppedForward, restoreOperationId);
  if (marker.schemaVersion === 10 && (stoppedForward || restoreOperationId !== undefined)) {
    try { if (recoverLoginControl(paths, recovery, stoppedForward)) return; }
    catch (cause) {
      if (cause instanceof SyntaxError || cause instanceof z.ZodError) fail("profile-login-upgrade-evidence-invalid");
      throw cause;
    }
  }
  if (!lstatMaybe(join(control, "profile-control-upgrade.json"))) convertStoppedLogin(control, locator, stoppedForward);
  reconcileProfileControl(paths, readStrict(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() })).schemaVersion, stoppedForward);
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

type ProfileControlPaths = Readonly<{ control: string; machine: string; resolvedLocator: InstallationLocator }>;

function reconcileProfileControl({ control, machine, resolvedLocator: locator }: ProfileControlPaths, markerVersion: number, stoppedForward: boolean): void {
  const pending = join(control, "profile-control-upgrade.json");
  if (lstatMaybe(join(control, "device-recertification.json"))) fail("profile-control-upgrade-pending-conversion-unsupported");
  if (lstatMaybe(pending)) {
    if (!stoppedForward) fail("profile-control-upgrade-pending");
    for (const name of ["profile-publication.json", "journal.json"]) if (lstatMaybe(join(control, name))) fail("profile-control-upgrade-pending-conversion-unsupported");
    validateStoppedControlUpgrade(control, locator, readControlUpgradeReceipt(pending));
    return;
  }
  if (markerVersion === 11) return assertCurrentProfileFormats(control, machine, locator);
  if (!stoppedForward) fail("profile-control-upgrade-required");
  if (![2, 3, 4, 5, 6].includes(markerVersion)) fail("profile-control-upgrade-pending-conversion-unsupported");
  for (const name of ["profile-publication.json", "journal.json"]) if (lstatMaybe(join(control, name))) fail("profile-control-upgrade-pending-conversion-unsupported");
  const prior = readProfileEvidence(join(control, "profile-registry.json"), StoppedProfileContinuitySchema);
  if (markerVersion !== prior.schemaVersion + 1) fail("profile-control-upgrade-prior-mismatch");
  assertPriorRegistryLogicalBinding(locator, prior, readProfileEvidence(join(machine, "profiles.json"), StoppedProfileRegistryDocumentSchema));
}

const digest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);

export function convertStoppedLogin(control: string, locator: InstallationLocator, stopped: boolean,
  owner?: Parameters<typeof assertLoginUpgradeCustody>[1]): void {
  publishStoppedLogin(control, locator, () => {
    if (!stopped) fail("profile-control-upgrade-required");
    assertLoginUpgradeCustody(control, owner);
  });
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
