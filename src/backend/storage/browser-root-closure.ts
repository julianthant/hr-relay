import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Clock } from "../../rules/time/clock.js";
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
import type { ProfileBrowserClosure, RetainedBrowserProfile } from "./maintenance/profile-inventory.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "./source-closure.js";

type ClosedRoot = Readonly<{ revision: number; launch: string; source: string }>;
type RegistryRow = Readonly<{ directory: string; launch: Readonly<{ state: string }>; native?: unknown }>;
type RegistryDocument = Readonly<{ revision: number; roots: readonly RegistryRow[] }>;
type RootRegistry = Readonly<{ inventory(): RegistryDocument }>;

const MUTATIONS_PER_PROBE = 3;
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

function provedClosed(lifetime: object, registry: RootRegistry, machineRoot: string, directory: string): boolean {
  const proved = closedRoots.get(lifetime)?.get(directory);
  if (proved === undefined) return false;
  const observed = closureObservation(registry.inventory(), machineRoot, directory);
  return observed !== undefined && canonicalJsonStringify(observed) === canonicalJsonStringify(proved);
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
  const recovery = admission.restore.hasCapturedAuthorityRestore() ? createAutomaticRestoreBrowserRoots(admission) : undefined;
  const roots = recovery === undefined ? createBrowserRoots(admission) : undefined;
  const registry: RootRegistry | undefined = recovery ?? roots;
  if (registry === undefined) throw new BrowserRootUnavailableError();
  const { machineRoot } = admission.browserRegistry.captureBrowserRegistryContext(), lifetime = admission.lifetime;
  const present = profiles.filter(profile => {
    if (fileStatus(profile.profileDirectory, true) !== undefined) return true;
    if (!profile.cleanupCompleted) throw new BrowserRootUnavailableError();
    return false;
  }).map(profile => profile.profileDirectory);
  const probed: string[] = [];
  const start = registry.inventory().revision;
  for (const directory of present) {
    if (provedClosed(lifetime, registry, machineRoot, directory)) continue;
    probed.push(directory);
    if (recovery !== undefined) await recovery.probeClosed(directory, options);
    else await roots?.withUnused(directory, options, async () => undefined);
  }
  const after = registry.inventory();
  if (after.revision === start + MUTATIONS_PER_PROBE * probed.length) rememberClosed(lifetime, after, machineRoot, present);
  else forgetClosed(lifetime, present);
}

type FlatSource = NonNullable<Parameters<ProfileBrowserClosure["probeClosed"]>[5]>;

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
  for (const profile of profiles) await probeFlatRoot(owner, root, profile, options, heldOperation);
  held(); proveProfileRootsUnused([root]);
  if (capture() !== before) throw new BrowserRootUnavailableError();
}

async function probeFlatRoot(owner: RuntimeAdmission | InstallationLease, root: string, profile: RetainedBrowserProfile,
  options: BrowserProfileProbeOptions, heldOperation: FlatSource["operation"]): Promise<void> {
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

export function createProfileBrowserClosure(createProbe: BrowserProfileProbeFactory): ProfileBrowserClosure {
  return {
    workerDirectory: workerProfileDirectory,
    async probeClosed(profiles, timing, clock: Clock, signal, owner, flatSource) {
      const options = createProbe({ ...timing, clock, signal });
      if ("assertLive" in owner && !owner.checks.isFlatBackup()) await probeAdmittedRoots(requireRuntimeAdmission(owner), profiles, options);
      else await probeFlatRoots(owner, profiles, options, flatSource);
    },
  };
}
