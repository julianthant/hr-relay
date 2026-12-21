import { createHmac } from "node:crypto";
import { renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ProfileOperationSchema, ProfileRegistryDocumentSchema, type ProfileOperation, type SignUpOperation, type ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { CanonicalCredentialPublicationSourceSchema } from "../../configuration/canonical-credential-store.js";
import { assertCompletedFlatBackup, bindLoginStoreWitnesses, loginControlDigest as digest, loginStoreWitnessDigests, prepareLoginBackupOwners,
  readLoginStoreWitnesses, sameLoginEvidence as same, type LoginPersonBackup, type StoppedLoginPlan, type VerifiedLoginPersonBackup } from "../stopped-login-plan.js";
import { fsyncPath } from "../../private-path.js";
import { lstatMaybe } from "../process-root.js";
import type { RuntimeLocator } from "../installation.js";
import { ProfileVerifierDocumentSchema, StoppedRegistryV5Schema, assertLoginMembership } from "../../stopped-login-formats.js";
import { assertLoginArchiveCurrent, assertNoRetainedVerifierStage, observeLoginArchive, observeLoginSeal, pinLoginJournal, publishLoginJournal,
  readLoginJournal, readLoginSealKey } from "./profile-login-journal.js";

type Registry = z.infer<typeof StoppedRegistryV5Schema>;
type Verifiers = z.infer<typeof ProfileVerifierDocumentSchema>;
type FileProof = z.infer<typeof CanonicalCredentialPublicationSourceSchema.shape.head>;
type Operation = Exclude<ProfileOperation, SignUpOperation> | (SignUpOperation & {
  emailKey: string | null;
  relay?: { email: string; salt: string; passwordVerifier: string } | undefined;
});
type Witness = { schemaVersion: 7; installationId: string; digest: string; revision: number; generation: number;
  operations: { operationId: string; digest: string }[] };
type Publication = { file: FileProof };
type ConversionPorts<P extends Publication> = Readonly<{
  digestSchema: z.ZodString;
  witnessSchema: z.ZodType<Witness>;
  operationSchema: z.ZodType<Operation>;
  publicationSchema: z.ZodType<P>;
  atomicJson: (path: string, value: unknown) => void;
  controlUpgradeFile: (path: string) => FileProof;
  fail: (reason: string) => never;
  privateDirectory: (path: string) => void;
  readStrict: <T>(path: string, schema: z.ZodType<T>) => T;
  readProfileOperations: <T extends { operationId: string }>(root: string, schema: z.ZodType<T>) => readonly T[];
  assertConvertibleSetup: (document: Registry, operation: Extract<Operation, { kind: "sign-up" }>) => void;
  assertLoginPublicationFile: (path: string, file: FileProof) => void;
  profileRegistryWitness: (installationId: string, path: string, document: ProfileRegistryDocument) => Witness;
  readLoginPublication: (path: string) => P | undefined;
  erasedDraftHead: (locator: RuntimeLocator, operation: SignUpOperation) => unknown;
  registeredLoginSuccessor: (source: { document: Registry; witness: Witness; verifiers: Verifiers }, publication: P,
    installationId: string, operations: Witness["operations"]) => { document: ProfileRegistryDocument; witness: Witness };
}>;

function loginSchemas<P extends Publication>(ports: ConversionPorts<P>) {
  const fields = { document: StoppedRegistryV5Schema, witness: ports.witnessSchema, operations: z.array(ports.operationSchema),
    verifiers: ProfileVerifierDocumentSchema, verifierFile: CanonicalCredentialPublicationSourceSchema.shape.head,
    sealFile: CanonicalCredentialPublicationSourceSchema.shape.head, archiveIdentity: ports.digestSchema };
  const original = z.strictObject({ schemaVersion: z.literal(3), ...fields });
  const person = z.strictObject({ profileId: z.uuid(),
    manifestName: z.string().regex(/^authority-g\d+-\d+-[0-9a-f-]{36}\.sqlite\.manifest\.json$/u),
    manifestDigest: ports.digestSchema, sourceIdentity: ports.digestSchema }) satisfies z.ZodType<LoginPersonBackup>;
  const bound = z.strictObject({ schemaVersion: z.literal(4), ...fields, locatorDigest: ports.digestSchema,
    authorityBackups: z.array(person).min(1).max(10_000), authorityWitnesses: z.array(ports.digestSchema).max(10_000), publication: ports.publicationSchema.optional() });
  return { original, bound, intent: z.strictObject({
    backup: z.discriminatedUnion("schemaVersion", [original, bound]), mac: ports.digestSchema }) };
}
type LoginSchemas<P extends Publication> = ReturnType<typeof loginSchemas<P>>;
type Intent<P extends Publication> = z.infer<LoginSchemas<P>["intent"]>;
type LoginConversion<P extends Publication> = Readonly<{ ports: ConversionPorts<P>; schemas: LoginSchemas<P> }>;
type Backup<P extends Publication> = Intent<P>["backup"];
function converted<P extends Publication>(ports: ConversionPorts<P>, backup: Backup<P>, installationId: string, publication?: P) {
  const { fail, registeredLoginSuccessor } = ports;
  const { document, witness, operations, verifiers } = backup;
  const inventory = (rows: readonly { operationId: string }[]) => rows.map(row => ({ operationId: row.operationId, digest: digest(row) }));
  if (!publication && (document.installationId !== installationId || witness.installationId !== installationId || witness.digest !== digest(document)
    || witness.revision !== document.revision || witness.generation !== document.sessionGeneration || !same(witness.operations, inventory(operations)))) {
    fail("profile-registry-continuity-mismatch");
  }
  const successor = publication && registeredLoginSuccessor(backup, publication, installationId, inventory(operations));
  const next = successor ? successor.document : assertLoginMembership(document, verifiers);
  const updated = operations.map(operation => convertOperation(ports.assertConvertibleSetup, document, operation));
  return { document: next, operations: updated, witness: { ...(successor?.witness ?? witness), digest: digest(next), operations: inventory(updated) } };
}

function convertOperation(assertConvertibleSetup: ConversionPorts<Publication>["assertConvertibleSetup"], document: Registry, operation: Operation) {
  if (operation.kind !== "sign-up") return operation;
  assertConvertibleSetup(document, operation);
  const { emailKey: _key, relay: _relay, ...setup } = operation;
  return ProfileOperationSchema.parse(setup);
}

function files<P extends Publication>(conversion: LoginConversion<P>, control: string, root: string) {
  const { privateDirectory } = conversion.ports;
  const machine = join(root, "machine");
  privateDirectory(machine);
  return { ...conversion, root, control, machine, stage: join(control, ".login-removal.stage"), registry: join(machine, "profiles.json"), witness: join(control, "profile-registry.json"),
    marker: join(machine, "profile-registry-version.json"), verifier: join(machine, "profile-verifiers.json"),
    pepper: join(machine, "profile-pepper"), seal: join(machine, "authority-seal-key"), intent: join(control, "login-removal.json"),
    publication: join(control, "profile-publication.json") };
}
type Files<P extends Publication> = ReturnType<typeof files<P>>;

function readLoginIntent<P extends Publication>(paths: Files<P>, archiveIdentity: string) {
  const { fail, readStrict, readProfileOperations, controlUpgradeFile, operationSchema, witnessSchema } = paths.ports;
  const { moved, path: seal, file: sealFile, key: sealKey } = observeLoginSeal(paths);
  const unpublished = !lstatMaybe(paths.intent);
  const sign = (backup: Backup<P>) => ({
    backup, mac: createHmac("sha256", sealKey).update("relay:login-removal:v1\0").update(canonicalJsonStringify(backup)).digest("hex"),
  });
  const original = () => paths.schemas.original.parse({ schemaVersion: 3, archiveIdentity, document: readStrict(paths.registry, StoppedRegistryV5Schema),
    witness: readStrict(paths.witness, witnessSchema), operations: readProfileOperations(paths.root, operationSchema),
    verifiers: readStrict(paths.verifier, ProfileVerifierDocumentSchema), verifierFile: controlUpgradeFile(paths.verifier), sealFile });
  const staged = unpublished && !!lstatMaybe(paths.stage);
  if (unpublished && moved) fail("profile-login-upgrade-source-changed");
  const intent = unpublished && !staged ? sign(original()) : readLoginJournal(staged ? paths.stage : paths.intent, paths.schemas.intent, paths.ports);
  if (!same(sign(intent.backup), intent) || !same(sealFile, intent.backup.sealFile)
    || !same(controlUpgradeFile(seal), sealFile)) fail("profile-login-upgrade-backup-changed");
  if (intent.backup.archiveIdentity !== archiveIdentity) fail("profile-login-upgrade-archive-changed");
  if (staged) assertStagedBackup(paths, original(), intent.backup);
  return { intent, unpublished, staged, sign, sealKey };
}
type LoginIntent<P extends Publication> = ReturnType<typeof readLoginIntent<P>>;
function readLoginWitnesses<P extends Publication>(paths: Files<P>, { intent: { backup }, unpublished, staged, sealKey }: LoginIntent<P>,
  publicationValidated: boolean) {
  const initial = unpublished && !staged && (publicationValidated || !lstatMaybe(paths.publication));
  const witnesses = readLoginStoreWitnesses(paths, backup.document, sealKey, initial);
  if (backup.schemaVersion === 4 && !same(loginStoreWitnessDigests(witnesses), backup.authorityWitnesses)) paths.ports.fail("profile-login-upgrade-backup-changed");
  return witnesses;
}
function readLoginEvidence<P extends Publication>(paths: Files<P>, archiveIdentity: string) {
  const source = readLoginIntent(paths, archiveIdentity);
  return { ...source, witnesses: readLoginWitnesses(paths, source, false) };
}
function assertLoginAuthority<P extends Publication>(paths: Files<P>, backup: Backup<P>) {
  const { fail } = paths.ports;
  const { file, key } = observeLoginSeal(paths);
  if (!same(file, backup.sealFile)) fail("profile-login-upgrade-backup-changed");
  if (backup.schemaVersion === 4 && !same(loginStoreWitnessDigests(readLoginStoreWitnesses(paths, backup.document, key, false)),
    backup.authorityWitnesses)) fail("profile-login-upgrade-backup-changed");
}
function assertStagedBackup<P extends Publication>(paths: Files<P>, before: z.infer<Files<P>["schemas"]["original"]>, backup: Backup<P>) {
  const expected = backup.schemaVersion === 3 ? before : { ...before, schemaVersion: 4,
    locatorDigest: backup.locatorDigest, authorityBackups: backup.authorityBackups, authorityWitnesses: backup.authorityWitnesses,
    ...(backup.publication === undefined ? {} : { publication: backup.publication }) };
  if (!same(expected, backup)) paths.ports.fail("profile-login-upgrade-backup-changed");
}

function publication<P extends Publication>(paths: Files<P>, before: Backup<P>, after: ReturnType<typeof converted<P>>, priorPublication?: P) {
  const { fail, atomicJson, readStrict, readProfileOperations, operationSchema, witnessSchema, controlUpgradeFile, assertLoginPublicationFile } = paths.ports;
  const pending: (() => void)[] = [];
  const parents = new Set([paths.control]);
  function step(path: string, done: boolean, publish: () => void) {
    if (!done) pending.push(publish);
    else if (pending.length) fail("profile-login-upgrade-prefix-invalid");
    else parents.add(dirname(path));
  }
  function replace(path: string, value: unknown, prior: unknown, next: unknown) {
    if (!same(value, prior) && !same(value, next)) fail("profile-login-upgrade-source-changed");
    if (!same(prior, next)) step(path, same(value, next), () => atomicJson(path, next));
  }
  const operations = readProfileOperations(paths.root, z.union([operationSchema, ProfileOperationSchema]));
  if (operations.length !== before.operations.length) fail("profile-login-upgrade-operation-membership");
  operations.forEach((row, index) => replace(join(paths.machine, "operations", `${row.operationId}.json`), row, before.operations[index], after.operations[index]));
  replace(paths.registry, readStrict(paths.registry, z.union([StoppedRegistryV5Schema, ProfileRegistryDocumentSchema])), before.document, after.document);
  replace(paths.witness, readStrict(paths.witness, witnessSchema), before.witness, after.witness);
  step(paths.seal, !!lstatMaybe(paths.seal), () => {
    renameSync(paths.pepper, paths.seal);
    fsyncPath(paths.machine);
  });
  const present = !!lstatMaybe(paths.verifier);
  if (present && (!same(controlUpgradeFile(paths.verifier), before.verifierFile)
    || !same(readStrict(paths.verifier, ProfileVerifierDocumentSchema), before.verifiers))) fail("profile-login-upgrade-verifier-changed");
  step(paths.verifier, !present, () => {
    unlinkSync(paths.verifier);
    fsyncPath(paths.machine);
  });
  replace(paths.marker, readStrict(paths.marker, z.unknown()), { schemaVersion: 10 }, { schemaVersion: 11 });
  const publicationPresent = !!lstatMaybe(paths.publication);
  if (publicationPresent) {
    if (priorPublication === undefined) return fail("profile-login-upgrade-publication-changed");
    assertLoginPublicationFile(paths.publication, priorPublication.file);
  }
  if (priorPublication !== undefined) step(paths.publication, !publicationPresent, () => {
    assertLoginPublicationFile(paths.publication, priorPublication.file);
    unlinkSync(paths.publication);
    fsyncPath(paths.control);
  });
  return { pending, parents };
}

type ConversionInput = Readonly<{ control: string; workspace: string; locator: RuntimeLocator }>;
function priorLoginPublication<P extends Publication>(paths: Files<P>, { intent, unpublished, staged }: LoginIntent<P>) {
  if (intent.backup.schemaVersion === 4) return intent.backup.publication;
  if (unpublished && !staged && intent.backup.document.profiles.length) return paths.ports.readLoginPublication(paths.publication);
  return undefined;
}

function inspectLogin<P extends Publication>(conversion: LoginConversion<P>, { control, locator }: ConversionInput, assertStopped: () => void) {
  const { fail, readStrict } = conversion.ports;
  const paths = files(conversion, control, locator.stateRoot);
  const marker = readStrict(paths.marker, z.strictObject({ schemaVersion: z.number().int() }));
  if (lstatMaybe(paths.stage) && (marker.schemaVersion !== 10 || lstatMaybe(paths.intent))) fail("profile-login-upgrade-backup-changed");
  if (!lstatMaybe(paths.intent) && marker.schemaVersion !== 10) {
    if (marker.schemaVersion === 11) {
      assertNoRetainedVerifierStage(paths);
      if (lstatMaybe(paths.verifier) || lstatMaybe(paths.pepper)) fail("profile-login-upgrade-obsolete-files");
      readLoginSealKey(paths.seal, fail);
    }
    return;
  }
  assertStopped();
  assertNoRetainedVerifierStage(paths);
  for (const name of ["journal.json", "account-deletion.json", "device-recertification.json"]) {
    if (lstatMaybe(join(control, name))) fail("profile-login-upgrade-pending-unsupported");
  }
  const source = readLoginIntent(paths, observeLoginArchive(paths, locator.installationId));
  const before = source.intent.backup;
  const priorPublication = priorLoginPublication(paths, source);
  const predecessor = source.unpublished && !source.staged && priorPublication !== undefined;
  const validated = predecessor ? converted(conversion.ports, before, locator.installationId, priorPublication) : undefined;
  const evidence = { ...source, witnesses: readLoginWitnesses(paths, source, predecessor) };
  const after = validated ?? converted(conversion.ports, before, locator.installationId, priorPublication);
  return { paths, evidence, before, after, priorPublication, installationId: locator.installationId,
    pending: publication(paths, before, after, priorPublication).pending };
}

export function createLoginConversion<P extends Publication>(ports: ConversionPorts<P>) {
  const conversion = { ports, schemas: loginSchemas(ports) };
  return {
    publishStoppedLogin: (input: ConversionInput, assertStopped: () => void, backupRequired: () => never) =>
      publishStoppedLogin(conversion, input, assertStopped, backupRequired),
    prepareLoginConversion: (input: ConversionInput, assertStopped: () => void, rootIdentity: string) =>
      prepareLoginConversion(conversion, input, assertStopped, rootIdentity),
  };
}
function publishStoppedLogin<P extends Publication>(conversion: LoginConversion<P>, input: ConversionInput, assertStopped: () => void,
  backupRequired: () => never): void {
  const source = inspectLogin(conversion, input, assertStopped);
  if (source === undefined) return;
  if (source.before.document.profiles.length || source.before.schemaVersion !== 3) backupRequired();
  assertCompletedFlatBackup(source.paths, input.workspace, source.before, { ...conversion.ports, backupRequired });
  publishLogin(source, source.evidence.intent, assertStopped);
}

function prepareLoginConversion<P extends Publication>(conversion: LoginConversion<P>, input: ConversionInput,
  assertStopped: () => void, rootIdentity: string): Pick<StoppedLoginPlan, "profileIds" | "backups" | "assertCurrent" | "publish"> | undefined {
  const { fail } = conversion.ports;
  const source = inspectLogin(conversion, input, assertStopped);
  if (source === undefined) return;
  const { before, evidence, priorPublication, pending } = source;
  const { profileIds, locatorDigest, held } = prepareLoginBackupOwners(input, before, { rootIdentity, assertStopped }, conversion.ports);
  if (before.schemaVersion === 3 && (!evidence.unpublished || evidence.staged)) fail("profile-login-upgrade-verified-authority-backup-required");
  if (before.schemaVersion === 4 && (before.locatorDigest !== locatorDigest
    || !same(before.authorityBackups.map(row => row.profileId), profileIds))) fail("profile-login-upgrade-verified-authority-backup-required");
  const current = () => {
    const observed = inspectLogin(conversion, input, held);
    if (observed !== undefined && observed.before.archiveIdentity !== before.archiveIdentity) fail("profile-login-upgrade-archive-changed");
    if (observed === undefined || !same(observed.evidence.intent, evidence.intent) || observed.evidence.unpublished !== evidence.unpublished
      || observed.evidence.staged !== evidence.staged || !same(observed.priorPublication ?? null, priorPublication ?? null)
      || observed.pending.length !== pending.length) return fail("profile-login-upgrade-source-changed");
    return observed;
  };
  return {
    profileIds, backups: before.schemaVersion === 4 ? before.authorityBackups : undefined,
    assertCurrent: () => { current(); },
    publish(verified: readonly VerifiedLoginPersonBackup[]) {
      const observed = current();
      if (!same(observed.evidence.witnesses, evidence.witnesses)) fail("profile-login-upgrade-source-changed");
      const backups = verified.map(row => row.backup);
      if (!same(backups.map(row => row.profileId), profileIds)
        || before.schemaVersion === 4 && !same(before.authorityBackups, backups)) fail("profile-login-upgrade-verified-authority-backup-required");
      const authorityWitnesses = bindLoginStoreWitnesses(observed.evidence.witnesses, verified, observed.evidence.sealKey, current);
      const bound = observed.paths.schemas.bound.parse({ ...before, schemaVersion: 4, locatorDigest, authorityBackups: backups, authorityWitnesses,
        ...(priorPublication === undefined ? {} : { publication: priorPublication }) });
      publishLogin(observed, observed.evidence.sign(bound), () => { held(); verified.forEach(row => row.assertSource()); });
    },
  };
}

function publishLogin<P extends Publication>({ paths, evidence, pending, after, priorPublication, installationId }: NonNullable<ReturnType<typeof inspectLogin<P>>>,
  intent: Intent<P>, assertCustody: () => void): void {
  const { fail, assertLoginPublicationFile } = paths.ports;
  const { archiveIdentity } = intent.backup;
  const assertStopped = () => {
    assertLoginArchiveCurrent(paths, { installationId, archiveIdentity }, assertCustody);
    assertLoginAuthority(paths, intent.backup);
  };
  assertStopped();
  if (evidence.unpublished) publishLoginJournal(paths, intent, () => {
    assertStopped();
    if (priorPublication !== undefined) assertLoginPublicationFile(paths.publication, priorPublication.file);
  });
  if (evidence.unpublished) assertStopped();
  const assertJournal = pinLoginJournal(paths);
  if (!same(readLoginEvidence(paths, archiveIdentity).intent, intent)) fail("profile-login-upgrade-backup-changed");
  const { pending: confirmed, parents } = publication(paths, intent.backup, after, priorPublication);
  if (confirmed.length !== pending.length) fail("profile-login-upgrade-source-changed");
  for (const parent of parents) fsyncPath(parent);
  for (const publish of confirmed) {
    assertStopped();
    if (priorPublication !== undefined) assertLoginPublicationFile(paths.publication, priorPublication.file);
    assertJournal();
    publish();
  }
  assertStopped();
  finishStoppedLogin(paths, intent, after, () => { assertStopped(); assertJournal(); });
}
function finishStoppedLogin<P extends Publication>(paths: Files<P>, intent: Intent<P>, after: ReturnType<typeof converted<P>>, assertStopped: () => void): void {
  const { fail, profileRegistryWitness } = paths.ports;
  const observed = readLoginEvidence(paths, intent.backup.archiveIdentity);
  const priorPublication = intent.backup.schemaVersion === 4 ? intent.backup.publication : undefined;
  if (observed.unpublished || !same(observed.intent, intent) || publication(paths, intent.backup, after, priorPublication).pending.length
    || !same(profileRegistryWitness(after.document.installationId, paths.registry, after.document), after.witness)) fail("profile-login-upgrade-readback-failed");
  assertStopped();
  unlinkSync(paths.intent);
  fsyncPath(paths.control);
}
