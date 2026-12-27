import type { Clock } from "../../../../rules/time/clock.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import type { OfflineMaintenanceOperation } from "../../admission/lifetime-lock.js";
import { readFlatArchiveInventory } from "./flat-archive-inventory.js";
import { readIncompleteOnboardingInventory, readProfileMaintenanceInventory, readProfileRestoreBrowserInventory, readProfileSessionLeases,
  readRestoreCandidateInventory, readStoppedBrowserInventory,
} from "./stopped-inventories.js";

export function stoppedReadIncompleteOnboardingInventory(admission: RuntimeAdmission) {
  return readIncompleteOnboardingInventory(admission);
}

export function stoppedReadProfileMaintenanceInventory(admission: RuntimeAdmission) {
  return readProfileMaintenanceInventory(admission);
}

export function stoppedReadProfileSessionLeases(admission: RuntimeAdmission) {
  return readProfileSessionLeases(admission);
}

export function stoppedReadProfileRestoreBrowserInventory(admission: RuntimeAdmission, processLockRoot: string, restore: OfflineMaintenanceOperation) {
  return readProfileRestoreBrowserInventory(admission, processLockRoot, restore);
}

export function stoppedReadRestoreCandidateInventory(owner: RuntimeAdmission, copy: RuntimeAdmission, path: string, operation: OfflineMaintenanceOperation) {
  return readRestoreCandidateInventory(owner, copy, path, operation);
}

export function stoppedReadStoppedBrowserInventory(admission: RuntimeAdmission, processLockRoot: string, clock: Clock) {
  return readStoppedBrowserInventory(admission, processLockRoot, clock);
}

export function stoppedReadFlatArchiveInventory(path: string, restore: OfflineMaintenanceOperation) {
  return readFlatArchiveInventory(path, restore);
}
