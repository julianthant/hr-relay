import { createHash } from "node:crypto";
import { hasAutomaticRestoreCustody } from "./admission/profile-restore-custody.js";
import { join, resolve, sep } from "node:path";
import { rebuildRuntimeIsolation } from "../app/config/runtime-isolation.js";
import type { OfflineMaintenanceOperation } from "./admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "./admission/process-root.js";
import { canonicalJsonStringify } from "../../rules/validation/canonical-json.js";
import { requireRuntimeAdmission } from "./admission/admission-identity.js";
import type { RuntimeAdmission } from "./admission/admission.js";
import { assertInstallationLease, inspectFlatOfflineRunMaintenance, type InstallationLease } from "./admission/installation.js";
import {
  assertPrivateProfilePath, BrowserRootUnavailableError, createAutomaticRestoreBrowserRoots, createBrowserRoots, ProfileCustodyUnavailableError,
  profileReservations, runNativeBrowserProbe, workerProfileDirectory, type BrowserProfileProbeFactory, type BrowserProfileProbeOptions,
} from "./browser-roots.js";
import { fileStatus } from "./file-identity.js";
import { proveProfileRootsUnused } from "./maintenance/process-closure.js";
import { windowsBackupScope } from "./maintenance/windows-backup-custody.js";
import { windowsClosureCensus } from "./maintenance/windows-root-custody.js";
import { restoreBrowserCensus, type ProfileBrowserClosure, type RetainedBrowserProfile } from "./maintenance/profile-browser-inventory.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "./source-closure.js";

type ClosedRoot = Readonly<{ revision: number; launch: string; source: string }>;
type RegistryRow = Readonly<{ directory: string; launch: Readonly<{ state: string }>; native?: unknown }>;
type RegistryDocument = Readonly<{ revision: number; roots: readonly RegistryRow[] }>;
type RootRegistry = Readonly<{ inventory(): RegistryDocument }>;

const MUTATIONS_PER_BATCH = 3;
const closedRoots = new WeakMap<object, Map<string, ClosedRoot>>();

const digest = (value: unknown) => createHash("sha256").update(canonicalJsonStringify(value)).digest("hex");

function sourceIdentity(directory: string): string | undefined {
  const status = fileStatus(directory, true);
  return status === undefined || !status.isDirectory() || status.isSymbolicLink() ? undefined : `${String(status.dev)}:${String(status.ino)}`;
}

function rowFor(document: RegistryDocument, machineRoot: string, directory: string) {
  return document.roots.find(row => join(machineRoot, row.directory) === directory);
}

function closureObservation(document: RegistryDocument, machineRoot: string, directory: string): ClosedRoot | undefined {
  const row = rowFor(document, machineRoot, directory), source = sourceIdentity(directory);
  if (row === undefined || source === undefined || row.native !== undefined || row.launch.state !== "closed") return undefined;
  return { revision: document.revision, launch: digest(row.launch), source };
}

function provedClosed(proved: ClosedRoot | undefined, document: RegistryDocument, machineRoot: string, directory: string): boolean {
  const observed = closureObservation(document, machineRoot, directory);
  return proved !== undefined && observed !== undefined && canonicalJsonStringify(observed) === canonicalJsonStringify(proved);
}

function rememberClosed(lifetime: object, document: RegistryDocument, machineRoot: string, directories: readonly string[]): void {
  const proofs = closedRoots.get(lifetime) ?? new Map<string, ClosedRoot>();
  closedRoots.set(lifetime, proofs);
  for (const directory of directories) {
    const observed = closureObservation(document, machineRoot, directory);
    if (observed === undefined) proofs.delete(directory);
    else proofs.set(directory, observed);
  }
}

function forgetClosed(lifetime: object, directories: readonly string[]): void {
  const proofs = closedRoots.get(lifetime);
  for (const directory of directories) proofs?.delete(directory);
}

async function probeAdmittedRoots(admission: RuntimeAdmission, profiles: readonly RetainedBrowserProfile[], options: BrowserProfileProbeOptions): Promise<void> {
  const recovery = hasAutomaticRestoreCustody(admission) ? createAutomaticRestoreBrowserRoots(admission) : undefined;
  const roots = recovery === undefined ? createBrowserRoots(admission) : undefined;
  const registry: RootRegistry | undefined = recovery ?? roots;
  if (registry === undefined) throw new BrowserRootUnavailableError();
  const { machineRoot } = admission.browserRegistry.captureBrowserRegistryContext(), lifetime = admission.lifetime;
  const present = profiles.filter(profile => {
    if (fileStatus(profile.profileDirectory, true) !== undefined) return true;
    if (!profile.cleanupCompleted) throw new BrowserRootUnavailableError();
    return false;
  }).map(profile => profile.profileDirectory);
  const start = registry.inventory();
  const probed = present.filter(directory => !provedClosed(closedRoots.get(lifetime)?.get(directory), start, machineRoot, directory));
  if (probed.length !== 0) await (recovery === undefined ? roots?.withUnusedRoots(probed, options) : recovery.probeClosedRoots(probed, options));
  const after = registry.inventory();
  if (after.revision === start.revision + (probed.length === 0 ? 0 : MUTATIONS_PER_BATCH)) rememberClosed(lifetime, after, machineRoot, present);
  else forgetClosed(lifetime, present);
}

type FlatSource = NonNullable<Parameters<ProfileBrowserClosure["probeClosed"]>[0]["flatSource"]>;

async function probeFlatRoots(owner: RuntimeAdmission | InstallationLease, profiles: readonly RetainedBrowserProfile[],
  options: BrowserProfileProbeOptions, flatSource: FlatSource | undefined): Promise<void> {
  const admission = "assertLive" in owner ? requireRuntimeAdmission(owner) : undefined;
  const lease = "assertLive" in owner ? undefined : owner;
  if (lease !== undefined) assertInstallationLease(lease);
  if (flatSource === undefined) throw new BrowserRootUnavailableError();
  const { operation: heldOperation } = flatSource;
  if (admission !== undefined && heldOperation !== admission.machine.maintenanceOperation()) throw new BrowserRootUnavailableError();
  const held = () => {
    if (admission !== undefined) { admission.machine.assertOfflineMaintenance(heldOperation); if (!admission.checks.isFlatBackup()) throw new BrowserRootUnavailableError(); }
    else { if (lease === undefined) throw new BrowserRootUnavailableError(); assertInstallationLease(lease); lease.assertOfflineMaintenance(heldOperation); }
  };
  held();
  const context = owner.readInstallationContext();
  if (context === undefined) throw new BrowserRootUnavailableError();
  const root = admission?.stateRoot ?? inspectFlatOfflineRunMaintenance(context.workspace).roots[0]?.path;
  if (root === undefined) throw new BrowserRootUnavailableError();
  const capture = () => {
    held();
    const census = flatSource.capture();
    if (profiles.some(profile => !census.profiles.some(row => canonicalJsonStringify(row) === canonicalJsonStringify(profile)))
      || census.profiles.length !== profiles.length) throw new BrowserRootUnavailableError();
    return census.identity;
  };
  const before = capture();
  proveProfileRootsUnused([root]);
  for (const profile of profiles) await probeFlatRoot(owner, root, profile, { options, heldOperation });
  held(); proveProfileRootsUnused([root]);
  if (capture() !== before) throw new BrowserRootUnavailableError();
}

async function probeFlatRoot(owner: RuntimeAdmission | InstallationLease, root: string, profile: RetainedBrowserProfile,
  { options, heldOperation }: Readonly<{ options: BrowserProfileProbeOptions; heldOperation: FlatSource["operation"] }>): Promise<void> {
  assertPrivateProfilePath(root, profile.profileDirectory);
  if (profile.profileRoot !== join(root, "browsers")) throw new BrowserRootUnavailableError();
  if (fileStatus(profile.profileDirectory, true) === undefined) { if (!profile.cleanupCompleted) throw new BrowserRootUnavailableError(); return; }
  if (profileReservations.has(profile.profileDirectory)) throw new ProfileCustodyUnavailableError();
  profileReservations.add(profile.profileDirectory);
  try { await runNativeBrowserProbe(profile.profileRoot, profile.profileDirectory, options); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) { owner.retainSourceClosure(error); owner.lifetime.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: owner, restore: heldOperation }); }
    throw error;
  } finally { profileReservations.delete(profile.profileDirectory); }
}

function windowsBrowserInventory(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation) {
  admission.machine.assertOfflineMaintenance(operation);
  const context = admission.readInstallationContext();
  if (!context || process.platform !== "win32") throw new Error("windows-profile-installation-unproved");
  const processRoot = resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot);
  admission.machine.assertFixedProcessLockRoot(context.workspace, processRoot);
  assertOfflineMaintenanceForProcessRoot(operation, processRoot);
  const binding = admission.browserRegistry.captureBrowserRegistryContext();
  if (!binding.profileId || !admission.browserRegistry.hasCurrentBrowserRegistry()) throw new Error("windows-profile-browser-unproved");
  const registry = createBrowserRoots(admission);
  const document = registry.inventory();
  if (document.roots.some(row => row.profileId === binding.profileId && (row.launch.state !== "closed" || row.native !== undefined))) {
    throw new Error("windows-profile-browser-unproved");
  }
  const physical = restoreBrowserCensus(admission, "browser-roots", { machineRoot: binding.machineRoot, profileId: binding.profileId, roots: document.roots });
  return { binding, document, physical };
}

async function probeWindowsBrowsers(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, probe: BrowserProfileProbeOptions) {
  const capture = () => windowsBrowserInventory(admission, operation);
  const before = capture();
  const directories = before.physical.profiles.map(profile => profile.profileDirectory);
  const outside = directories.filter(path => !path.startsWith(admission.stateRoot + sep));
  const check = windowsClosureCensus(admission, operation, [admission.stateRoot, ...outside]);
  const expected = canonicalJsonStringify(before);
  const assertSame = (identity: string) => {
    if (canonicalJsonStringify(capture()) !== identity) throw new Error("windows-profile-census-changed");
  };
  let started = false;
  try {
    using pins = new DisposableStack();
    check(pins);
    assertSame(expected);
    probe.signal.throwIfAborted();
    started = true;
    await createBrowserRoots(admission).withUnusedRoots(directories, probe);
  } catch (error) {
    if (!started) throw error;
    try { check(); }
    catch (final) { throw new AggregateError([error, final], "windows-profile-closure-unproved", { cause: final }); }
    throw error;
  }
  check();
  probe.signal.throwIfAborted();
  const { document } = before;
  assertSame(canonicalJsonStringify({ ...before, document: { ...document,
    revision: document.revision + (directories.length ? MUTATIONS_PER_BATCH : 0), nextGeneration: document.nextGeneration + directories.length } }));
}

export async function proveWindowsProfileClosed(owner: RuntimeAdmission, operation: OfflineMaintenanceOperation, probe: BrowserProfileProbeOptions): Promise<void> {
  const admission = owner.stopped.forStoppedMaintenance(operation);
  let retained = false;
  try {
    await probeWindowsBrowsers(admission, operation, probe);
  } catch (error) {
    retained = hasUnprovedSourceClosure(error);
    if (retained) {
      retainUnprovedSourceOwners(error, { admission, restore: operation });
      owner.retainSourceClosure(error);
    }
    throw error;
  } finally {
    if (!retained && admission !== owner) admission.release();
  }
}

export function createProfileBrowserClosure(createProbe: BrowserProfileProbeFactory): ProfileBrowserClosure {
  return {
    workerDirectory: workerProfileDirectory,
    async probeClosed({ profiles, timing, clock, signal, owner, flatSource }) {
      const options = createProbe({ ...timing, clock, signal });
      const backup = windowsBackupScope();
      if (backup && "assertLive" in owner && backup.root === owner.stateRoot) {
        await proveWindowsProfileClosed(requireRuntimeAdmission(owner), owner.machine.maintenanceOperation(), options);
        backup.probed = true;
      } else if ("assertLive" in owner && !owner.checks.isFlatBackup()) await probeAdmittedRoots(requireRuntimeAdmission(owner), profiles, options);
      else await probeFlatRoots(owner, profiles, options, flatSource);
    },
  };
}
