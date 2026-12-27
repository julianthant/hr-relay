import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { lstatSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import { initialSettingsFileRecord } from "../../../models/config/settings.js";
import type { Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { resolveConfigWithProvenance } from "../../app/config/resolve.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../admission/process-root.js";
import { createBrowserRoots, type BrowserProfileProbeOptions } from "../browser-roots.js";
import { windowsClosureCensus } from "./windows-root-custody.js";
import { withOperationProof } from "../configuration/credential-safe-file.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { readStoppedBackupMembership } from "../sqlite/backup-manifests.js";
import { takeMaintenanceFacts } from "./maintenance-facts.js";
import { countProfileCredentialLoginRows } from "../sqlite/profile-local-databases.js";
import { proveProfileRootsUnused } from "./process-closure.js";
import { assertCredentialCopyResourcesClosed } from "./profile-custody.js";
import { stoppedBrowserFacts, stoppedBrowserProfiles, registryMembership, restoreBrowserCensus, type ProfileBrowserClosure } from "./profile-browser-inventory.js";
import { enumerateProfileCredentialMembership } from "./profile-credential-membership.js";
import { StorageBackupClosureUnprovedError, flatBackupBrowserCensus } from "./flat-browser-inventory.js";

export { StorageBackupClosureUnprovedError, flatBackupBrowserCensus, probeFlatBrowserInventoryClosed } from "./flat-browser-inventory.js";
export * from "./profile-credential-membership.js";
export { type ProfileBrowserClosure, type RetainedBrowserProfile, probeRetainedBrowsersClosed, probeStoppedProfileBrowsersClosed,
  assertSetupRootDraft, probeRestoreProfileBrowsersClosed, ProfileRestoreBrowserCustodyUnprovedError,
  restoreBrowserMembershipDigest, probeAutomaticRestoreBrowsersClosed } from "./profile-browser-inventory.js";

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
    revision: document.revision + (directories.length ? 3 : 0), nextGeneration: document.nextGeneration + directories.length } }));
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

const stoppedBackupClosureBrand: unique symbol = Symbol("stopped-backup-closure");
export interface StoppedBackupClosure { readonly [stoppedBackupClosureBrand]: true }
const stoppedBackupClosures = new WeakMap<StoppedBackupClosure, {
  admission: RuntimeAdmission; operation: OfflineMaintenanceOperation; processLockRoot: string; clock: Clock;
  census: ReturnType<typeof stoppedBackupBrowserCensus>; layout: Pick<ProfileBrowserClosure, "workerDirectory">;
}>();

function proveStoppedBackupSourceUnused(admission: RuntimeAdmission): void {
  try { proveProfileRootsUnused([admission.stateRoot, admission.artifactRoot]); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    throw new StorageBackupClosureUnprovedError(error);
  }
}

function stoppedBackupBrowserCensus(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation,
  { clock, processLockRoot, layout }: Readonly<{ clock: Clock; processLockRoot: string; layout: Pick<ProfileBrowserClosure, "workerDirectory"> }>) {
  if (admission.checks.isFlatBackup()) return flatBackupBrowserCensus(admission.stateRoot, operation, clock, admission.upgrade.flatBackupTiming());
  const owner = admission;
  admission = owner.stopped.forStoppedMaintenance(operation);
  let retain = false;
  try {
    const { custody, config } = stoppedBrowserFacts(admission, clock, processLockRoot);
    const registry = registryMembership(admission);
    if (registry === undefined) throw new StorageBackupClosureUnprovedError();
    const rows = registry.roots.filter(row => row.profileId === registry.profileId);
    const retained = stoppedBrowserProfiles(admission, custody, config.paths.browserProfileRoot, { browserClosure: layout, registry });
    if (rows.some(row => row.launch.state !== "closed" || row.native !== undefined)) throw new StorageBackupClosureUnprovedError();
    let physical: ReturnType<typeof restoreBrowserCensus>;
    try { physical = restoreBrowserCensus(admission, "browser-roots", registry); }
    catch (error) { if (hasUnprovedSourceClosure(error)) throw error; throw new StorageBackupClosureUnprovedError(error); }
    const present = retained.filter(row => lstatSync(row.profileDirectory, { throwIfNoEntry: false }) !== undefined);
    if (rows.length !== present.length || rows.some(row => !present.some(profile => profile.profileDirectory === join(registry.machineRoot, row.directory)))) throw new StorageBackupClosureUnprovedError();
    return { profiles: retained, identity: canonicalJsonStringify({ profiles: physical,
      membership: { slots: custody.slots, configSnapshots: custody.configSnapshots } }),
      timing: { launchTimeoutMs: config.timeouts.sessionAcquireMs, closeProofMs: config.browser.closeProofMs } };
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    if (retain) retainUnprovedSourceOwners(error, { admission, restore: operation });
    throw error;
  } finally { if (!retain && admission !== owner) admission.release(); }
}

export async function prepareStoppedBackupClosure(browserClosure: ProfileBrowserClosure, admission: RuntimeAdmission,
  operation: OfflineMaintenanceOperation, { clock, processLockRoot }: Readonly<{ clock: Clock; processLockRoot: string }>): Promise<StoppedBackupClosure> {
  const held = () => {
    admission.machine.assertOfflineMaintenance(operation);
    assertOfflineMaintenanceForProcessRoot(operation, processLockRoot);
  };
  const layout = { workerDirectory: (input: Parameters<ProfileBrowserClosure["workerDirectory"]>[0]) => browserClosure.workerDirectory(input) };
  try {
    held();
    assertMaintenanceCustodyAvailable("backup");
    const capture = () => withOperationProof(() => stoppedBackupBrowserCensus(admission, operation, { clock, processLockRoot, layout }));
    const before = capture();
    const flatSource = admission.checks.isFlatBackup() ? { operation, capture } : undefined;
    await browserClosure.probeClosed({ profiles: before.profiles, timing: before.timing, clock, signal: new AbortController().signal, owner: admission, flatSource });
    held();
    const after = capture();
    if (before.identity !== after.identity) throw new StorageBackupClosureUnprovedError();
    if (admission.checks.isFlatBackup()) proveStoppedBackupSourceUnused(admission);
    held();
    const issued: StoppedBackupClosure = { [stoppedBackupClosureBrand]: true };
    stoppedBackupClosures.set(issued, { admission, operation, processLockRoot, clock, census: after, layout });
    return Object.freeze(issued);
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) retainUnprovedSourceOwners(error, { admission, restore: operation });
    throw error;
  }
}

export function assertStoppedBackupClosure(closure: StoppedBackupClosure, admission: RuntimeAdmission,
  operation: OfflineMaintenanceOperation): Pick<ProfileBrowserClosure, "workerDirectory"> {
  return withOperationProof(() => revalidateStoppedBackupClosure(closure, admission, operation));
}

function revalidateStoppedBackupClosure(closure: StoppedBackupClosure, admission: RuntimeAdmission,
  operation: OfflineMaintenanceOperation): Pick<ProfileBrowserClosure, "workerDirectory"> {
  admission.machine.assertOfflineMaintenance(operation);
  assertMaintenanceCustodyAvailable("backup");
  const issued = stoppedBackupClosures.get(closure);
  if (issued === undefined || issued.admission !== admission || issued.operation !== operation) throw new StorageBackupClosureUnprovedError();
  assertOfflineMaintenanceForProcessRoot(operation, issued.processLockRoot);
  const census = stoppedBackupBrowserCensus(admission, operation, { clock: issued.clock, processLockRoot: issued.processLockRoot, layout: issued.layout });
  if (census.identity !== issued.census.identity) {
    const original = issued.census;
    if (!admission.checks.isFlatBackup() || admission.upgrade.flatBackupTiming() === undefined || !("identities" in census) || !("identities" in original)
      || census.identities.some(row => !original.identities.some(prior => canonicalJsonStringify(row) === canonicalJsonStringify(prior)))
      || census.profiles.some(row => !original.profiles.some(prior => canonicalJsonStringify(row) === canonicalJsonStringify(prior)))) throw new StorageBackupClosureUnprovedError();
  }
  if (admission.checks.isFlatBackup()) proveStoppedBackupSourceUnused(admission);
  admission.machine.assertOfflineMaintenance(operation);
  return issued.layout;
}

export function readStoppedProfileUpgradeInventory(input: Readonly<{
  machine: RuntimeAdmission; admission: RuntimeAdmission; clock: Clock; hostFacts: HostConfigFacts; browserClosure: ProfileBrowserClosure;
}>) {
  return readStoppedProfileInventory(input, input.admission.upgrade.assertReadyStoppedProfileUpgradeOwner(input.machine));
}
export function readStoppedProfileLayoutInventory(input: Parameters<typeof readStoppedProfileUpgradeInventory>[0]) {
  return readStoppedProfileInventory(input, "layout");
}
function readStoppedProfileInventory(input: Parameters<typeof readStoppedProfileUpgradeInventory>[0], purpose: "manual" | "startup" | "layout") {
  const { machine, admission } = input;
  const assertOwner = () => {
    if (purpose === "layout") admission.upgrade.assertReadyStoppedProfileLayoutOwner(machine);
    else if (admission.upgrade.assertReadyStoppedProfileUpgradeOwner(machine) !== purpose) throw new Error("profile-stopped-upgrade-purpose-changed");
  };
  assertOwner();
  const operation = machine.machine.maintenanceOperation();
  machine.machine.assertOfflineMaintenance(operation);
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("profile-stopped-upgrade-installation-required");
  assertOfflineMaintenanceForProcessRoot(operation, resolve(context.workspace, rebuildRuntimeIsolation.processLockRoot));
  const facts = takeMaintenanceFacts(admission);
  if (purpose === "manual") assertCredentialCopyResourcesClosed(facts);
  if (facts.settingsAuthority.state !== "initialized" && purpose === "manual") throw new Error("profile-stopped-upgrade-settings-required");
  const settings = facts.settingsAuthority.state === "never-initialized" ? initialSettingsFileRecord().settings
    : facts.settingsAuthority.record.saved?.settings ?? facts.settingsAuthority.record.initialization.settings.settings;
  const probeConfig = resolveConfigWithProvenance(settings, input.hostFacts, input.clock,
    { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot }).config;
  const savedBrowserRoot = probeConfig.paths.browserProfileRoot;
  const membership = enumerateProfileCredentialMembership(admission, facts, savedBrowserRoot, input.browserClosure);
  if (purpose === "manual" && membership.unsupported.length !== 0) throw new Error("profile-stopped-upgrade-copy-custody-unproved");
  const backups = membership.manifests.map(path => readStoppedBackupMembership(admission, path));
  const expectedBackupFiles = new Set(backups.flatMap(backup => backup.files));
  if (membership.backupPaths.length !== expectedBackupFiles.size
    || membership.backupPaths.some(path => !expectedBackupFiles.has(path))) throw new Error("profile-stopped-upgrade-backup-membership-unproved");
  const login = countProfileCredentialLoginRows(membership.loginDataPaths);
  if (login === "unreadable" || typeof login === "number" && login > 0) throw new Error("profile-stopped-upgrade-login-copy-present");
  assertOwner();
  return Object.freeze({ operationId: operation.operationId, facts, membership, backups });
}
