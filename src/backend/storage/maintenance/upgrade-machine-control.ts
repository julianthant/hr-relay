import { resolve } from "node:path";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import type { Clock } from "../../../rules/time/clock.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import { type OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import type { BrowserProfileProbeFactory } from "../browser-roots.js";
import { hasUnprovedSourceClosure,retainAuthoritySourceClosure } from "../source-closure.js";

type StoppedMachineControl = ReturnType<RuntimeAdmission["machine"]["beginStoppedMachineControlUpgrade"]>;

export async function upgradeStoppedMachineControl(machine: RuntimeAdmission, input: Readonly<{ plan: boolean; hostFacts: HostConfigFacts }>,
  ...[clock, composeInventory, createProbe]: [
    clock: Clock,
    composeInventory: (input: Readonly<{ claim: ReturnType<StoppedMachineControl["profileInventory"]>; hostFacts: HostConfigFacts; clock: Clock }>) => {
      readonly proof: Parameters<StoppedMachineControl["recordProfileInventory"]>[1];
      dispose(): void
    },
    createProbe: BrowserProfileProbeFactory
  ]) {
  requireRuntimeAdmission(machine).checks.assertExclusive();
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("profile-control-upgrade-machine-membership-unknown");
  const processLockRoot = resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot);
  machine.machine.assertFixedProcessLockRoot(context.workspace, processLockRoot);
  const restore = machine.machine.maintenanceOperation();
  restore.consume();
  let control: ReturnType<RuntimeAdmission["machine"]["beginStoppedMachineControlUpgrade"]> | undefined;
  const inventories: Array<{ dispose(): void }> = [];
  let result: Awaited<ReturnType<StoppedMachineControl["run"]>> | undefined;
  let primary: { error: unknown } | undefined;
  try {
    control = machine.machine.beginStoppedMachineControlUpgrade(restore);
    await control.prepareBrowserInventory(input.plan, createProbe);
    if (!input.plan && (!control.machineControlCurrent() || control.upgradeIntentPresent())) {
      for (const profileId of control.registeredProfileIds()) {
        const claim = control.profileInventory(profileId);
        const inventory = composeInventory({ claim, hostFacts: input.hostFacts, clock });
        inventories.push(inventory);
        control.recordProfileInventory(claim, inventory.proof);
      }
    }
    const report = await control.run(input.plan);
    if (!input.plan && report.state === "upgraded") {
      const readback = await control.run(false);
      if (readback.state !== "current" || readback.profileCount !== report.profileCount || readback.runtimeAccess !== report.runtimeAccess) throw new Error("profile-control-upgrade-readback-failed");
    }
    result = report;
  } catch (error) { primary = { error }; }
  releaseStoppedMachineControlUpgrade(control, restore, false, { primary, inventories, admission: machine });
  if (result === undefined) throw new Error("profile-control-upgrade-readback-failed");
  return result;
}

export function releaseStoppedMachineControlUpgrade(control: { release(): void } | undefined, restore: OfflineMaintenanceOperation, ownsRestore: boolean,
  held: Readonly<{ primary?: { readonly error: unknown }; inventories?: readonly { dispose(): void }[]; admission?: RuntimeAdmission }> = {}): void {
  const retain = (errors: readonly unknown[]): never => {
    const failure = retainAuthoritySourceClosure(errors, { restore, admission: { admission: held.admission, control, inventories: held.inventories } });
    held.admission?.retainSourceClosure(failure);
    throw failure;
  };
  if (held.primary !== undefined && hasUnprovedSourceClosure(held.primary.error)) retain([held.primary.error]);
  try { control?.release(); }
  catch (error) { retain(held.primary === undefined ? [error] : [held.primary.error, error]); }
  for (const inventory of held.inventories ?? []) {
    try { inventory.dispose(); }
    catch (error) { retain(held.primary === undefined ? [error] : [held.primary.error, error]); }
  }
  if (ownsRestore) {
    try { restore.release(); }
    catch (error) { retain(held.primary === undefined ? [error] : [held.primary.error, error]); }
  }
  if (held.primary !== undefined) throw held.primary.error;
}
