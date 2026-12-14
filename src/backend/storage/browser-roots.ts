import type { ChildProcess } from "node:child_process";
import type { AuthorityDatabase } from "./sqlite/authority-database.js";
import type { BrowserRootOwner } from "./browser-root-contract.js";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { deepFreeze } from "../../rules/validation/immutability.js";
import type { RuntimeAdmission } from "./admission/admission.js";
import { requireRuntimeAdmission } from "./admission/admission-identity.js";
import { BrowserRootUnavailableError } from "./browser-root-launch.js";
import { probeUnusedRoots } from "./browser-root-batch.js";
import { profileCustodyUnavailableText, ProfileCustodyUnavailableError, runNativeBrowserProbe, profileReservations,
  assertPrivateProfilePath, type BrowserProfileProbeOptions } from "./browser-profile-paths.js";
import { registryStorage } from "./browser-root-registry.js";
import { type BrowserRootLaunchInput, type SignupBrowserRootInput, type BrowserRootLaunch, registryOwners } from "./browser-root-owners.js";
import { allocateLaunch } from "./browser-root-allocation.js";
import { bindUnused } from "./browser-root-exclusion.js";

export { BrowserRootUnavailableError, captureWorkflowHostDirectory } from "./browser-root-launch.js";
export const PROFILE_CUSTODY_UNAVAILABLE_TEXT = profileCustodyUnavailableText;
export { ProfileCustodyUnavailableError, workerProfileDirectory, onboardingProfileDirectory, runNativeBrowserProbe,
  profileReservations, assertPrivateProfilePath, type BrowserProfileProbeOptions, type BrowserProfileProbeFactory } from "./browser-profile-paths.js";
export * from "./stopped-browser-roots.js";
export type BrowserLaunchOwner = Readonly<{ kind: "worker"; database: AuthorityDatabase; workerId: string; stoppedProcess?: ChildProcess }>
  | Readonly<Extract<BrowserRootOwner, { kind: "signup" | "workflow-host" }> | { kind: 'command'; capability: CommandBrowserCapability }>;
declare const commandBrowserBrand: unique symbol;
export interface CommandBrowserCapability { readonly [commandBrowserBrand]: true }
export { commandProfileDirectory, admitCommandBrowser,
  type BrowserRootLaunchInput, type SignupBrowserRootInput, type BrowserRootLaunch } from "./browser-root-owners.js";

function createBrowserRootRegistry(input: RuntimeAdmission, recovery = false) {
  const context = registryOwners(registryStorage(input, recovery));
  const { admission, lifetime, path, binding, read, mutate, assertHeld, relativeDirectory, parseRow, current, signupRoot } = context;
  const withUnused = bindUnused(context);
  function beginLaunch(input: BrowserRootLaunchInput): BrowserRootLaunch { return allocateLaunch(context, input); }
  function beginSignupLaunch(input: SignupBrowserRootInput) { return allocateLaunch(context, input); }
  async function probe(input: BrowserRootLaunchInput, options: BrowserProfileProbeOptions): Promise<void> {
    current(input);
    const known = read().roots.find(row => row.directory === relativeDirectory(input.profileDirectory));
    if (known !== undefined) {
      await withUnused(input.profileDirectory, options, async () => undefined, input);
      return;
    }
    if (profileReservations.has(input.profileDirectory)) throw new ProfileCustodyUnavailableError();
    const launch = beginLaunch(input);
    profileReservations.add(input.profileDirectory);
    try {
      current(input);
      assertPrivateProfilePath(input.profileRoot, input.profileDirectory);
      mkdirSync(input.profileDirectory, { recursive: true, mode: 0o700 });
      await runNativeBrowserProbe(input.profileRoot, input.profileDirectory, options);
      current(input); launch.closing(); launch.closed();
    } catch (error) { launch.uncertain(error); }
    finally { profileReservations.delete(input.profileDirectory); }
  }
  return Object.freeze({
    inventory() {
      assertHeld();
      return deepFreeze(read());
    },
    beginLaunch, beginSignupLaunch, signupRoot, withUnused, probe,
    withUnusedRoots: (directories: readonly string[], options: BrowserProfileProbeOptions) => probeUnusedRoots({
      admission, lifetime, path, machineRoot: binding.machineRoot, reservations: profileReservations, read, mutate, assertHeld, relativeDirectory, parseRow,
      probe: (root, directory) => runNativeBrowserProbe(root, directory, options),
      busy: () => new ProfileCustodyUnavailableError(),
    }, directories),
  });
}
export function createBrowserRoots(input: RuntimeAdmission) {
  const registry = createBrowserRootRegistry(input);
  return Object.freeze({ ...registry, inventory() {
    const document = registry.inventory();
    if (document.schemaVersion !== 3) throw new BrowserRootUnavailableError();
    return document;
  } });
}

export function createAutomaticRestoreBrowserRoots(input: RuntimeAdmission) {
  const admission = requireRuntimeAdmission(input);
  admission.browserRegistry.assertAutomaticRestoreBrowserRegistry();
  const registry = createBrowserRootRegistry(admission, true), binding = admission.browserRegistry.captureBrowserRegistryContext();
  return Object.freeze({ inventory: registry.inventory,
    async probeClosed(directory: string, options: BrowserProfileProbeOptions): Promise<void> {
      admission.browserRegistry.assertAutomaticRestoreBrowserRegistry();
      const row = registry.inventory().roots.find(row => join(binding.machineRoot, row.directory) === directory);
      if (binding.profileId === null || row?.profileId !== binding.profileId) throw new BrowserRootUnavailableError();
      await registry.withUnused(directory, options, async () => undefined);
    },
    async probeClosedRoots(directories: readonly string[], options: BrowserProfileProbeOptions): Promise<void> {
      admission.browserRegistry.assertAutomaticRestoreBrowserRegistry();
      const roots = registry.inventory().roots;
      if (binding.profileId === null
        || directories.some(directory => roots.find(row => join(binding.machineRoot, row.directory) === directory)?.profileId !== binding.profileId)) throw new BrowserRootUnavailableError();
      await registry.withUnusedRoots(directories, options);
    },
  });
}

export type BrowserRoots = ReturnType<typeof createBrowserRoots>;
