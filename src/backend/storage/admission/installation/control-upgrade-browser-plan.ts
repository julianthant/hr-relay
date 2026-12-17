import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { ConfigSchema } from "../../../../models/config/schema.js";
import { systemClock } from "../../../../rules/time/clock.js";
import { readPrivateFile } from "../../configuration/credential-safe-file.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { createPrivateDirectory, fsyncPath, writePrivateStage } from "../../private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../../source-closure.js";
import type { RuntimeAdmission } from "../admission.js";
import { BrowserRootsSchema, type BrowserRootsDocument, type StoppedBrowserRootsDocument } from "../../browser-root-contract.js";
import type { BrowserProfileProbeFactory } from "../../browser-roots.js";
import type { OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { lstatMaybe } from "../process-root.js";
import { fail, privateDirectory, readProfileEvidence } from "./control-files.js";
import { controlUpgradeFile, type createRetainedControlEvidence } from "./control-upgrade-files.js";
import type { StoppedControlProfileInventory } from "./control-upgrade-inventory.js";
import {
  assertControlUpgradeReceiptCapacity, ControlUpgradeCommonSchema, ControlUpgradeReceiptSchema, controlUpgradeRuns,
  readControlUpgradeReceipt, writeControlUpgradeReceipt, type StoppedControlUpgradeReceipt,
} from "./control-upgrade-receipt.js";
import { convertedProfileControl, convertedProfileRegistry, type priorControlUpgradeEvidence } from "./control-upgrade-source.js";
import { withInstallationControl } from "./lease-custody.js";
import type { InstallationLocator } from "./locator-records.js";
import { StoppedProfileContinuitySchema, StoppedProfileRegistryDocumentSchema } from "./profile-control-formats.js";

type BrowserPlanPorts = Readonly<{
  resolvedLocator: InstallationLocator; control: string; backupDirectory: string; intentPath: string;
  registryPath: string; controlPath: string; markerPath: string; conversionOperationId: string;
  lease: Readonly<{ retainSourceClosure(error: unknown): void }>; restore: OfflineMaintenanceOperation;
  held(): void;
  controlEvidence(prior: z.infer<typeof StoppedProfileContinuitySchema>, document?: z.infer<typeof StoppedProfileRegistryDocumentSchema>,
    plans?: Parameters<typeof priorControlUpgradeEvidence>[0]["plans"], browsers?: StoppedBrowserRootsDocument): string;
  validateControl(receipt: StoppedControlUpgradeReceipt): void;
  readRetained: ReturnType<typeof createRetainedControlEvidence>["read"];
}>;
type BrowserPlanReceiver = Readonly<{
  machineControlCurrent(): boolean;
  upgradeIntentPresent(): boolean;
  profileInventory(profileId: string): StoppedControlProfileInventory;
}>;
type Prior = Readonly<{ prior: z.infer<typeof StoppedProfileContinuitySchema>; priorDocument: z.infer<typeof StoppedProfileRegistryDocumentSchema>; sourceEvidence: string }>;

function retainPriorFiles(prefix: string, paths: readonly [string, string, string]) {
  const originals = paths.map(path => {
    const file = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined) fail("profile-control-upgrade-evidence-missing");
    return file;
  });
  const [registryPath, controlPath, markerPath] = paths;
  const before = [controlUpgradeFile(registryPath), controlUpgradeFile(controlPath), controlUpgradeFile(markerPath)] as const;
  for (const [index, role] of ["registry", "control", "marker"].entries()) {
    const file = originals[index]; if (file === undefined) fail("profile-control-upgrade-evidence-missing");
    writePrivateStage(`${prefix}.${role}.before.json`, file.bytes);
    if (controlUpgradeFile(`${prefix}.${role}.before.json`).digest !== before[index]?.digest) fail("profile-control-upgrade-backup-diverged");
  }
  return before;
}

function publishBrowserInventory(ports: BrowserPlanPorts, { prior, priorDocument, sourceEvidence }: Prior, browsers: BrowserRootsDocument): void {
  const { resolvedLocator: locator, control, intentPath, backupDirectory, registryPath, controlPath, markerPath,
    conversionOperationId: operationId, readRetained, validateControl, held, controlEvidence } = ports;
  const document = convertedProfileRegistry(locator, priorDocument), current = convertedProfileControl(locator, prior, document);
  withInstallationControl(control, () => {
    held();
    if (lstatMaybe(intentPath) || controlEvidence(prior, priorDocument) !== sourceEvidence) fail("profile-control-upgrade-source-changed");
    const retained = lstatMaybe(backupDirectory) ? readdirSync(backupDirectory).sort().map(readRetained) : [];
    ControlUpgradeCommonSchema.shape.retained.parse(retained);
    ControlUpgradeCommonSchema.shape.sourceEvidence.parse(sourceEvidence);
    assertControlUpgradeReceiptCapacity({ schemaVersion: 3, operationId, installationId: locator.installationId,
      phase: "preparing", credentials: [], backups: [], browsers, prior, current, priorDocument, document, retained, sourceEvidence }, 12 * 256);
    if (!lstatMaybe(backupDirectory)) { createPrivateDirectory(backupDirectory, { mode: 0o700 }); fsyncPath(control); }
    privateDirectory(backupDirectory);
    const prefix = join(backupDirectory, operationId), before = retainPriorFiles(prefix, [registryPath, controlPath, markerPath]);
    writePrivateStage(`${prefix}.registry.stage`, Buffer.from(JSON.stringify(document)));
    writePrivateStage(`${prefix}.control.stage`, Buffer.from(JSON.stringify(current)));
    writePrivateStage(`${prefix}.marker.stage`, Buffer.from(JSON.stringify({ schemaVersion: 10 })));
    fsyncPath(backupDirectory);
    const receipt = ControlUpgradeReceiptSchema.parse({ schemaVersion: 3, operationId, installationId: locator.installationId,
      phase: "preparing", credentials: [], backups: [], browsers, prior, current, priorDocument, document, retained,
      priorRegistry: before[0], priorControl: before[1], priorMarker: before[2],
      registryBackup: controlUpgradeFile(`${prefix}.registry.before.json`), controlBackup: controlUpgradeFile(`${prefix}.control.before.json`), markerBackup: controlUpgradeFile(`${prefix}.marker.before.json`),
      registryStage: controlUpgradeFile(`${prefix}.registry.stage`), controlStage: controlUpgradeFile(`${prefix}.control.stage`), markerStage: controlUpgradeFile(`${prefix}.marker.stage`), sourceEvidence });
    writeControlUpgradeReceipt(intentPath, receipt); validateControl(receipt);
  });
}

function requireAdmission(admissions: readonly RuntimeAdmission[], index: number): RuntimeAdmission {
  return admissions[index] ?? fail("profile-control-upgrade-inventory-required");
}

function planBrowserInventory(ports: BrowserPlanPorts, prior: Prior, claims: readonly StoppedControlProfileInventory[],
  plan: (claim: StoppedControlProfileInventory, index: number, browsers: BrowserRootsDocument) => ReturnType<typeof import("../../browser-roots.js").planStoppedBrowserRoots>): void {
  let browsers: BrowserRootsDocument = BrowserRootsSchema.parse({ schemaVersion: 3, installationId: ports.resolvedLocator.installationId, revision: 0, nextHandle: 1, nextGeneration: 1, roots: [] });
  for (const [index, claim] of claims.entries()) {
    const planned = plan(claim, index, browsers);
    browsers = BrowserRootsSchema.parse({ ...browsers, nextHandle: planned.nextHandle, nextGeneration: planned.nextGeneration, roots: [...browsers.roots, ...planned.roots] });
  }
  publishBrowserInventory(ports, prior, browsers);
}

function readBrowserPreparation({ held, validateControl, controlEvidence, intentPath, controlPath, registryPath }: BrowserPlanPorts,
  receiver: BrowserPlanReceiver, plan: boolean) {
  held();
  if (receiver.machineControlCurrent() && !receiver.upgradeIntentPresent()) return;
  assertMaintenanceCustodyAvailable("schema-upgrade");
  const pending = lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath) : undefined;
  if (pending !== undefined) {
    if (plan) fail("profile-control-upgrade-recovery-required");
    validateControl(pending);
    if (!controlUpgradeRuns(pending, "plan-browsers") || pending.browserStageDigest !== undefined) return;
  }
  const prior = pending?.prior ?? readProfileEvidence(controlPath, StoppedProfileContinuitySchema);
  const priorDocument = pending?.priorDocument ?? readProfileEvidence(registryPath, StoppedProfileRegistryDocumentSchema);
  const sourceEvidence = controlEvidence(prior, priorDocument, pending?.credentials, pending?.browsers);
  const claims = priorDocument.profiles.map(profile => receiver.profileInventory(profile.profileId));
  return { pending, prior, priorDocument, sourceEvidence, claims };
}

export async function prepareControlUpgradeBrowserInventory(ports: BrowserPlanPorts, receiver: BrowserPlanReceiver, plan: boolean, createProbe: BrowserProfileProbeFactory): Promise<void> {
  const { lease, restore } = ports;
  const prepared = readBrowserPreparation(ports, receiver, plan);
  if (prepared === undefined) return;
  const { pending, prior, priorDocument, sourceEvidence, claims } = prepared;
  const { assertStoppedCredentialSourceFormat } = await import("../../configuration/credential-conversion.js");
  const { RuntimeAdmission } = await import("../admission.js");
  const admissions = claims.map(claim => RuntimeAdmission.issue.forStoppedControlInventory(claim));
  let primary: { error: unknown } | undefined;
  try {
    for (const [index, claim] of claims.entries()) assertStoppedCredentialSourceFormat(requireAdmission(admissions, index), claim);
    if (!plan) {
      const { planStoppedBrowserRoots, probeStoppedControlBrowserRoots } = await import("../../browser-roots.js");
      if (pending === undefined) planBrowserInventory(ports, { prior, priorDocument, sourceEvidence }, claims,
        (claim, index, { nextGeneration, nextHandle }) => planStoppedBrowserRoots(requireAdmission(admissions, index), claim, { nextGeneration, nextHandle, clock: systemClock }));
      for (const [index, claim] of claims.entries()) {
        const admission = requireAdmission(admissions, index);
        const config = ConfigSchema.shape.browser.parse(undefined), timeouts = ConfigSchema.shape.timeouts.parse(undefined);
        await probeStoppedControlBrowserRoots(admission, claim, createProbe({ clock: systemClock, closeProofMs: config.closeProofMs,
          launchTimeoutMs: timeouts.sessionAcquireMs, signal: new AbortController().signal }));
      }
    }
  } catch (error) { primary = { error }; }
  if (primary !== undefined && hasUnprovedSourceClosure(primary.error)) { lease.retainSourceClosure(primary.error); retainUnprovedSourceOwners(primary.error, { admission: { lease, admissions }, restore }); throw primary.error; }
  for (const admission of admissions) {
    try { admission.release(); } catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { admission: { lease, admissions }, restore }); }
  }
  if (primary !== undefined) throw primary.error;
}
