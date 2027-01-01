import type { RuntimeAdmission } from "./admission/admission.js";
import { requireRuntimeAdmission } from "./admission/admission-identity.js";
import type { StoppedBrowserRootsDocument } from "./browser-root-contract.js";
import { BrowserRootUnavailableError } from "./browser-root-launch.js";
import { registryReads } from "./browser-root-reads.js";

export function requireRestoreRegistry(input: RuntimeAdmission) {
  const admission = requireRuntimeAdmission(input);
  admission.browserRegistry.assertAutomaticRestoreBrowserRegistry();
  return admission;
}

export function currentBrowserInventory(document: Readonly<StoppedBrowserRootsDocument>) {
  if (document.schemaVersion !== 3) throw new BrowserRootUnavailableError();
  return document;
}

export function readBrowserRootInventory(input: RuntimeAdmission, recovery: boolean) {
  if (!recovery) return currentBrowserInventory(registryReads(input, false).inventory());
  const admission = requireRestoreRegistry(input);
  const registry = registryReads(admission, true);
  admission.browserRegistry.captureBrowserRegistryContext();
  return registry.inventory();
}
