import { convertStoppedLogin } from "./stopped-login-conversion.js";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import type { ProfileRegistryDocument } from "../../../../models/profiles/profile.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../../source-closure.js";
import { RuntimeLifetimeLock, type OfflineMaintenanceOperation, type WorkerRuntimeLifetimeLock } from "../lifetime-lock.js";
import type { BrowserProfileProbeFactory } from "../../browser-roots.js";
import type { RuntimeLocator } from "../installation.js";
import { lstatMaybe } from "../process-root.js";
import { fail, readProfileEvidence } from "./control-files.js";
import { prepareControlUpgradeBrowserInventory } from "./control-upgrade-browser-plan.js";
import { createRetainedControlEvidence } from "./control-upgrade-files.js";
import { createControlUpgradeInventory, type StoppedControlProfileInventory } from "./control-upgrade-inventory.js";
import { readControlUpgradeReceipt, type StoppedControlUpgradeReceipt } from "./control-upgrade-receipt.js";
import { runControlUpgrade } from "./control-upgrade-run.js";
import { priorControlUpgradeEvidence, validateStoppedControlUpgrade } from "./control-upgrade-source.js";
import type { InstallationMode } from "./installation-types.js";
import { assertIssuedInstallationLease, assertRestoreHeld } from "./lease-custody.js";
import { equalLocator, type InstallationLocator } from "./locator-records.js";
import { StoppedProfileRegistryDocumentSchema } from "./profile-control-formats.js";
import { CONTROL } from "./root-ownership.js";

type UpgradeInventory = ReturnType<typeof createControlUpgradeInventory>;
export interface StoppedProfileControlUpgradeAdmission {
  readonly installationId: string;
  machineControlCurrent(): boolean;
  upgradeIntentPresent(): boolean;
  prepareBrowserInventory(plan: boolean, createProbe: BrowserProfileProbeFactory): Promise<void>;
  registeredProfileIds(): readonly string[];
  profileInventory(profileId: string): StoppedControlProfileInventory;
  recordProfileInventory: UpgradeInventory["recordProfileInventory"];
  run(plan: boolean): Promise<Readonly<{ state: "current" | "planned" | "upgraded"; runtimeAccess: "onboarding-incomplete" | "unchanged"; profileCount: number; receiptId?: string }>>;
  release(): void;
}

type StoppedLease = Readonly<{
  mode: InstallationMode; lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock; locator: RuntimeLocator;
  readInstallationContext(): Readonly<{ workspace: string; locator: RuntimeLocator }>;
  assertHeld(): void; retainSourceClosure(error: unknown): void; release(): void;
}>;
type OpenStoppedControlUpgrade = Readonly<{
  workspacePath: string; restore: OfflineMaintenanceOperation; lifetime: RuntimeLifetimeLock; heldLease: StoppedLease | undefined;
  acquireLease(workspace: string): StoppedLease;
  readLocator(control: string, workspace: string): InstallationLocator;
  readMachineRegistry(control: string, locator: InstallationLocator, recoverPublication: false): ProfileRegistryDocument;
}>;
type HeldUpgrade = ReturnType<typeof holdUpgrade>;

function assertUpgradeWorkspace({ workspacePath, restore, lifetime, heldLease }: Pick<OpenStoppedControlUpgrade, "workspacePath" | "restore" | "lifetime" | "heldLease">): string {
  if (!(lifetime instanceof RuntimeLifetimeLock)) fail("runtime-lifetime-required");
  lifetime.assertHeld();
  const workspace = realpathSync(workspacePath);
  if (resolve(workspacePath) !== workspace) fail("profile-control-upgrade-workspace-invalid");
  assertRestoreHeld(workspace, restore);
  lifetime.assertOfflineMaintenance(restore, workspace);
  if (heldLease !== undefined) {
    assertIssuedInstallationLease(heldLease);
    if (heldLease.lifetime !== lifetime) fail("runtime-lifetime-mismatch");
    if (heldLease.mode !== "exclusive") fail("profile-control-upgrade-runtime-active");
    const heldContext = heldLease.readInstallationContext();
    if (realpathSync(heldContext.workspace) !== workspace) fail("profile-control-upgrade-workspace-invalid");
  }
  return workspace;
}

function holdUpgrade({ workspacePath, restore, lifetime, heldLease, acquireLease, readLocator }: OpenStoppedControlUpgrade) {
  const workspace = assertUpgradeWorkspace({ workspacePath, restore, lifetime, heldLease });
  const ownsLease = heldLease === undefined;
  const lease = heldLease ?? acquireLease(workspace), locator = lease.locator, control = join(workspace, CONTROL);
  const markerPath = join(locator.stateRoot, "machine", "profile-registry-version.json"), controlPath = join(control, "profile-registry.json");
  const intentPath = join(control, "profile-control-upgrade.json"), backupDirectory = join(control, "profile-control-upgrades");
  try {
    const marker = readProfileEvidence(markerPath, z.strictObject({ schemaVersion: z.number().int() }));
    if (marker.schemaVersion !== 11 || lstatMaybe(intentPath)) assertMaintenanceCustodyAvailable("schema-upgrade");
  } catch (error) {
    if (ownsLease) {
      try { restore.release(); lease.release(); }
      catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission: lease, restore }); }
    }
    throw error;
  }
  const conversionOperationId = lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath).operationId : randomUUID();
  const registryPath = join(locator.stateRoot, "machine", "profiles.json");
  function held(): void {
    lease.assertHeld(); assertRestoreHeld(workspace, restore);
    lifetime.assertOfflineMaintenance(restore, workspace);
    if (!equalLocator(readLocator(control, workspace), locator)) fail("profile-control-upgrade-locator-changed");
    if (lstatMaybe(join(control, "profile-publication.json"))) fail("profile-control-upgrade-publication-pending");
  }
  return { lease, restore, lifetime, ownsLease, resolvedLocator: locator, control, registryPath, markerPath, controlPath, intentPath, backupDirectory, conversionOperationId, held };
}

function releaseUpgrade({ lease, restore, ownsLease }: HeldUpgrade, inventory: UpgradeInventory, releaseEvidence: () => void): void {
  try {
    inventory.release(); releaseEvidence();
    if (ownsLease) { restore.release(); lease.release(); }
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) {
      lease.retainSourceClosure(error);
      retainUnprovedSourceOwners(error, { admission: { lease, ...inventory.retention }, restore });
      throw error;
    }
    const failure = retainAuthoritySourceClosure([error], { admission: { lease, ...inventory.retention }, restore });
    lease.retainSourceClosure(failure);
    throw failure;
  }
}

function upgradeEvidence({ backupDirectory, resolvedLocator: locator, control }: HeldUpgrade, inventory: UpgradeInventory) {
  const controlEvidence = (prior: Parameters<typeof priorControlUpgradeEvidence>[0]["prior"],
    document?: Parameters<typeof priorControlUpgradeEvidence>[0]["document"],
    plans?: Parameters<typeof priorControlUpgradeEvidence>[0]["plans"],
    browsers?: Parameters<typeof priorControlUpgradeEvidence>[0]["browsers"]) =>
    priorControlUpgradeEvidence({ resolvedLocator: locator, prior, document, plans, browsers, assertBinding: inventory.assertBinding });
  const retainedEvidence = createRetainedControlEvidence(backupDirectory, locator);
  const readRetained = retainedEvidence.read;
  const validateControl = (receipt: StoppedControlUpgradeReceipt) =>
    validateStoppedControlUpgrade(control, locator, receipt, { readRetained, assertBinding: inventory.assertBinding });
  return { controlEvidence, retainedEvidence, readRetained, validateControl };
}

export function openStoppedProfileControlUpgrade(source: OpenStoppedControlUpgrade): StoppedProfileControlUpgradeAdmission {
  const upgrade = holdUpgrade(source);
  const { lease, resolvedLocator: locator, control, markerPath, intentPath, registryPath, held } = upgrade;
  const inventory = createControlUpgradeInventory(held);
  const { controlEvidence, retainedEvidence, readRetained, validateControl } = upgradeEvidence(upgrade, inventory);
  const readRegistry = () => { held(); convertStoppedLogin(control, locator, true); return source.readMachineRegistry(control, locator, false); };
  const ports = { ...upgrade, controlEvidence, validateControl };
  return Object.freeze({
    installationId: locator.installationId,
    prepareBrowserInventory(plan: boolean, createProbe: BrowserProfileProbeFactory) {
      return prepareControlUpgradeBrowserInventory({ ...ports, readRetained }, this, plan, createProbe);
    },
    machineControlCurrent(): boolean {
      held();
      const observedMarker = readProfileEvidence(markerPath, z.strictObject({ schemaVersion: z.number().int() }));
      if (![2, 3, 4, 5, 6, 7, 8, 9, 10, 11].includes(observedMarker.schemaVersion)) fail("profile-control-upgrade-pending-conversion-unsupported");
      return observedMarker.schemaVersion === 11;
    },
    upgradeIntentPresent(): boolean {
      held();
      return lstatMaybe(intentPath) !== undefined;
    },
    registeredProfileIds(): readonly string[] {
      held();
      if (this.machineControlCurrent() && !this.upgradeIntentPresent()) return readRegistry().profiles.map(row => row.profileId);
      return (lstatMaybe(intentPath) ? readControlUpgradeReceipt(intentPath).priorDocument : readProfileEvidence(registryPath, StoppedProfileRegistryDocumentSchema)).profiles.map(row => row.profileId);
    },
    profileInventory(profileId: string) {
      return inventory.profileInventory({ ...ports, retainSourceClosure: error => lease.retainSourceClosure(error),
        readInstallationContext: () => lease.readInstallationContext() }, profileId);
    },
    recordProfileInventory: inventory.recordProfileInventory,
    run(plan: boolean) {
      return runControlUpgrade({ ...ports, inventory, readRegistry, invalidateRetainedEvidence: () => retainedEvidence.invalidate() }, this, plan);
    },
    release() { releaseUpgrade(upgrade, inventory, () => retainedEvidence.release()); },
  });
}
