import type { ProfileRegistryDocument } from "../../../models/profiles/profile.js";
import type { InstallationLease, RuntimeLocator } from "./installation.js";
import type { OfflineMaintenanceOperation, RuntimeLifetimeLock } from "./lifetime-lock.js";

type UpgradeLease = Pick<InstallationLease, "locator" | "lifetime" | "mode" | "assertHeld" | "readInstallationContext" | "retainSourceClosure" | "release">;
export type OpenStoppedControlUpgrade = Readonly<{
  workspacePath: string; restore: OfflineMaintenanceOperation; lifetime: RuntimeLifetimeLock; heldLease: UpgradeLease | undefined;
  inspection?: true;
  acquireLease(workspace: string): InstallationLease;
  readLocator(control: string, workspace: string): RuntimeLocator;
  readMachineRegistry(control: string, locator: RuntimeLocator, lease: UpgradeLease): ProfileRegistryDocument;
}>;

const stoppedUpgradeInput = Symbol("stopped-upgrade-input");
export type StoppedUpgradeInput = Readonly<{ [stoppedUpgradeInput]: true }>;
const inputs = new WeakMap<StoppedUpgradeInput, OpenStoppedControlUpgrade>();

export function issueStoppedUpgradeInput(source: OpenStoppedControlUpgrade): StoppedUpgradeInput {
  const request = Object.freeze({ [stoppedUpgradeInput]: true as const });
  inputs.set(request, source);
  return request;
}

export function requireStoppedUpgradeInput(request: StoppedUpgradeInput): OpenStoppedControlUpgrade {
  const source = inputs.get(request);
  if (source === undefined) throw new Error("profile-control-upgrade-input-unissued");
  return source;
}
