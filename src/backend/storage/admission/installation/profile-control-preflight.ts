import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ProfileOperationSchema, ProfileRegistryDocumentSchema, type ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { fsyncPath } from "../../private-path.js";
import { lstatMaybe } from "../process-root.js";
import { assertCompletedRestoreCustody, JournalSchema } from "./authority-restore-evidence.js";
import { atomicJson, fail, readProfileEvidence, readStrict } from "./control-files.js";
import { readControlUpgradeReceipt } from "./control-upgrade-receipt.js";
import { assertPriorRegistryLogicalBinding, priorControlUpgradeEvidence, validateStoppedControlUpgrade } from "./control-upgrade-source.js";
import { preflightFlatStartClean } from "./flat-start-clean.js";
import { hasLocalAdmission } from "./lease-custody.js";
import { rawLocator, type InstallationLocator } from "./locator-records.js";
import {
  ProfileContinuitySchema, StoppedLogicalProfileContinuitySchema, StoppedProfileContinuitySchema, StoppedProfileOperationSchema,
  StoppedProfileRegistryDocumentSchema, StoppedProfileRegistryDocumentV3Schema, StoppedProfileRegistryDocumentV4Schema,
  StoppedRestoreProfileContinuitySchema, securityKeyOnlyOperation, securityKeyOnlyRegistry, seededTimekeeperInitials,
} from "./profile-control-formats.js";
import { prepareIncompleteProfileDraft } from "./profile-draft.js";
import { assertBrowserFormats, assertProfileOperationFormats, ProfilePublicationSchema, profileRegistryWitness } from "./profile-registry-evidence.js";
import { profileObservation } from "./registry-file-witness.js";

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
/** Registry version 3 to 4 (marker 8 to 9). The intent fixes both documents first, so a stop at any later step finishes the same upgrade. */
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
  document: ProfileRegistryDocumentSchema, prior: ProfileContinuitySchema, current: ProfileContinuitySchema,
  operations: z.array(z.strictObject({ operationId: z.uuid(), prior: StoppedProfileOperationSchema, next: ProfileOperationSchema })).max(10_000) });
/** Registry version 4 to 5 (marker 9 to 10): Duo is security-key only. Stored operations lose their `touch` attempts, then the registry its retired `touch` receipts. */
function upgradeSecurityKeyOnly(control: string, locator: InstallationLocator): void {
  if (hasLocalAdmission(control)) fail("security-key-upgrade-admission-busy");
  const machine = join(locator.stateRoot, "machine"), registryPath = join(machine, "profiles.json"), witnessPath = join(control, "profile-registry.json"),
    versionPath = join(machine, "profile-registry-version.json"), intentPath = join(control, "security-key-only-upgrade.json");
  const operationPath = (operationId: string) => join(machine, "operations", `${operationId}.json`);
  const digest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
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
  const steps = [...intent.operations.map(row => step(readStrict(operationPath(row.operationId), z.union([StoppedProfileOperationSchema, ProfileOperationSchema])), row.prior, row.next)),
    step(readStrict(registryPath, z.union([StoppedProfileRegistryDocumentV4Schema, ProfileRegistryDocumentSchema])), intent.priorDocument, intent.document),
    step(readStrict(witnessPath, ProfileContinuitySchema), intent.prior, intent.current),
    readStrict(versionPath, z.strictObject({ schemaVersion: z.union([z.literal(9), z.literal(10)]) })).schemaVersion === 10 ? 1 : 0];
  if (steps.some((done, index) => index > 0 && done > (steps[index - 1] ?? 0))) fail("security-key-upgrade-prefix-invalid");
  for (const row of intent.operations) atomicJson(operationPath(row.operationId), row.next);
  atomicJson(registryPath, intent.document);
  if (canonicalJsonStringify(profileRegistryWitness(locator.installationId, registryPath, intent.document)) !== canonicalJsonStringify(intent.current)) fail("security-key-upgrade-source-changed");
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

export function preflightProfileFormats(control: string, workspace: string, stoppedForward: boolean, restoreOperationId?: string): void {
  if (!lstatMaybe(join(control, "installation.json"))) return;
  const locator = rawLocator(control, workspace), machine = join(locator.stateRoot, "machine");
  if (preflightFlatStartClean(control, workspace, locator)) return;
  if (!lstatMaybe(machine)) return;
  assertProfileOperationFormats(machine);
  if (restoreOperationId !== undefined) {
    const pending = readProfileEvidence(join(control, "journal.json"), JournalSchema);
    if (pending.phase !== "restoring" || pending.restore.operationId !== restoreOperationId || pending.installationId !== locator.installationId) fail("profile-restore-context-unavailable");
  }
  if (stoppedForward) { upgradeRestoreControl(control, locator); upgradeRegistryTimekeeperInitials(control, locator); upgradeSecurityKeyOnly(control, locator); }
  const marker = readProfileEvidence(join(machine, "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() }));
  if (marker.schemaVersion === 10) assertBrowserFormats({ control, machine, resolvedLocator: locator }, stoppedForward, restoreOperationId);
  reconcileProfileControl({ control, machine, resolvedLocator: locator }, marker.schemaVersion, stoppedForward);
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
  if (markerVersion === 10) return assertCurrentProfileFormats(control, machine, locator);
  if (!stoppedForward) fail("profile-control-upgrade-required");
  if (![2, 3, 4, 5, 6].includes(markerVersion)) fail("profile-control-upgrade-pending-conversion-unsupported");
  for (const name of ["profile-publication.json", "journal.json"]) if (lstatMaybe(join(control, name))) fail("profile-control-upgrade-pending-conversion-unsupported");
  const prior = readProfileEvidence(join(control, "profile-registry.json"), StoppedProfileContinuitySchema);
  if (markerVersion !== prior.schemaVersion + 1) fail("profile-control-upgrade-prior-mismatch");
  assertPriorRegistryLogicalBinding(locator, prior, readProfileEvidence(join(machine, "profiles.json"), StoppedProfileRegistryDocumentSchema));
}

export function readStoppedRegistry(control: string, locator: InstallationLocator, stoppedControlForward: boolean,
  assertHeld: () => void): ProfileRegistryDocument | undefined {
  if (stoppedControlForward
    && readProfileEvidence(join(locator.stateRoot, "machine", "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() })).schemaVersion === 5) {
    if (lstatMaybe(join(control, "profile-publication.json")) || lstatMaybe(join(control, "profile-control-upgrade.json"))) fail("profile-registry-publication-pending");
    const before = profileObservation(control, locator);
    const prior = readProfileEvidence(join(control, "profile-registry.json"), StoppedLogicalProfileContinuitySchema);
    const document = readProfileEvidence(join(locator.stateRoot, "machine", "profiles.json"), StoppedProfileRegistryDocumentV3Schema);
    priorControlUpgradeEvidence({ resolvedLocator: locator, prior, document });
    assertHeld();
    if (before !== profileObservation(control, locator)) fail("profile-registry-observation-changed");
    return securityKeyOnlyRegistry(seededTimekeeperInitials(document));
  }
  return undefined;
}
