import { createHash, createHmac } from "node:crypto";
import { renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type ProfileRegistryDocument, ProfileOperationSchema, ProfileRegistryDocumentSchema, readyPeople } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { fsyncPath } from "../../private-path.js";
import { lstatMaybe } from "../process-root.js";
import { atomicJson, DigestSchema, fail, privateDirectory, readProfileEvidence, readStrict } from "./control-files.js";
import { controlUpgradeFile } from "./control-upgrade-files.js";
import { ControlUpgradeFileSchema } from "./control-upgrade-receipt.js";
import { hasLocalAdmission } from "./lease-custody.js";
import type { InstallationLocator } from "./locator-records.js";
import { priorControlUpgradeEvidence } from "./control-upgrade-source.js";
import { profileObservation } from "./registry-file-witness.js";
import { ProfileContinuitySchema, StoppedLogicalProfileContinuitySchema, StoppedProfileRegistryDocumentV3Schema, securityKeyOnlyRegistry, seededTimekeeperInitials, ProfileVerifierDocumentSchema, StoppedOperationV5Schema, StoppedRegistryV5Schema } from "./profile-control-formats.js";
import { profileRegistryWitness, readProfileOperations } from "./profile-registry-evidence.js";

const BackupSchema = z.strictObject({
  schemaVersion: z.literal(1), document: StoppedRegistryV5Schema, witness: ProfileContinuitySchema,
  operations: z.array(StoppedOperationV5Schema), verifiers: ProfileVerifierDocumentSchema,
  verifierFile: ControlUpgradeFileSchema, sealFile: ControlUpgradeFileSchema,
});
const IntentSchema = z.strictObject({ backup: BackupSchema, mac: DigestSchema });
type Backup = z.infer<typeof BackupSchema>;
const digest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");
const same = (left: unknown, right: unknown) => canonicalJsonStringify(left) === canonicalJsonStringify(right);

export function registryWithoutLogin(prior: Backup["document"]) {
  return ProfileRegistryDocumentSchema.parse({ ...prior, schemaVersion: 6,
    profiles: prior.profiles.map(({ relayEmail: _email, lastSignedInAt: _at, registration, ...row }) => {
      if (!registration.onboardingCompletion) return { ...row, registration };
      const { loginFree: _flag, ...onboardingCompletion } = registration.onboardingCompletion;
      return { ...row, registration: { ...registration, onboardingCompletion } };
    }) });
}

function converted(backup: Backup, installationId: string) {
  const { document, witness, operations, verifiers } = backup;
  const inventory = (rows: readonly { operationId: string }[]) => rows.map(row => ({ operationId: row.operationId, digest: digest(row) }));
  if (document.installationId !== installationId || witness.installationId !== installationId || witness.digest !== digest(document)
    || witness.revision !== document.revision || witness.generation !== document.sessionGeneration || !same(witness.operations, inventory(operations))) {
    fail("profile-registry-continuity-mismatch");
  }
  const count = readyPeople(document.profiles).length;
  if (count > 1) fail(`profile-multiple-people: ${count}`);
  const ids = new Set(document.profiles.map(row => row.profileId));
  const owners = new Set(verifiers.profiles.map(row => row.profileId));
  if (ids.size !== document.profiles.length || document.activeProfileId !== null && !ids.has(document.activeProfileId)
    || owners.size !== verifiers.profiles.length || verifiers.profiles.some(row => !ids.has(row.profileId))
    || new Set(verifiers.profiles.map(row => row.emailKey)).size !== verifiers.profiles.length
    || document.profiles.some(row => row.registration.workspace || row.registration.onboardingCompletion?.loginFree
      ? row.relayEmail !== undefined || row.migratedFromLegacy || owners.has(row.profileId)
      : !owners.has(row.profileId))) fail("profile-control-upgrade-verifier-membership");
  const next = registryWithoutLogin(document);
  const updated = operations.map(operation => {
    if (operation.kind !== "sign-up") return operation;
    if (!operation.workspace && !operation.onboarding?.abort && !operation.onboarding?.finish) fail("profile-login-upgrade-unfinished-draft");
    const { emailKey: _key, relay: _relay, ...setup } = operation;
    return ProfileOperationSchema.parse(setup);
  });
  return { document: next, operations: updated, witness: { ...witness, digest: digest(next), operations: inventory(updated) } };
}

function files(control: string, root: string) {
  const machine = join(root, "machine");
  privateDirectory(machine);
  return { root, control, machine, registry: join(machine, "profiles.json"), witness: join(control, "profile-registry.json"),
    marker: join(machine, "profile-registry-version.json"), verifier: join(machine, "profile-verifiers.json"),
    pepper: join(machine, "profile-pepper"), seal: join(machine, "authority-seal-key"), intent: join(control, "login-removal.json") };
}
type Files = ReturnType<typeof files>;

function key(path: string) {
  const file = readPrivateFile(path, { label: "lock", maxBytes: 32 });
  if (file?.bytes.length !== 32) fail("profile-authority-seal-key-invalid");
  return file.bytes;
}

function verifiedBackup(paths: Files, installationId: string) {
  const moved = !!lstatMaybe(paths.seal);
  if (moved === !!lstatMaybe(paths.pepper)) fail("profile-login-upgrade-key-ambiguous");
  const seal = moved ? paths.seal : paths.pepper;
  const mac = (backup: Backup) => createHmac("sha256", key(seal)).update("relay:login-removal:v1\0").update(canonicalJsonStringify(backup)).digest("hex");
  if (!lstatMaybe(paths.intent)) {
    if (moved) fail("profile-login-upgrade-source-changed");
    const backup = BackupSchema.parse({ schemaVersion: 1, document: readStrict(paths.registry, StoppedRegistryV5Schema),
      witness: readStrict(paths.witness, ProfileContinuitySchema), operations: readProfileOperations(paths.root, StoppedOperationV5Schema),
      verifiers: readStrict(paths.verifier, ProfileVerifierDocumentSchema), verifierFile: controlUpgradeFile(paths.verifier), sealFile: controlUpgradeFile(seal) });
    converted(backup, installationId);
    atomicJson(paths.intent, { backup, mac: mac(backup) });
  }
  let intent: z.infer<typeof IntentSchema>;
  try { intent = readStrict(paths.intent, IntentSchema); }
  catch (error) {
    if (error instanceof SyntaxError || error instanceof z.ZodError) fail("profile-login-upgrade-backup-changed");
    throw error;
  }
  if (mac(intent.backup) !== intent.mac || !same(controlUpgradeFile(seal), intent.backup.sealFile)) fail("profile-login-upgrade-backup-changed");
  return intent.backup;
}

function publication(paths: Files, before: Backup, after: ReturnType<typeof converted>) {
  const pending: (() => void)[] = [];
  function step(done: boolean, publish: () => void) {
    if (!done) pending.push(publish);
    else if (pending.length) fail("profile-login-upgrade-prefix-invalid");
  }
  function replace(path: string, value: unknown, prior: unknown, next: unknown) {
    if (!same(value, prior) && !same(value, next)) fail("profile-login-upgrade-source-changed");
    if (!same(prior, next)) step(same(value, next), () => atomicJson(path, next));
  }
  const operations = readProfileOperations(paths.root, z.union([StoppedOperationV5Schema, ProfileOperationSchema]));
  if (operations.length !== before.operations.length) fail("profile-login-upgrade-operation-membership");
  operations.forEach((row, index) => replace(join(paths.machine, "operations", `${row.operationId}.json`), row, before.operations[index], after.operations[index]));
  replace(paths.registry, readStrict(paths.registry, z.union([StoppedRegistryV5Schema, ProfileRegistryDocumentSchema])), before.document, after.document);
  replace(paths.witness, readStrict(paths.witness, ProfileContinuitySchema), before.witness, after.witness);
  step(!!lstatMaybe(paths.seal), () => { renameSync(paths.pepper, paths.seal); fsyncPath(paths.machine); });
  const present = !!lstatMaybe(paths.verifier);
  if (present && (!same(controlUpgradeFile(paths.verifier), before.verifierFile)
    || !same(readStrict(paths.verifier, ProfileVerifierDocumentSchema), before.verifiers))) fail("profile-login-upgrade-verifier-changed");
  step(!present, () => { unlinkSync(paths.verifier); fsyncPath(paths.machine); });
  replace(paths.marker, readStrict(paths.marker, z.unknown()), { schemaVersion: 10 }, { schemaVersion: 11 });
  return pending;
}

export function convertStoppedLogin(control: string, locator: InstallationLocator, stopped: boolean): void {
  const paths = files(control, locator.stateRoot);
  const marker = readStrict(paths.marker, z.strictObject({ schemaVersion: z.number().int() }));
  if (!lstatMaybe(paths.intent) && marker.schemaVersion !== 10) {
    if (marker.schemaVersion === 11) {
      if (lstatMaybe(paths.verifier) || lstatMaybe(paths.pepper)) fail("profile-login-upgrade-obsolete-files");
      key(paths.seal);
    }
    return;
  }
  if (!stopped) fail("profile-control-upgrade-required");
  if (hasLocalAdmission(control)) fail("profile-login-upgrade-admission-busy");
  assertMaintenanceCustodyAvailable("schema-upgrade");
  for (const name of ["journal.json", "profile-publication.json", "profile-control-upgrade.json", "account-deletion.json", "device-recertification.json"]) {
    if (lstatMaybe(join(control, name))) fail("profile-login-upgrade-pending-unsupported");
  }
  const before = verifiedBackup(paths, locator.installationId), after = converted(before, locator.installationId);
  for (const publish of publication(paths, before, after)) publish();
  if (publication(paths, verifiedBackup(paths, locator.installationId), after).length
    || !same(profileRegistryWitness(locator.installationId, paths.registry, after.document), after.witness)) fail("profile-login-upgrade-readback-failed");
  unlinkSync(paths.intent);
  fsyncPath(control);
}

export function readStoppedRegistry(control: string, locator: InstallationLocator, stoppedControlForward: boolean,
  assertHeld: () => void): ProfileRegistryDocument | undefined {
  if (stoppedControlForward
    && readProfileEvidence(join(locator.stateRoot, "machine", "profile-registry-version.json"), z.strictObject({ schemaVersion: z.number().int() })).schemaVersion === 5) {
    if (lstatMaybe(join(control, "profile-publication.json")) || lstatMaybe(join(control, "profile-control-upgrade.json"))) fail("profile-registry-publication-pending");
    const before = profileObservation(control, locator, true);
    const prior = readProfileEvidence(join(control, "profile-registry.json"), StoppedLogicalProfileContinuitySchema);
    const document = readProfileEvidence(join(locator.stateRoot, "machine", "profiles.json"), StoppedProfileRegistryDocumentV3Schema);
    priorControlUpgradeEvidence({ resolvedLocator: locator, prior, document });
    assertHeld();
    if (before !== profileObservation(control, locator, true)) fail("profile-registry-observation-changed");
    return registryWithoutLogin(securityKeyOnlyRegistry(seededTimekeeperInitials(document)));
  }
  return undefined;
}
