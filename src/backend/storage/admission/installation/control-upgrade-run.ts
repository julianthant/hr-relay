import { createHash } from "node:crypto";
import { readdirSync, renameSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type { z } from "zod";
import type { ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { publishStoppedCanonicalCredentials, type CanonicalCredentialConversionPlan } from "../../configuration/canonical-credential-store.js";
import { readStoppedCredentialConversion } from "../../configuration/credential-conversion.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { fsyncPath, writePrivateStage } from "../../private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../../source-closure.js";
import { inspectAuthorityBackupReadOnly, openAuthorityBackupSourceReadOnly } from "../../sqlite/backup-inspection.js";
import { AuthorityBackupService, verifyBackupManifestAtPath } from "../../sqlite/backup-service.js";
import { AuthorityBackupManifestSchema } from "../../sqlite/recovery-contracts.js";
import type { StoppedBrowserRootsDocument } from "../../browser-root-contract.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { lstatMaybe } from "../process-root.js";
import { fail, readProfileEvidence } from "./control-files.js";
import { controlUpgradeBackupFiles, controlUpgradeFile, sameControlUpgradeFile } from "./control-upgrade-files.js";
import { requireStoppedControlProfileInventory, type createControlUpgradeInventory } from "./control-upgrade-inventory.js";
import {
  assertControlUpgradeReceiptCapacity, controlUpgradeRuns, controlUpgradeStep, readControlUpgradeReceipt,
  StoppedControlUpgradeReceiptSchema, writeControlUpgradeReceipt, type StoppedControlUpgradeReceipt,
} from "./control-upgrade-receipt.js";
import { publishedBrowserJson, type validateStoppedControlUpgrade } from "./control-upgrade-source.js";
import { withInstallationControl } from "./lease-custody.js";
import type { InstallationLocator } from "./locator-records.js";
import { StoppedProfileContinuitySchema, StoppedProfileRegistryDocumentSchema } from "./profile-control-formats.js";

type UpgradeInventory = ReturnType<typeof createControlUpgradeInventory>;
type UpgradeRunPorts = Readonly<{
  control: string; intentPath: string; registryPath: string; controlPath: string; backupDirectory: string; resolvedLocator: InstallationLocator;
  lease: Readonly<{ retainSourceClosure(error: unknown): void }>;
  restore: OfflineMaintenanceOperation;
  held(): void;
  controlEvidence(prior: z.infer<typeof StoppedProfileContinuitySchema>, document?: z.infer<typeof StoppedProfileRegistryDocumentSchema>,
    plans?: readonly { profileId: string; plan: CanonicalCredentialConversionPlan }[], browsers?: StoppedBrowserRootsDocument): string;
  validateControl(receipt: StoppedControlUpgradeReceipt): ReturnType<typeof validateStoppedControlUpgrade>;
  readRegistry(): ProfileRegistryDocument;
  invalidateRetainedEvidence(): void;
  inventory: Pick<UpgradeInventory, "requireProof" | "publicationProofs" | "retention">;
}>;
type UpgradeRunReceiver = Readonly<{ machineControlCurrent(): boolean; upgradeIntentPresent(): boolean }>;

function writeBrowserStage({ intentPath, backupDirectory, inventory, validateControl }: UpgradeRunPorts,
  pending: Extract<StoppedControlUpgradeReceipt, { phase: "preparing" }>): StoppedControlUpgradeReceipt {
  const { browserStageDigest, ...before } = pending;
  const credentials = pending.document.profiles.flatMap(profile => {
    const entry = inventory.requireProof(profile.profileId);
    const proof = readStoppedCredentialConversion(entry.proof, entry.claim);
    return proof.plan === undefined ? [] : [{ profileId: profile.profileId, plan: proof.plan }];
  });
  const backups = pending.document.profiles.map(profile => ({ profileId: profile.profileId, directory: `${pending.operationId}.${profile.profileId}.authority` }));
  // Reserve the fixed stage witness and each bounded 64 KB backup manifest before effects.
  const backingUp = { ...before, phase: "backing-up" as const, credentials, backups };
  assertControlUpgradeReceiptCapacity(backingUp, 256 + backups.length * 64_128);
  const stage = join(backupDirectory, `${pending.operationId}.browser.stage`), bytes = Buffer.from(publishedBrowserJson(pending.browsers));
  const digest = createHash("sha256").update(bytes).digest("hex");
  // Bind the bytes while preparing so replay can recognize a stage written before the phase advances.
  if (browserStageDigest === undefined) writeControlUpgradeReceipt(intentPath, { ...pending, browserStageDigest: digest });
  if (browserStageDigest === undefined || !lstatMaybe(stage)) writePrivateStage(stage, bytes);
  else fsyncPath(stage);
  fsyncPath(backupDirectory);
  const browserStage = controlUpgradeFile(stage);
  if (browserStage.digest !== digest) fail("profile-control-upgrade-browser-stage-changed");
  const receipt = StoppedControlUpgradeReceiptSchema.parse({ ...backingUp, browserStage });
  validateControl(receipt); writeControlUpgradeReceipt(intentPath, receipt);
  return receipt;
}

function prepareRun(ports: UpgradeRunPorts, receiver: UpgradeRunReceiver, plan: boolean) {
  const { control, intentPath, registryPath, controlPath, held, readRegistry, controlEvidence, inventory, validateControl } = ports;
  return withInstallationControl(control, () => {
    held();
    const current = receiver.machineControlCurrent(), hasIntent = receiver.upgradeIntentPresent();
    if (!current || hasIntent) assertMaintenanceCustodyAvailable("schema-upgrade");
    const pending = hasIntent ? readControlUpgradeReceipt(intentPath) : undefined;
    const priorDocument = pending?.priorDocument ?? (current ? undefined : readProfileEvidence(registryPath, StoppedProfileRegistryDocumentSchema));
    const profiles = (priorDocument ?? readRegistry()).profiles;
    const runtimeAccess = profiles.some(row => (row.registration.onboardingCompletion === undefined && !row.registration.workspace))
      ? "onboarding-incomplete" as const : "unchanged" as const;
    if (priorDocument === undefined) return { state: "current" as const, runtimeAccess, profileCount: profiles.length };
    if (pending === undefined) {
      controlEvidence(readProfileEvidence(controlPath, StoppedProfileContinuitySchema), priorDocument);
      if (plan) return { state: "planned" as const, runtimeAccess, profileCount: profiles.length };
      fail("profile-control-upgrade-browser-preparation-required");
    }
    if (plan) fail("profile-control-upgrade-recovery-required");
    inventory.publicationProofs(pending.document.profiles);
    validateControl(pending);
    if (!controlUpgradeRuns(pending, "stage-browsers")) return { receipt: pending, runtimeAccess };
    return { receipt: writeBrowserStage(ports, pending), runtimeAccess };
  });
}

function recoverBackupManifest(directory: string): z.infer<typeof AuthorityBackupManifestSchema> | undefined {
  if (lstatMaybe(directory) === undefined || readdirSync(directory).length === 0) return undefined;
  const names = readdirSync(directory);
  const manifests = names.filter(name => /^authority-g\d+-\d+-[0-9a-f-]{36}\.sqlite\.manifest\.json$/u.test(name));
  const name = manifests[0];
  if (manifests.length !== 1 || name === undefined) fail("profile-control-upgrade-backup-recovery-required");
  const manifest = readProfileEvidence(join(directory, name), AuthorityBackupManifestSchema);
  if (name !== `${manifest.backupFileName}.manifest.json`) fail("profile-control-upgrade-backup-recovery-required");
  controlUpgradeBackupFiles(directory, manifest, "profile-control-upgrade-backup-recovery-required");
  return manifest;
}

type CredentialInventory = ReturnType<typeof readStoppedCredentialConversion>;
function closeBackupSource({ admission }: CredentialInventory, source: ReturnType<typeof openAuthorityBackupSourceReadOnly>,
  restore: OfflineMaintenanceOperation, primary: { error: unknown } | undefined): void {
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) {
    admission.retainSourceClosure(primary.error); retainUnprovedSourceOwners(primary.error, { admission: { admission, source }, restore }); throw primary.error;
  }
  try { source.close(); }
  catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { admission: { admission, source }, restore }); }
  if (primary !== undefined) throw primary.error;
}

function verifyBackupSourceCopy(inventory: CredentialInventory, sourceInfo: ReturnType<typeof requireStoppedControlProfileInventory>,
  before: ReturnType<typeof inspectAuthorityBackupReadOnly>, backup: Readonly<{ path: string; sha256: string }>): void {
  const copy = inventory.admission.copies.verifiedReadOnlyCopy(backup.path, backup.sha256);
  try {
    const observed = inspectAuthorityBackupReadOnly(copy, backup.path, sourceInfo.schemaVersion);
    if (observed.installationId !== sourceInfo.binding.installationId || observed.profileId !== sourceInfo.binding.profileId
      || observed.schemaVersion !== before.schemaVersion || observed.authorityGeneration !== before.authorityGeneration
      || observed.authorityContentFingerprint !== before.authorityContentFingerprint) fail("profile-control-upgrade-backup-source-mismatch");
  } finally { copy.release(); }
}

function persistReceipt({ control, held, validateControl, intentPath }: UpgradeRunPorts, receipt: StoppedControlUpgradeReceipt): void {
  withInstallationControl(control, () => {
    held();
    const currentReceipt = StoppedControlUpgradeReceiptSchema.parse(receipt);
    validateControl(currentReceipt); writeControlUpgradeReceipt(intentPath, currentReceipt);
  });
}

function finish({ held, invalidateRetainedEvidence, validateControl, backupDirectory, controlEvidence, intentPath, control, readRegistry, resolvedLocator: locator }: UpgradeRunPorts,
  receipt: StoppedControlUpgradeReceipt, afterPublication: readonly (() => void)[]): void {
  held();
  invalidateRetainedEvidence();
  const stages = validateControl(receipt);
  const prefix = join(backupDirectory, receipt.operationId);
  if (!controlUpgradeRuns(receipt, "finish")) fail("profile-control-upgrade-verified-backup-required");
  const browserPath = join(locator.stateRoot, "machine", "browser-roots.json"), browserStage = `${prefix}.browser.stage`;
  if (lstatMaybe(browserStage)) { renameSync(browserStage, browserPath); fsyncPath(dirname(browserPath)); fsyncPath(backupDirectory); }
  if (!sameControlUpgradeFile(browserPath, receipt.browserStage)) fail("profile-control-upgrade-browser-readback");
  for (const [path, stage] of stages) {
    if (lstatMaybe(stage)) renameSync(stage, path);
    fsyncPath(dirname(path)); fsyncPath(backupDirectory);
  }
  for (const [path, , , after] of stages) if (!sameControlUpgradeFile(path, after)) fail("profile-control-upgrade-readback-failed");
  if (controlEvidence(receipt.prior, receipt.priorDocument, receipt.credentials, receipt.browsers) !== receipt.sourceEvidence) fail("profile-control-upgrade-source-changed");
  for (const revalidate of afterPublication) revalidate();
  if (lstatMaybe(`${prefix}.receipt.json`)) {
    if (canonicalJsonStringify(readControlUpgradeReceipt(`${prefix}.receipt.json`)) !== canonicalJsonStringify(receipt)) fail("profile-control-upgrade-receipt-changed");
  } else writeControlUpgradeReceipt(`${prefix}.receipt.json`, receipt);
  unlinkSync(intentPath); fsyncPath(control);
  readRegistry();
  held();
}

function publish(ports: UpgradeRunPorts, backedUp: StoppedControlUpgradeReceipt) {
  const { control, inventory } = ports;
  if (controlUpgradeStep(backedUp.phase, "publish") !== "run") fail("profile-control-upgrade-publication-uncertain");
  const receipt = StoppedControlUpgradeReceiptSchema.parse({ ...backedUp, phase: "publishing" });
  persistReceipt(ports, receipt);
  for (const row of receipt.credentials) {
    const entry = inventory.requireProof(row.profileId);
    publishStoppedCanonicalCredentials(readStoppedCredentialConversion(entry.proof, entry.claim).admission, entry.claim, row.plan);
  }
  withInstallationControl(control, () => finish(ports, receipt, inventory.publicationProofs(receipt.document.profiles)));
  return receipt;
}

async function backUpProfile(ports: UpgradeRunPorts, receipt: StoppedControlUpgradeReceipt,
  row: StoppedControlUpgradeReceipt["backups"][number]): Promise<StoppedControlUpgradeReceipt> {
  const { backupDirectory, restore, inventory } = ports;
  const entry = inventory.requireProof(row.profileId);
  const proof = readStoppedCredentialConversion(entry.proof, entry.claim), admission = proof.admission;
  proof.revalidate();
  const sourceInfo = requireStoppedControlProfileInventory(entry.claim), databasePath = join(sourceInfo.stateRoot, "state.db");
  const before = inspectAuthorityBackupReadOnly(admission, databasePath, sourceInfo.schemaVersion);
  const directory = join(backupDirectory, row.directory);
  let manifest = row.verifiedBackup?.manifest ?? recoverBackupManifest(directory);
  if (manifest === undefined) {
    const source = openAuthorityBackupSourceReadOnly(admission, databasePath, 250, sourceInfo.schemaVersion);
    let primary: { error: unknown } | undefined;
    try {
      const report = await new AuthorityBackupService(admission, source, { directory }).request({ trigger: "schema-migration", requiredGeneration: before.authorityGeneration });
      manifest = AuthorityBackupManifestSchema.parse(report.manifests[0]);
    } catch (error) { primary = { error }; }
    closeBackupSource(proof, source, restore, primary);
  }
  if (manifest === undefined) fail("profile-control-upgrade-backup-recovery-required");
  const verified = await verifyBackupManifestAtPath(admission, join(directory, `${manifest.backupFileName}.manifest.json`));
  verifyBackupSourceCopy(proof, sourceInfo, before, { path: verified.backupPath, sha256: manifest.sha256 });
  proof.revalidate();
  const verifiedBackup = { manifest: AuthorityBackupManifestSchema.parse(manifest), manifestSha256: controlUpgradeFile(verified.manifestPath, 64_000).digest };
  const next = StoppedControlUpgradeReceiptSchema.parse({ ...receipt, backups: receipt.backups.map(backup => backup.profileId === row.profileId ? { ...backup, verifiedBackup } : backup) });
  persistReceipt(ports, next);
  return next;
}

export async function runControlUpgrade(ports: UpgradeRunPorts, receiver: UpgradeRunReceiver, plan: boolean) {
  const { restore, lease, inventory } = ports;
  try {
    const prepared = prepareRun(ports, receiver, plan);
    if (prepared.receipt === undefined) return prepared;
    let receipt = prepared.receipt;
    for (const row of receipt.backups) receipt = await backUpProfile(ports, receipt, row);
    receipt = publish(ports, receipt);
    return { state: "upgraded" as const, runtimeAccess: prepared.runtimeAccess, profileCount: receipt.document.profiles.length, receiptId: receipt.operationId };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { lease.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: { lease, ...inventory.retention }, restore }); }
    throw error;
  }
}
