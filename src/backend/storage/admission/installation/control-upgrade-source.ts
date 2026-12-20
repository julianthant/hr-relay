import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { ProfileVerifierDocumentSchema, StoppedRegistryV5Schema as ProfileRegistryDocumentSchema } from "./profile-control-formats.js";
type ProfileRegistryDocument = z.infer<typeof ProfileRegistryDocumentSchema>;
import { credentialHeadStateOf } from "../../../../rules/storage/credential-head.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { encodePrivate } from "../../../../rules/validation/private-equal.js";
import { CanonicalCredentialHeadSchema, CredentialMaintenanceHold, type CanonicalCredentialConversionPlan } from "../../configuration/canonical-credential-store.js";
import type { StoppedDuoContinuityRow as DuoContinuityRow } from "../../configuration/credential-conversion.js";
import { credentialKeyCustody } from "../../configuration/credential-key-custody.js";
import { fileIdentityObservation, readPrivateFile, sameDirectory } from "../../configuration/credential-safe-file.js";
import { fileStatus, fileTimestampMilliseconds, privateFileNumber } from "../../file-identity.js";
import { assertCanonicalProfileBinding } from "../../sqlite/profile-local-databases.js";
import { parseStoppedBrowserRootUpgradeSource, type StoppedBrowserRootsDocument } from "../../browser-root-contract.js";
import { assertNoSymlinkComponents, lstatMaybe } from "../process-root.js";
import { assertCompletedRestoreCustody } from "./authority-restore-evidence.js";
import { DigestSchema, fail, privateDirectory, readProfileEvidence } from "./control-files.js";
import { assertControlUpgradeBackupRow, controlUpgradeFile, retainedControlUpgradeEntry, sameControlUpgradeFile } from "./control-upgrade-files.js";
import type { StoppedControlUpgradeReceipt } from "./control-upgrade-receipt.js";
import type { InstallationLocator } from "./locator-records.js";
import { LegacyInventoryOperationSchema, StoppedProfileOperationSchema, ProfileContinuitySchema, StoppedProfileContinuitySchema,
  StoppedProfileRegistryDocumentSchema, StoppedProfileRegistryDocumentV3Schema,
  securityKeyOnlyRegistry, seededTimekeeperInitials } from "./profile-control-formats.js";
import { profileOperationInventory, profileRegistryWitness } from "./profile-registry-evidence.js";

function assertProfileCredentialKeyMembership(locator: InstallationLocator, heads: Readonly<LegacyControl["erasures"]>): void {
  const directory = join(locator.stateRoot, "machine", "credential-keys");
  assertNoSymlinkComponents(directory); privateDirectory(directory);
  const expected = heads.filter(row => row.credentialKey !== undefined).map(row => `${row.profileId}.json`).sort();
  if (canonicalJsonStringify(readdirSync(directory).sort()) !== canonicalJsonStringify(expected)) fail("profile-credential-key-unowned");
  for (const row of heads) {
    const anchor = row.credentialKey;
    if (anchor === undefined) fail("profile-control-upgrade-credential-conversion-required");
    const file = readPrivateFile(join(directory, `${row.profileId}.json`), { label: "lock", maxBytes: 4096 });
    if (file === undefined) fail("credential-key-required");
    const raw = z.looseObject({ schemaVersion: z.union([z.literal(1), z.literal(2)]), installationId: z.uuid(), profileId: z.uuid(), keyId: z.uuid(), legacyWitness: z.literal(true).optional() })
      .parse(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)));
    if (raw.installationId !== locator.installationId || raw.profileId !== row.profileId || raw.keyId !== anchor.keyId
      || anchor.binding.installationId !== raw.installationId || anchor.binding.profileId !== raw.profileId) fail("profile-credential-key-unowned");
    let bytes = file.bytes;
    if (raw.schemaVersion === 2 && raw.legacyWitness === true) {
      const metadata = z.strictObject({ schemaVersion: z.literal(2), installationId: z.uuid(), profileId: z.uuid(), keyId: z.uuid(), keyDigest: DigestSchema, legacyWitness: z.literal(true) }).parse(raw);
      const { legacyWitness: _legacyWitness, ...native } = metadata;
      bytes = Buffer.from(encodePrivate(credentialKeyCustody.read(native)));
    }
    if (!sameDirectory(file.identity, anchor.file)
      || createHash("sha256").update(bytes).digest("hex") !== anchor.file.digest) fail("profile-credential-key-unowned");
  }
}

function assertDuoMembership(locator: InstallationLocator, document: ProfileRegistryDocument, rows: readonly DuoContinuityRow[]): void {
  if (rows.length !== document.profiles.length || new Set(rows.map(row => row.profileId)).size !== rows.length
    || rows.some(row => !document.profiles.some(profile => profile.profileId === row.profileId))) fail("duo-profile-membership-mismatch");
  const directory = join(locator.stateRoot, "machine", "duo-credentials");
  assertNoSymlinkComponents(directory);
  if (lstatMaybe(directory)) {
    privateDirectory(directory);
    const expected = rows.filter(row => row.state !== "never-initialized").map(row => `${row.profileId}.json`).sort();
    if (canonicalJsonStringify(readdirSync(directory).sort()) !== canonicalJsonStringify(expected)) fail("duo-document-membership-mismatch");
  }
  for (const row of rows) {
    const path = join(directory, `${row.profileId}.json`);
    if (row.state === "never-initialized") { if (lstatMaybe(path)) fail("duo-document-membership-mismatch"); }
    else if (!sameControlUpgradeFile(path, row.document, 25 * 1024 * 1024)) fail("duo-document-custody-changed");
  }
}

function assertErasureMembership(document: ProfileRegistryDocument, heads: Readonly<LegacyControl["erasures"]>): void {
  if (heads.length !== document.profiles.length || new Set(heads.map(row => row.profileId)).size !== heads.length
    || heads.some(head => !document.profiles.some(row => row.profileId === head.profileId && row.registration.operationId === head.originOperationId))) fail("profile-erasure-membership-mismatch");
}

export function assertPriorRegistryLogicalBinding(locator: InstallationLocator, prior: PriorControl, document: PriorRegistry): void {
  if ("revision" in prior ? document.schemaVersion !== 3 || document.installationId !== locator.installationId
    || prior.revision !== document.revision : document.schemaVersion !== 2) fail("profile-control-upgrade-prior-mismatch");
  const operations = profileOperationInventory(locator.stateRoot, prior.schemaVersion <= 4 ? LegacyInventoryOperationSchema : StoppedProfileOperationSchema);
  const logicalOperations = prior.operations.map(({ operationId, digest }) => ({ operationId, digest }));
  if (prior.installationId !== locator.installationId || prior.generation !== document.sessionGeneration
    || prior.digest !== createHash("sha256").update(canonicalJsonStringify(document)).digest("hex")
    || canonicalJsonStringify(logicalOperations) !== canonicalJsonStringify(operations)) fail("profile-control-upgrade-prior-mismatch");
}

type PriorControl = z.infer<typeof StoppedProfileContinuitySchema>;
type PriorRegistry = z.infer<typeof StoppedProfileRegistryDocumentSchema>;
type LogicalControl = Extract<PriorControl, { schemaVersion: 5 | 6 }>;
type LegacyControl = Exclude<PriorControl, LogicalControl>;
type SourceCustody = Readonly<{
  plans: readonly { profileId: string; plan: CanonicalCredentialConversionPlan }[];
  browsers: StoppedBrowserRootsDocument | undefined;
  assertBinding: typeof assertCanonicalProfileBinding;
}>;

export function priorControlUpgradeEvidence({ resolvedLocator: locator, prior,
  document = readProfileEvidence(join(locator.stateRoot, "machine", "profiles.json"), StoppedProfileRegistryDocumentSchema),
  plans = [], browsers, assertBinding = assertCanonicalProfileBinding,
}: Readonly<{ resolvedLocator: InstallationLocator; prior: PriorControl; document?: PriorRegistry | undefined;
  plans?: SourceCustody["plans"] | undefined; browsers?: StoppedBrowserRootsDocument | undefined;
  assertBinding?: typeof assertCanonicalProfileBinding }>): string {
  const browserPath = join(locator.stateRoot, "machine", "browser-roots.json");
  if (lstatMaybe(browserPath) !== undefined && (browsers === undefined || canonicalJsonStringify(parseStoppedBrowserRootUpgradeSource(readProfileEvidence(browserPath, z.unknown()))) !== publishedBrowserJson(browsers))) fail("profile-control-upgrade-browser-source-changed");
  const custody = { plans, browsers, assertBinding };
  if (prior.schemaVersion === 5 || prior.schemaVersion === 6) return logicalControlSource(locator, prior, document, custody);
  return legacyControlSource(locator, prior, document, custody);
}

function logicalControlSource(locator: InstallationLocator, prior: LogicalControl, document: PriorRegistry,
  { plans, browsers, assertBinding }: SourceCustody): string {
  assertPriorRegistryLogicalBinding(locator, prior, document);
  if (document.profiles.some(row => row.lifecycle !== "ready" || row.credentialState !== "saved") || plans.length !== 0) fail("profile-control-upgrade-pending-conversion-unsupported");
  const machine = join(locator.stateRoot, "machine"), known = ["profiles.json", "profile-registry-version.json", "profile-verifiers.json", "profile-pepper", "credential-keys", "credential-operations", "operations", "duo-credentials", ...(browsers === undefined ? [] : ["browser-roots.json"])];
  privateDirectory(machine);
  if (readdirSync(machine).some(name => !known.includes(name))) fail("profile-control-upgrade-machine-membership-unknown");
  for (const name of ["credential-keys", "duo-credentials"]) {
    const directory = join(machine, name); privateDirectory(directory);
    if (canonicalJsonStringify(readdirSync(directory).sort()) !== canonicalJsonStringify(document.profiles.map(row => `${row.profileId}.json`).sort())) fail("profile-control-upgrade-credential-membership");
  }
  const operations = profileOperationInventory(locator.stateRoot, StoppedProfileOperationSchema)
    .map(row => readProfileEvidence(join(machine, "operations", `${row.operationId}.json`), StoppedProfileOperationSchema));
  if (operations.some(row => row.kind !== "logout" || row.phase !== "complete")) fail("profile-control-upgrade-operation-pending");
  const verifiers = readProfileEvidence(join(machine, "profile-verifiers.json"), ProfileVerifierDocumentSchema);
  if (canonicalJsonStringify(verifiers.profiles.map(row => row.profileId).sort()) !== canonicalJsonStringify(document.profiles.map(row => row.profileId).sort())) fail("profile-control-upgrade-verifier-membership");
  const pepper = readPrivateFile(join(machine, "profile-pepper"), { label: "lock", maxBytes: 32 });
  if (pepper?.bytes.length !== 32) fail("profile-control-upgrade-pepper-invalid");
  const profiles = document.profiles.map(profile => {
    const root = join(locator.stateRoot, "profiles", profile.profileId), path = join(root, "state.db");
    assertBinding(path, { installationId: locator.installationId, profileId: profile.profileId });
    if (lstatMaybe(join(machine, "credential-operations", `${profile.profileId}.json`))) throw new CredentialMaintenanceHold("CREDENTIAL_OPERATION_PENDING");
    const head = readProfileEvidence(join(machine, "credential-keys", `${profile.profileId}.json`), CanonicalCredentialHeadSchema);
    if (credentialHeadStateOf(head, "absent") !== "active" || head.installationId !== locator.installationId || head.profileId !== profile.profileId) fail("profile-control-upgrade-canonical-head-unavailable");
    for (const record of prior.completedRestores.filter(row => row.profile.profileId === profile.profileId)) assertCompletedRestoreCustody(locator, record);
    const database = fileStatus(path);
    return { profileId: profile.profileId, head, database: { ...fileIdentityObservation({ device: database.dev, inode: database.ino }, { preserveSafeNumbers: true }), size: privateFileNumber(database.size), ...fileTimestampMilliseconds(database) },
      files: [join(machine, "credential-keys", `${profile.profileId}.json`), join(root, "credentials", "protected.json"), join(root, "credentials", "chatgpt-account.json"), join(machine, "duo-credentials", `${profile.profileId}.json`)]
        .map(path => ({ path, file: controlUpgradeFile(path, 25 * 1024 * 1024) })) };
  });
  return canonicalJsonStringify({ prior, profiles, verifiers: controlUpgradeFile(join(machine, "profile-verifiers.json")), pepper: controlUpgradeFile(join(machine, "profile-pepper")) });
}

function assertLegacySuspectMembership(locator: InstallationLocator, prior: LegacyControl, document: PriorRegistry): void {
  for (const profile of document.profiles) {
    const suspects = join(locator.stateRoot, "profiles", profile.profileId, "backups", "suspects");
    assertNoSymlinkComponents(suspects);
    if (prior.schemaVersion >= 3 && "completedRestores" in prior) {
      for (const record of prior.completedRestores.filter(row => row.profile.profileId === profile.profileId)) assertCompletedRestoreCustody(locator, record);
    } else if (lstatMaybe(suspects)) {
      privateDirectory(suspects);
      if (readdirSync(suspects).length !== 0) fail("profile-control-upgrade-suspect-custody-unproved");
    }
  }
}

function assertLegacyMachineMembership({ machine, browsers, prior, plans, document, currentDocument, resolvedLocator: locator }: Readonly<{
  machine: string; browsers: SourceCustody["browsers"]; prior: LegacyControl; plans: SourceCustody["plans"];
  document: PriorRegistry; currentDocument: ProfileRegistryDocument; resolvedLocator: InstallationLocator;
}>): void {
  const known = new Set([...(browsers === undefined ? [] : ["browser-roots.json"]), "profiles.json", "profile-registry-version.json", "profile-verifiers.json", "profile-pepper", "credential-keys", "erasures", "operations", ...(prior.schemaVersion !== 1 || plans.length !== 0 ? ["duo-credentials"] : []), ...(plans.length !== 0 ? ["credential-operations"] : [])]);
  privateDirectory(machine);
  if (readdirSync(machine).some(name => !known.has(name))) fail("profile-control-upgrade-machine-membership-unknown");
  const verifiers = readProfileEvidence(join(machine, "profile-verifiers.json"), ProfileVerifierDocumentSchema);
  if (verifiers.profiles.length !== document.profiles.length || new Set(verifiers.profiles.map(row => row.profileId)).size !== verifiers.profiles.length
    || verifiers.profiles.some(row => !document.profiles.some(profile => profile.profileId === row.profileId))) fail("profile-control-upgrade-verifier-membership");
  const pepper = readPrivateFile(join(machine, "profile-pepper"), { label: "lock", maxBytes: 32 });
  if (pepper === undefined || pepper.bytes.length !== 32) fail("profile-control-upgrade-pepper-invalid");
  const pendingOperations = profileOperationInventory(locator.stateRoot, LegacyInventoryOperationSchema)
    .map(row => readProfileEvidence(join(machine, "operations", `${row.operationId}.json`), LegacyInventoryOperationSchema));
  if (pendingOperations.some(operation => operation.kind !== "logout" || operation.phase !== "complete")) fail("profile-control-upgrade-operation-pending");
  assertErasureMembership(currentDocument, prior.erasures);
  if (plans.length === 0) assertProfileCredentialKeyMembership(locator, prior.erasures);
}

function legacyControlSource(locator: InstallationLocator, prior: LegacyControl, document: PriorRegistry,
  { plans, browsers, assertBinding }: SourceCustody): string {
  if (document.profiles.some(row => row.credentialState === "wiped")) throw new CredentialMaintenanceHold("CREDENTIAL_CONVERSION_UNSUPPORTED", { cause: new Error("profile-control-upgrade-wiped-credentials-unproved") });
  const machine = join(locator.stateRoot, "machine");
  if (document.profiles.some(row => row.lifecycle !== "ready" || row.credentialState !== "saved")) fail("profile-control-upgrade-pending-conversion-unsupported");
  assertPriorRegistryLogicalBinding(locator, prior, document);
  const currentDocument = securityKeyOnlyRegistry(seededTimekeeperInitials(StoppedProfileRegistryDocumentV3Schema.parse({ ...document, schemaVersion: 3, installationId: locator.installationId, revision: 1 })));
  if (plans.length !== 0 && (plans.length !== document.profiles.length || new Set(plans.map(row => row.profileId)).size !== plans.length
    || plans.some(row => !document.profiles.some(profile => profile.profileId === row.profileId)))) fail("profile-control-upgrade-plan-membership");
  if (plans.length === 0 && prior.schemaVersion === 1 && lstatMaybe(join(machine, "duo-credentials"))) fail("profile-control-upgrade-duo-material-present");
  if (plans.length === 0 && prior.schemaVersion !== 1) assertDuoMembership(locator, currentDocument, prior.duo);
  assertLegacySuspectMembership(locator, prior, document);
  assertLegacyMachineMembership({ machine, browsers, prior, plans, document, currentDocument, resolvedLocator: locator });
  const profiles = prior.erasures.map(row => {
    if (row.credentialKey === undefined) fail("profile-control-upgrade-credential-conversion-required");
    const root = join(locator.stateRoot, "profiles", row.profileId), path = join(root, "state.db");
    assertBinding(path, { installationId: locator.installationId, profileId: row.profileId });
    const metadata = fileStatus(path);
    const conversion = plans.find(plan => plan.profileId === row.profileId)?.plan.operation;
    const credentialFiles = [join(locator.stateRoot, "machine", "credential-keys", `${row.profileId}.json`),
      join(root, "credentials", "protected.json"), join(root, "credentials", "chatgpt-account.json")].map(path => {
      const file = readPrivateFile(path, { label: "protected.json", maxBytes: 25 * 1024 * 1024 });
      const actual = file === undefined ? { state: "absent" as const } : { state: "present" as const,
        ...fileIdentityObservation(file.identity, { preserveSafeNumbers: true }), digest: createHash("sha256").update(file.bytes).digest("hex") };
      if (conversion === undefined) return { path, file: actual };
      const head = dirname(path) === join(machine, "credential-keys");
      const planned = head ? conversion.priorHead : conversion.files.find(file => file.kind === (basename(path) === "protected.json" ? "protected" : "chatgpt"))?.prior;
      if (planned === undefined) fail("profile-control-upgrade-plan-membership");
      const published = head ? Buffer.from(canonicalJsonStringify(conversion.head)) : Buffer.from(conversion.files.find(file => file.kind === (basename(path) === "protected.json" ? "protected" : "chatgpt"))?.bytes ?? "", "base64");
      if (canonicalJsonStringify(actual) !== canonicalJsonStringify(planned) && (file === undefined || !file.bytes.equals(published))) fail("profile-control-upgrade-credential-source-changed");
      return { path, file: planned };
    });
    return { profileId: row.profileId, credentialFiles, database: { ...fileIdentityObservation({ device: metadata.dev, inode: metadata.ino }, { preserveSafeNumbers: true }),
      size: privateFileNumber(metadata.size), ...fileTimestampMilliseconds(metadata) } };
  });
  return canonicalJsonStringify({ prior, profiles, verifiers: controlUpgradeFile(join(machine, "profile-verifiers.json")), pepper: controlUpgradeFile(join(machine, "profile-pepper")) });
}

export function convertedProfileRegistry(locator: InstallationLocator, prior: z.infer<typeof StoppedProfileRegistryDocumentSchema>): ProfileRegistryDocument {
  if (prior.schemaVersion === 3) {
    if (prior.installationId !== locator.installationId) fail("profile-registry-installation-mismatch");
    return securityKeyOnlyRegistry(seededTimekeeperInitials(prior));
  }
  return securityKeyOnlyRegistry(seededTimekeeperInitials(StoppedProfileRegistryDocumentV3Schema.parse({ ...prior, schemaVersion: 3, installationId: locator.installationId, revision: 1 })));
}
export function convertedProfileControl(locator: InstallationLocator, _prior: z.infer<typeof StoppedProfileContinuitySchema>, document: ProfileRegistryDocument) {
  return profileRegistryWitness(locator.installationId, join(locator.stateRoot, "machine", "profiles.json"), document, StoppedProfileOperationSchema);
}
export function publishedBrowserJson(plan: StoppedBrowserRootsDocument): string {
  if (plan.roots.some(row => row.launch.state !== "closed" || row.native?.phase !== "observed")) fail("profile-control-upgrade-browser-closure-unproved");
  return canonicalJsonStringify(parseStoppedBrowserRootUpgradeSource({ ...plan, roots: plan.roots.map(({ native: _native, ...row }) => row) }));
}

function assertControlUpgradeReceiptSource(locator: InstallationLocator, receipt: StoppedControlUpgradeReceipt,
  assertBinding: typeof assertCanonicalProfileBinding): void {
  if (receipt.installationId !== locator.installationId
    || canonicalJsonStringify(convertedProfileRegistry(locator, receipt.priorDocument)) !== canonicalJsonStringify(receipt.document)
    || canonicalJsonStringify(convertedProfileControl(locator, receipt.prior, receipt.document)) !== canonicalJsonStringify(receipt.current)
    || priorControlUpgradeEvidence({ resolvedLocator: locator, prior: receipt.prior, document: receipt.priorDocument,
      plans: receipt.credentials, browsers: receipt.browsers, assertBinding }) !== receipt.sourceEvidence) fail("profile-control-upgrade-source-changed");
  if (receipt.browsers.installationId !== locator.installationId || receipt.browsers.roots.some(row => row.native?.operationId !== receipt.operationId
    || !receipt.document.profiles.some(profile => profile.profileId === row.profileId))) fail("profile-control-upgrade-browser-membership");
  if (receipt.phase !== "preparing") {
    const expectedCredentials = receipt.prior.schemaVersion === 5 || receipt.prior.schemaVersion === 6 ? [] : receipt.document.profiles.map(row => row.profileId).sort();
    if (canonicalJsonStringify(receipt.credentials.map(row => row.profileId).sort()) !== canonicalJsonStringify(expectedCredentials)
      || canonicalJsonStringify(receipt.backups.map(row => row.profileId).sort()) !== canonicalJsonStringify(receipt.document.profiles.map(row => row.profileId).sort())) fail("profile-control-upgrade-plan-membership");
  }
}

function assertControlUpgradeBackups(backupDirectory: string, prefix: string, receipt: StoppedControlUpgradeReceipt,
  readRetained: RetainedEvidence): void {
  privateDirectory(backupDirectory);
  const expectedNames = [...receipt.retained.map(row => row.name), ...receipt.backups.filter(row => lstatMaybe(join(backupDirectory, row.directory))).map(row => row.directory), ...["registry", "control", "marker"].map(role => `${receipt.operationId}.${role}.before.json`),
    ...["registry.stage", "control.stage", "marker.stage", "browser.stage", "receipt.json"].filter(suffix => lstatMaybe(`${prefix}.${suffix}`)).map(suffix => `${receipt.operationId}.${suffix}`)];
  if (canonicalJsonStringify(readdirSync(backupDirectory).sort()) !== canonicalJsonStringify(expectedNames.sort())) fail("profile-control-upgrade-backup-membership");
  for (const row of receipt.backups) assertControlUpgradeBackupRow(backupDirectory, receipt, row);
  for (const row of receipt.retained) if (canonicalJsonStringify(readRetained(row.name)) !== canonicalJsonStringify(row)) fail("profile-control-upgrade-retained-changed");
  for (const [role, expected] of [["registry", receipt.registryBackup], ["control", receipt.controlBackup], ["marker", receipt.markerBackup]] as const) {
    if (!sameControlUpgradeFile(`${prefix}.${role}.before.json`, expected)) fail("profile-control-upgrade-backup-changed");
  }
  if (canonicalJsonStringify(readProfileEvidence(`${prefix}.registry.before.json`, StoppedProfileRegistryDocumentSchema)) !== canonicalJsonStringify(receipt.priorDocument)
    || canonicalJsonStringify(readProfileEvidence(`${prefix}.control.before.json`, StoppedProfileContinuitySchema)) !== canonicalJsonStringify(receipt.prior)) fail("profile-control-upgrade-backup-diverged");
  readProfileEvidence(`${prefix}.marker.before.json`, z.strictObject({ schemaVersion: z.literal(receipt.prior.schemaVersion + 1) }));
}

function assertControlUpgradeBrowserStage(locator: InstallationLocator, prefix: string, receipt: StoppedControlUpgradeReceipt,
  browserJson: string | undefined): void {
  const browserPath = join(locator.stateRoot, "machine", "browser-roots.json"), browserStage = `${prefix}.browser.stage`, stagedBrowser = lstatMaybe(browserStage);
  if (receipt.phase === "preparing") {
    if (lstatMaybe(browserPath) || (stagedBrowser && receipt.browserStageDigest === undefined)) fail("profile-control-upgrade-publication-uncertain");
    if (browserJson !== undefined && (receipt.browserStageDigest !== createHash("sha256").update(browserJson).digest("hex")
      || (stagedBrowser && controlUpgradeFile(browserStage).digest !== receipt.browserStageDigest))) fail("profile-control-upgrade-browser-stage-changed");
  } else {
    const path = stagedBrowser ? browserStage : browserPath;
    if (!sameControlUpgradeFile(path, receipt.browserStage) || canonicalJsonStringify(parseStoppedBrowserRootUpgradeSource(readProfileEvidence(path, z.unknown()))) !== browserJson) fail("profile-control-upgrade-browser-stage-changed");
    if (stagedBrowser ? lstatMaybe(browserPath) : receipt.phase !== "publishing") fail("profile-control-upgrade-publication-uncertain");
  }
}

type RetainedEvidence = (name: string) => ReturnType<typeof retainedControlUpgradeEntry>;
type UpgradeSourceChecks = Readonly<{ readRetained?: RetainedEvidence; assertBinding?: typeof assertCanonicalProfileBinding }>;

export function validateStoppedControlUpgrade(control: string, locator: InstallationLocator, receipt: StoppedControlUpgradeReceipt,
  { readRetained = name => retainedControlUpgradeEntry(join(control, "profile-control-upgrades"), name, locator.installationId),
    assertBinding = assertCanonicalProfileBinding }: UpgradeSourceChecks = {}) {
  const backupDirectory = join(control, "profile-control-upgrades"), registryPath = join(locator.stateRoot, "machine", "profiles.json"),
    controlPath = join(control, "profile-registry.json"), markerPath = join(locator.stateRoot, "machine", "profile-registry-version.json");
  assertControlUpgradeReceiptSource(locator, receipt, assertBinding);
  const browserJson = receipt.phase === "preparing" && receipt.browserStageDigest === undefined ? undefined : publishedBrowserJson(receipt.browsers);
  const prefix = join(backupDirectory, receipt.operationId);
  assertControlUpgradeBackups(backupDirectory, prefix, receipt, readRetained);
  assertControlUpgradeBrowserStage(locator, prefix, receipt, browserJson);
  const stages = [[registryPath, `${prefix}.registry.stage`, receipt.priorRegistry, receipt.registryStage],
    [controlPath, `${prefix}.control.stage`, receipt.priorControl, receipt.controlStage],
    [markerPath, `${prefix}.marker.stage`, receipt.priorMarker, receipt.markerStage]] as const;
  let unpublished = false;
  for (const [path, stage, before, after] of stages) {
    if (lstatMaybe(stage)) {
      unpublished = true;
      if (!sameControlUpgradeFile(path, before) || !sameControlUpgradeFile(stage, after)) fail("profile-control-upgrade-publication-uncertain");
    } else if (unpublished || !sameControlUpgradeFile(path, after)) fail("profile-control-upgrade-publication-uncertain");
  }
  const staged = (role: string, path: string) => lstatMaybe(`${prefix}.${role}.stage`) ? `${prefix}.${role}.stage` : path;
  if (canonicalJsonStringify(readProfileEvidence(staged("registry", registryPath), ProfileRegistryDocumentSchema)) !== canonicalJsonStringify(receipt.document)
    || canonicalJsonStringify(readProfileEvidence(staged("control", controlPath), ProfileContinuitySchema)) !== canonicalJsonStringify(receipt.current)) fail("profile-control-upgrade-stage-diverged");
  readProfileEvidence(staged("marker", markerPath), z.strictObject({ schemaVersion: z.literal(10) }));
  return stages;
}
