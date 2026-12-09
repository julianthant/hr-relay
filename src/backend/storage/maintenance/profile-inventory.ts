import { fileStatus, fileIdentityObservation, privateFileNumber } from "../file-identity.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { createHash } from "node:crypto";
import { existsSync,readFileSync,readlinkSync,lstatSync,opendirSync,readdirSync,type Dirent } from "node:fs";
import { basename,dirname,join,relative,resolve,sep } from "node:path";
import { z } from "zod";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import { initialSettingsFileRecord } from "../../../models/config/settings.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { ProfileOperationSchema } from "../../../models/profiles/profile.js";
import { BrowserSystemIdSchema, PositiveIntSchema, type BrowserSystemId } from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { resolveConfigWithProvenance } from "../../app/config/resolve.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { type RuntimeAdmission } from "../admission/admission.js";
import type { InstallationLease } from "../admission/installation.js";
import { offlineMaintenanceWorkspace,type OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { ProcessStartIdentitySchema } from "../admission/process-identity.js";
import { assertOfflineMaintenanceForProcessRoot } from "../admission/process-root.js";
import { createAutomaticRestoreBrowserRoots, createBrowserRoots } from "../browser-roots.js";
import { readPrivateFile, withOperationProof } from "../configuration/credential-safe-file.js";
import { privatePathRejects } from "../private-path.js";
import { AuthoritySourceClosureUnprovedError,hasUnprovedSourceClosure,retainAuthoritySourceClosure,retainUnprovedSourceOwners } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { verifiedBackupFiles, verifyStoppedBackupManifestAtPath } from "../sqlite/backup-service.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { countProfileCredentialLoginRows } from "../sqlite/profile-local-databases.js";
import { proveProfileRootsUnused } from "./process-closure.js";
import { assertCredentialCopyResourcesClosed,configuredBrowserRoots,retainedBrowserProfiles,type BrowserProfileCustody,type BrowserRegistryMembership } from "./profile-custody.js";

const CredentialLockRecordSchema = z.strictObject({ schemaVersion: z.literal(1), kind: z.enum(["writer", "reaper"]), pid: PositiveIntSchema, processIdentity: ProcessStartIdentitySchema, acquisitionId: z.uuid() });

type CredentialMembershipCustody = Pick<ReturnType<AuthorityDatabase["custody"]["readProfileResourceCustody"]>, "slots" | "configSnapshots" | "artifactReferences" | "upgrades">;
export interface ProfileBrowserClosure {
  workerDirectory(input: Readonly<{ profileRoot: string; slotOrdinal: number; system: BrowserSystemId }>): string;
  probeClosed(profiles: readonly RetainedBrowserProfile[], timing: Readonly<{ launchTimeoutMs: number; closeProofMs: number }>, clock: Clock,
    signal: AbortSignal, owner: RuntimeAdmission | InstallationLease, flatSource?: FlatProfileBrowserSource): Promise<void>;
}
interface FlatProfileBrowserSource {
  readonly operation: OfflineMaintenanceOperation;
  capture(): Readonly<{ profiles: readonly RetainedBrowserProfile[]; identity: string }>;
}
export interface RetainedBrowserProfile {
  readonly profileRoot: string;
  readonly profileDirectory: string;
  readonly cleanupCompleted: boolean;
}

export async function probeRetainedBrowsersClosed(input: Readonly<{
  admission: RuntimeAdmission; custody: BrowserProfileCustody; config: import("../../../models/config/schema.js").Config;
  browserClosure: ProfileBrowserClosure; clock: Clock; signal: AbortSignal;
}>): Promise<void> {
  input.admission.assertLive();
  await input.browserClosure.probeClosed(retainedBrowserProfiles(input.admission.stateRoot, input.custody, input.config.paths.browserProfileRoot, input.browserClosure, registryMembership(input.admission)),
    { launchTimeoutMs: input.config.timeouts.sessionAcquireMs, closeProofMs: input.config.browser.closeProofMs }, input.clock, input.signal, input.admission);
  input.admission.assertLive();
}

export async function probeFlatBrowserInventoryClosed(owner: InstallationLease, operation: OfflineMaintenanceOperation, root: string, clock: Clock, browserClosure: ProfileBrowserClosure) {
  const capture = () => flatBackupBrowserCensus(root, operation, clock);
  const census = capture();
  await browserClosure.probeClosed(census.profiles, census.timing, clock, new AbortController().signal, owner, { operation, capture });
}

function stoppedBrowserFacts(admission: RuntimeAdmission, clock: Clock, processLockRoot?: string) {
  admission.assertLive();
  const custody = processLockRoot === undefined ? AuthorityDatabase.stopped.readProfileMaintenanceInventory(admission)
    : AuthorityDatabase.stopped.readStoppedBrowserInventory(admission,processLockRoot,clock);
  const settings = custody.settingsAuthority.state === "never-initialized" ? initialSettingsFileRecord().settings
    : custody.settingsAuthority.record.saved?.settings ?? custody.settingsAuthority.record.initialization.settings.settings;
  const config = resolveConfigWithProvenance(settings,{primaryDisplay:null},clock,
    {stateRoot:admission.stateRoot,artifactRoot:admission.artifactRoot}).config;
  return {custody,config};
}

export async function probeStoppedProfileBrowsersClosed(admission: RuntimeAdmission, clock: Clock, browserClosure: ProfileBrowserClosure, processLockRoot?: string): Promise<void> {
  const { custody, config } = stoppedBrowserFacts(admission, clock, processLockRoot);
  await browserClosure.probeClosed(stoppedBrowserProfiles(admission, custody, config.paths.browserProfileRoot, browserClosure),
    { launchTimeoutMs: config.timeouts.sessionAcquireMs, closeProofMs: config.browser.closeProofMs }, clock, new AbortController().signal, admission);
  admission.assertLive();
}

function inventoryBrowserRoots(admission: RuntimeAdmission) {
  return admission.restore.hasCapturedAuthorityRestore() ? createAutomaticRestoreBrowserRoots(admission) : createBrowserRoots(admission);
}

function registryMembership(admission: RuntimeAdmission): BrowserRegistryMembership | undefined {
  if (!admission.browserRegistry.hasCurrentBrowserRegistry()) return undefined;
  return captureBrowserMembership(admission);
}

function captureBrowserMembership(admission: RuntimeAdmission): BrowserRegistryMembership {
  const binding = admission.browserRegistry.captureBrowserRegistryContext();
  if (binding.profileId === null) throw new Error('profile-inventory-browser-membership-unavailable');
  return { machineRoot: binding.machineRoot, profileId: binding.profileId, roots: inventoryBrowserRoots(admission).inventory().roots };
}

export function assertSetupRootDraft(value: unknown, root: Readonly<{ profileId: string; owner: Readonly<{ operationId: string; accountId: string; providerGeneration: number }> }>): void {
  const operation = ProfileOperationSchema.parse(value);
  const draft = operation.kind === "sign-up" ? operation.onboarding : operation.kind === "duo-reenrol" ? operation.draft : undefined;
  if (operation.operationId !== root.owner.operationId || operation.profileId !== root.profileId || draft?.accountId !== root.owner.accountId
    || draft.generation !== root.owner.providerGeneration) throw new Error("profile-inventory-browser-membership-unavailable");
}

function stoppedBrowserProfiles(admission: RuntimeAdmission, custody: BrowserProfileCustody, savedBrowserRoot: string,
  browserClosure: Pick<ProfileBrowserClosure, "workerDirectory">, registry = registryMembership(admission)): RetainedBrowserProfile[] {
  const profiles = retainedBrowserProfiles(admission.stateRoot, custody, savedBrowserRoot, browserClosure, registry);
  if (!admission.upgrade.preservesUnfinishedProfileState() || registry === undefined) return profiles;
  for (const row of registry.roots) {
    if (row.profileId !== registry.profileId || row.owner.kind !== "signup") continue;
    const file = readPrivateFile(join(registry.machineRoot, "machine", "operations", `${row.owner.operationId}.json`), { label: "lock", maxBytes: 1_048_576 });
    if (file === undefined) throw new Error("profile-inventory-browser-membership-unavailable");
    assertSetupRootDraft(JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(file.bytes)), { profileId: row.profileId, owner: row.owner });
    profiles.push({ profileRoot: join(registry.machineRoot, row.profileRoot), profileDirectory: join(registry.machineRoot, row.directory), cleanupCompleted: false });
  }
  return profiles;
}

const stoppedBackupClosureBrand: unique symbol = Symbol("stopped-backup-closure");
export interface StoppedBackupClosure { readonly [stoppedBackupClosureBrand]: true }
const stoppedBackupClosures = new WeakMap<StoppedBackupClosure, {
  admission: RuntimeAdmission; operation: OfflineMaintenanceOperation; processLockRoot: string; clock: Clock;
  census: ReturnType<typeof stoppedBackupBrowserCensus>; layout: Pick<ProfileBrowserClosure, "workerDirectory">;
}>();

export class StorageBackupClosureUnprovedError extends Error {
  readonly code = "STORAGE_BACKUP_CLOSURE_UNPROVED";
  constructor(cause?: unknown) { super(ERROR_CATALOG.STORAGE_BACKUP_CLOSURE_UNPROVED.text, { cause }); this.name = "StorageBackupClosureUnprovedError"; }
}

function proveStoppedBackupSourceUnused(admission: RuntimeAdmission): void {
  try { proveProfileRootsUnused([admission.stateRoot, admission.artifactRoot]); }
  catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    throw new StorageBackupClosureUnprovedError(error);
  }
}

export function flatBackupBrowserCensus(root: string, operation: OfflineMaintenanceOperation, clock: Clock,
  timing?: Readonly<{ launchTimeoutMs: number; closeProofMs: number }>) {
  operation.assertHeld();
  const workspace = offlineMaintenanceWorkspace(operation);
  if (root !== join(workspace, rebuildRuntimeIsolation.stateRoot)) throw new StorageBackupClosureUnprovedError();
  assertOfflineMaintenanceForProcessRoot(operation, join(workspace, rebuildRuntimeIsolation.processLockRoot));
  const profileRoot = join(root, "browsers");
  if (timing === undefined) {
    const { settings } = AuthorityDatabase.stopped.readFlatArchiveInventory(join(root, "state.db"), operation);
    const config = resolveConfigWithProvenance(settings, { primaryDisplay: null }, clock, { stateRoot: root, artifactRoot: join(root, "artifacts") }).config;
    if (config.paths.browserProfileRoot !== profileRoot) throw new StorageBackupClosureUnprovedError();
    timing = { launchTimeoutMs: config.timeouts.sessionAcquireMs, closeProofMs: config.browser.closeProofMs };
  }
  const identities: Array<{ path: string; device: number | string; inode: number | string; mode: number; owner: number }> = [];
  const profiles: RetainedBrowserProfile[] = [];
  const inspect = (path: string) => {
    const info = fileStatus(path);
    if (!info.isDirectory() || info.isSymbolicLink() || privatePathRejects(path, info, "group-write")) throw new StorageBackupClosureUnprovedError();
    identities.push({ path, ...fileIdentityObservation({ device: info.dev, inode: info.ino }), mode: privateFileNumber(info.mode), owner: privateFileNumber(info.uid) });
  };
  const children = (path: string) => {
    inspect(path);
    const directory = opendirSync(path), entries: Dirent[] = [];
    let primary: { error: unknown } | undefined;
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        if (entry.isSymbolicLink() || entries.length >= 64) throw new StorageBackupClosureUnprovedError();
        entries.push(entry);
      }
    } catch (error) { primary = { error }; }
    try { directory.closeSync(); }
    catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory, restore: operation }); }
    if (primary !== undefined) throw primary.error;
    return entries.sort((left, right) => left.name.localeCompare(right.name));
  };
  const add = (path: string) => {
    if (profiles.length >= 64) throw new StorageBackupClosureUnprovedError();
    inspect(path); profiles.push({ profileRoot, profileDirectory: path, cleanupCompleted: false });
  };
  if (lstatSync(profileRoot, { throwIfNoEntry: false }) !== undefined) for (const entry of children(profileRoot)) {
    if (!entry.isDirectory()) throw new StorageBackupClosureUnprovedError();
    const path = join(profileRoot, entry.name);
    if (/^w[1-9]\d*$/u.test(entry.name)) {
      for (const system of children(path)) {
        if (!system.isDirectory() || !BrowserSystemIdSchema.safeParse(system.name).success) throw new StorageBackupClosureUnprovedError();
        add(join(path, system.name));
      }
    } else if (/^onboarding-(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-){3}g[1-9]\d*$/u.test(entry.name)) add(path);
    else throw new StorageBackupClosureUnprovedError();
  }
  return { profiles, identities, identity: canonicalJsonStringify({ profileRoot, identities, profiles }),
    timing };
}

function stoppedBackupBrowserCensus(admission: RuntimeAdmission, operation: OfflineMaintenanceOperation, clock: Clock, processLockRoot: string,
  layout: Pick<ProfileBrowserClosure, "workerDirectory">) {
  if (admission.checks.isFlatBackup()) return flatBackupBrowserCensus(admission.stateRoot, operation, clock, admission.upgrade.flatBackupTiming());
  const owner = admission;
  admission = owner.stopped.forStoppedMaintenance(operation);
  let retain = false;
  try {
    const { custody, config } = stoppedBrowserFacts(admission, clock, processLockRoot);
    const registry = registryMembership(admission);
    if (registry === undefined) throw new StorageBackupClosureUnprovedError();
    const rows = registry.roots.filter(row => row.profileId === registry.profileId);
    const retained = stoppedBrowserProfiles(admission, custody, config.paths.browserProfileRoot, layout, registry);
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
  operation: OfflineMaintenanceOperation, clock: Clock, processLockRoot: string): Promise<StoppedBackupClosure> {
  const held = () => {
    admission.machine.assertOfflineMaintenance(operation);
    assertOfflineMaintenanceForProcessRoot(operation, processLockRoot);
  };
  const layout = { workerDirectory: (input: Parameters<ProfileBrowserClosure["workerDirectory"]>[0]) => browserClosure.workerDirectory(input) };
  try {
    held();
    assertMaintenanceCustodyAvailable("backup");
    const capture = () => withOperationProof(() => stoppedBackupBrowserCensus(admission, operation, clock, processLockRoot, layout));
    const before = capture();
    const flatSource = admission.checks.isFlatBackup() ? { operation, capture } : undefined;
    await browserClosure.probeClosed(before.profiles, before.timing, clock, new AbortController().signal, admission, flatSource);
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
  const census = stoppedBackupBrowserCensus(admission, operation, issued.clock, issued.processLockRoot, issued.layout);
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

export async function probeRestoreProfileBrowsersClosed(admission: RuntimeAdmission, processLockRoot: string,
  restore: OfflineMaintenanceOperation, clock: Clock, browserClosure: ProfileBrowserClosure): Promise<void> {
  const owner = admission;
  admission = owner.stopped.forStoppedMaintenance(restore);
  let retain = false;
  try {
    let custody: ReturnType<typeof AuthorityDatabase.stopped.readProfileRestoreBrowserInventory>;
    try { custody = AuthorityDatabase.stopped.readProfileRestoreBrowserInventory(admission, processLockRoot, restore); }
    catch (error) {
      if (!unreadableRestoreSqlite(error)) throw error;
      await probeUnreadableRestoreBrowsersClosed(admission, processLockRoot, restore, clock, browserClosure);
      return;
    }
    const settings = custody.settingsAuthority.state === "never-initialized" ? initialSettingsFileRecord().settings
      : custody.settingsAuthority.record.saved?.settings ?? custody.settingsAuthority.record.initialization.settings.settings;
    const config = resolveConfigWithProvenance(settings, { primaryDisplay: null }, clock,
      { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot }).config;
    await probeRetainedBrowsersClosed({ admission, custody, config, browserClosure, clock, signal: new AbortController().signal });
  } catch (error) {
    retain = hasUnprovedSourceClosure(error);
    if (retain) retainUnprovedSourceOwners(error, { admission, restore });
    throw error;
  } finally { if (!retain && admission !== owner) admission.release(); }
}

export class ProfileRestoreBrowserCustodyUnprovedError extends Error {
  readonly code = "PROFILE_RESTORE_BROWSER_CUSTODY_UNPROVED";
  constructor() { super(ERROR_CATALOG.PROFILE_RESTORE_BROWSER_CUSTODY_UNPROVED.text); this.name = "ProfileRestoreBrowserCustodyUnprovedError"; }
}

function unreadableRestoreSqlite(error: unknown): boolean {
  if (error instanceof AuthoritySourceClosureUnprovedError) return false;
  if (error instanceof AggregateError) return error.errors.length > 0 && error.errors.every((failure: unknown) => unreadableRestoreSqlite(failure));
  return error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR"
    && "errcode" in error && typeof error.errcode === "number" && [11, 26].includes(error.errcode & 0xff);
}

function restoreBrowserCensus(admission: RuntimeAdmission, scope: "browser-roots" | "profile-root", binding = captureBrowserMembership(admission)) {
  const rows = binding.roots.filter(row => row.profileId === binding.profileId);
  const roots = [...new Set([join(admission.stateRoot, "browsers"), ...rows.map(row => join(binding.machineRoot, row.profileRoot))])];
  const identities: Array<{ path: string; device: number | string; inode: number | string; mode: number; owner: number }> = [];
  const profiles: RetainedBrowserProfile[] = [];
  const inspect = (path: string) => {
    const stat = fileStatus(path);
    if (!stat.isDirectory() || stat.isSymbolicLink() || privatePathRejects(path, stat, "group-write")) throw new ProfileRestoreBrowserCustodyUnprovedError();
    identities.push({ path, ...fileIdentityObservation({ device: stat.dev, inode: stat.ino }), mode: privateFileNumber(stat.mode), owner: privateFileNumber(stat.uid) });
  };
  const children = (path: string) => {
    inspect(path);
    const directory = opendirSync(path), entries: Dirent[] = [];
    let primary: { error: unknown } | undefined;
    try {
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        if (entry.isSymbolicLink() || entries.length >= 64) throw new ProfileRestoreBrowserCustodyUnprovedError();
        entries.push(entry);
      }
    } catch (error) { primary = { error }; }
    try { directory.closeSync(); }
    catch (error) { throw retainAuthoritySourceClosure(primary === undefined ? [error] : [primary.error, error], { directory, admission }); }
    if (primary !== undefined) throw primary.error;
    return entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  };
  const addProfile = (profileRoot: string, path: string) => {
    if (profiles.length >= 64) throw new ProfileRestoreBrowserCustodyUnprovedError();
    inspect(path);
    profiles.push({ profileRoot, profileDirectory: path, cleanupCompleted: false });
  };
  if (scope === "profile-root") {
    for (const entry of children(admission.stateRoot)) {
      if (entry.isFile() && ["state.db", "state.db-wal", "state.db-shm", "state.db-journal", ...PROFILE_LOG_FILES].includes(entry.name)) continue;
      if (!entry.isDirectory() || !["browsers", "credentials", "backups", "artifacts", "logs", "scratch", "files"].includes(entry.name)) throw new ProfileRestoreBrowserCustodyUnprovedError();
    }
  } else inspect(admission.stateRoot);
  for (const profileRoot of roots) if (lstatSync(profileRoot, { throwIfNoEntry: false }) !== undefined) for (const entry of children(profileRoot)) {
    if (!entry.isDirectory()) throw new ProfileRestoreBrowserCustodyUnprovedError();
    const name = entry.name, path = join(profileRoot, name);
    if (/^w[1-9]\d*$/u.test(name)) {
      for (const system of children(path)) {
        if (!system.isDirectory() || !BrowserSystemIdSchema.safeParse(system.name).success) throw new ProfileRestoreBrowserCustodyUnprovedError();
        addProfile(profileRoot, join(path, system.name));
      }
    } else if (name === "commands") {
      const command = rows.filter(row => row.owner.kind === "command" && join(binding.machineRoot, row.profileRoot) === profileRoot
        && join(binding.machineRoot, row.directory) === join(path, "sharepoint"));
      if (command.length !== 1) throw new ProfileRestoreBrowserCustodyUnprovedError();
      for (const child of children(path)) {
        if (!child.isDirectory() || child.name !== "sharepoint") throw new ProfileRestoreBrowserCustodyUnprovedError();
        addProfile(profileRoot, join(path, child.name));
      }
    } else if (rows.some(row => (row.owner.kind === "signup" || row.owner.kind === "workflow-host") && join(binding.machineRoot, row.profileRoot) === profileRoot
      && join(binding.machineRoot, row.directory) === path)) addProfile(profileRoot, path);
    else throw new ProfileRestoreBrowserCustodyUnprovedError();
  }
  if (rows.length !== profiles.length || rows.some(row => !profiles.some(profile => profile.profileDirectory === join(binding.machineRoot, row.directory)))) throw new ProfileRestoreBrowserCustodyUnprovedError();
  return { identities, profiles, membership: rows.map(({ launch: _launch, native: _native, ...row }) => row) };
}

export function restoreBrowserMembershipDigest(admission: RuntimeAdmission): string {
  return createHash("sha256").update(canonicalJsonStringify(restoreBrowserCensus(admission, "browser-roots").membership)).digest("hex");
}

export async function probeAutomaticRestoreBrowsersClosed(admission: RuntimeAdmission, processLockRoot: string,
  restore: OfflineMaintenanceOperation, clock: Clock, browserClosure: ProfileBrowserClosure): Promise<void> {
  await probeUnreadableRestoreBrowsersClosed(admission, processLockRoot, restore, clock, browserClosure, "browser-roots");
}

async function probeUnreadableRestoreBrowsersClosed(admission: RuntimeAdmission, processLockRoot: string,
  restore: OfflineMaintenanceOperation, clock: Clock, browserClosure: ProfileBrowserClosure, scope: "profile-root" | "browser-roots" = "profile-root"): Promise<void> {
  const operation = restore;
  let primary: { error: unknown } | undefined;
  const assertHeld = () => {
    admission.checks.assertExclusive(); admission.machine.assertOfflineMaintenance(operation);
    const context = admission.readInstallationContext();
    if (context === undefined) throw new ProfileRestoreBrowserCustodyUnprovedError();
    admission.machine.assertFixedProcessLockRoot(context.workspace, processLockRoot);
    assertOfflineMaintenanceForProcessRoot(restore, processLockRoot);
  };
  try {
    assertHeld();
    if (process.platform !== "darwin") throw new ProfileRestoreBrowserCustodyUnprovedError();
    const census = restoreBrowserCensus(admission, scope);
    await browserClosure.probeClosed(census.profiles, { launchTimeoutMs: 5_000, closeProofMs: 3_000 }, clock, new AbortController().signal, admission);
    assertHeld();
    if (JSON.stringify(restoreBrowserCensus(admission, scope)) !== JSON.stringify(census)) throw new ProfileRestoreBrowserCustodyUnprovedError();
  } catch (error) {
    if (error instanceof AuthoritySourceClosureUnprovedError) throw retainAuthoritySourceClosure([error], { admission: { admission, operation }, restore });
    primary = { error };
  }
  if (primary !== undefined) throw primary.error;
}

export function inventoryFileIdentity(path: string) {
  const info = fileStatus(path);
  if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory()) || info.isFile() && privateFileNumber(info.nlink) !== 1
    || privatePathRejects(path, info, "group-write")) throw new Error("profile-inventory-path-unsafe");
  return { path, directory: info.isDirectory(), ...fileIdentityObservation({ device: info.dev, inode: info.ino }), size: privateFileNumber(info.size),
    mode: privateFileNumber(info.mode), modified: "mtimeNs" in info ? info.mtimeNs.toString() : info.mtimeMs, changed: "ctimeNs" in info ? info.ctimeNs.toString() : info.ctimeMs };
}

// Chromium on macOS stores the running version in this app shim symlink.
function staleChromeVersionLink(path: string, profileDirectories: ReadonlySet<string>): boolean {
  if (basename(path) !== "RunningChromeVersion" || !profileDirectories.has(dirname(path))) return false;
  const info = fileStatus(path);
  return info.isSymbolicLink() && Number(info.uid) === process.getuid?.() && /^\d+(?:\.\d+){3}$/u.test(readlinkSync(path));
}

export function enumerateProfileCredentialMembership<Custody extends CredentialMembershipCustody>(admission: RuntimeAdmission, custody: Custody, savedBrowserRoot: string, browserClosure: Pick<ProfileBrowserClosure, "workerDirectory">, ownedWriter?: Readonly<{ acquisitionId: string; pid: number }>, ownedCredentialStages: readonly string[] = []) {
  admission.assertLive();
  const root = admission.stateRoot, flat = admission.upgrade.profileMaintenanceSchemaVersion() === 6;
  if (admission.artifactRoot !== join(root, "artifacts")) throw new Error("profile-inventory-artifact-root-unavailable");
  const directory = join(root, "backups", "suspects");
  const suspects = !existsSync(directory) ? [] : readdirSync(directory).sort().map(name => {
    if (!/^suspect-\d+-[0-9a-f-]{36}\.sqlite(?:-(?:wal|shm))?$/u.test(name)) throw new Error("profile-inventory-suspect-unowned");
    const path = join(directory, name); inventoryFileIdentity(path);
    return { path, sha256: createHash("sha256").update(readFileSync(path)).digest("hex"), companion: /-(?:wal|shm)$/u.test(name) };
  });
  const registry = registryMembership(admission);
  return admission.checks.withStatePaths(assertPath => enumerateCredentialMembership(root, flat, custody, savedBrowserRoot, assertPath, suspects, browserClosure, ownedWriter, ownedCredentialStages, registry));
}

export function enumerateFlatBackupRecoveryMembership<Custody extends CredentialMembershipCustody>(root: string, custody: Custody, browserClosure: ProfileBrowserClosure) {
  return enumerateCredentialMembership(root, true, custody, join(root, "browsers"), path => {
    if (path !== root && !path.startsWith(`${root}${sep}`)) throw new Error("flat-backup-recovery-path-refused");
  }, [], browserClosure);
}
function enumerateCredentialMembership<Custody extends CredentialMembershipCustody>(root: string, flat: boolean, custody: Custody,
  savedBrowserRoot: string, assertPath: (path: string) => void,
  suspects: readonly Readonly<{ path: string; sha256: string; companion: boolean }>[],
  browserClosure: Pick<ProfileBrowserClosure, "workerDirectory">, ownedWriter?: Readonly<{ acquisitionId: string; pid: number }>, ownedCredentialStages: readonly string[] = [], registry?: BrowserRegistryMembership) {
    const profiles = retainedBrowserProfiles(root, custody, savedBrowserRoot, browserClosure, registry);
    const browserRootPaths = [...new Set([...configuredBrowserRoots(root, custody, savedBrowserRoot), ...profiles.map(profile => profile.profileRoot)])];
    for (const path of browserRootPaths) assertPath(path);
    if (browserRootPaths.some(path => browserRootPaths.some(other => other !== path && path.startsWith(`${other}${sep}`)))) throw new Error("profile-inventory-browser-root-ambiguous");
    const identities: ReturnType<typeof inventoryFileIdentity>[] = [], copies: string[] = [], loginDataPaths: string[] = [], unsupported: string[] = [];
    const backupPaths: string[] = [], manifests: string[] = [];
    const browserRoots = new Set(profiles.map(profile => profile.profileDirectory));
    const visit = (path: string, insideBrowserProfile = false): void => {
      assertPath(path);
      if (staleChromeVersionLink(path, browserRoots)) return;
      const local = relative(root, path), parts = local.split(sep), top = parts[0];
      const startupReceipt = !flat && /^(?:\.startup-inspection\.json|\.startup-inspection-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp)$/u.test(local);
      const entry = inventoryFileIdentity(path);
      identities.push(entry);
      if (startupReceipt && (entry.directory || privatePathRejects(path, fileStatus(path), "file-0600"))) throw new Error("profile-inventory-path-unsafe");
      if (startupReceipt) return;
      if (!flat && PROFILE_LOG_FILES.includes(local)) {
        if (entry.directory) throw new Error("profile-inventory-log-database-unsafe");
        return;
      }
      if (flat && (local === ".runtime-owner.json" || local === "artifacts/.runtime-owner.json" || local === "locks")) return;
      if (top === "files") {
        if (entry.directory) for (const name of readdirSync(path).sort()) visit(join(path, name));
        else { copies.push(path); unsupported.push(path); }
        return;
      }
      if (local === "") { for (const name of readdirSync(path).sort()) visit(join(path, name)); return; }
      const configuredBrowserRoot = browserRootPaths.find(browserRoot => path === browserRoot || path.startsWith(`${browserRoot}${sep}`));
      const browserAncestor = browserRootPaths.some(browserRoot => browserRoot.startsWith(`${path}${sep}`));
      if (top === undefined || !configuredBrowserRoot && !browserAncestor && !["credentials", "backups", "browsers", "artifacts", "logs", "scratch", "state.db", "state.db-wal", "state.db-shm"].includes(top)) {
        throw new Error("profile-inventory-unowned-entry");
      }
      if (entry.directory) {
        if (configuredBrowserRoot !== undefined && !insideBrowserProfile && !browserRoots.has(path)) {
          const browserParts = relative(configuredBrowserRoot, path).split(sep).filter(Boolean);
          if (browserParts.length === 1 && !(browserParts[0] === "commands" && browserRoots.has(join(configuredBrowserRoot, "commands", "sharepoint")))
            && !custody.slots.some(slot => `w${slot.ordinal}` === browserParts[0])) throw new Error("profile-inventory-browser-membership-unavailable");
          if (browserParts.length === 2) throw new Error("profile-inventory-browser-membership-unavailable");
        }
        if (top === "backups" && parts.length === 2 && !["authority", "suspects"].includes(parts[1] ?? "")) throw new Error("profile-inventory-backup-unowned");
        if (top === "credentials" && parts.length !== 1 || top === "artifacts" && parts.length !== 1 || top === "logs" && parts.length !== 1) throw new Error("profile-inventory-unowned-entry");
        for (const name of readdirSync(path).sort()) visit(join(path, name), insideBrowserProfile || browserRoots.has(path));
        return;
      }
      if (top.startsWith("state.db")) { if (parts.length !== 1) throw new Error("profile-inventory-unowned-entry"); return; }
      if (top === "credentials") {
        if (ownedCredentialStages.includes(path)) return;
        if (parts.length === 2 && parts[1] === ".protected.lock" && ownedWriter !== undefined) {
          const file = readPrivateFile(path, { label: "lock", maxBytes: 4096 });
          if (file === undefined) throw new Error("credential-maintenance-writer-required");
          const lock = CredentialLockRecordSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
          if (lock.acquisitionId !== ownedWriter.acquisitionId || lock.pid !== ownedWriter.pid || lock.kind !== "writer") throw new Error("credential-maintenance-writer-mismatch");
          return;
        }
        if (parts.length !== 2 || !["protected.json", "chatgpt-account.json", "duo-webauthn.json"].includes(parts[1] ?? "")
          && !/^\.protected\.[0-9a-f-]{36}\.[0-9a-f-]{36}\.tmp$/u.test(parts[1] ?? "")) throw new Error("profile-inventory-credential-unowned");
        if (parts[1] !== "protected.json") copies.push(path);
        return;
      }
      if (top === "backups") {
        if (parts.length === 3 && parts[1] === "suspects") {
          const bound = suspects.find(suspect => suspect.path === path);
          if (bound === undefined) throw new Error("profile-inventory-suspect-custody-unproved");
          copies.push(path);
          return;
        }
        if (parts.length !== 3 || parts[1] !== "authority") throw new Error("profile-inventory-backup-unverified");
        if (path.endsWith(".manifest.json")) manifests.push(path);
        else backupPaths.push(path);
        return;
      }
      if (configuredBrowserRoot !== undefined || top === "browsers") {
        if (configuredBrowserRoot === undefined) throw new Error("profile-inventory-browser-root-unowned");
        if (!insideBrowserProfile) throw new Error("profile-inventory-browser-membership-unavailable");
        if (basename(path) === "Login Data") loginDataPaths.push(path);
        else if (!["Local State", "Preferences", "Secure Preferences"].includes(basename(path))) unsupported.push(path);
        copies.push(path);
        return;
      }
      if (top === "artifacts") {
        if (!custody.artifactReferences.some(ref => basename(path) === `${ref.sha256}.artifact`)) throw new Error("profile-inventory-artifact-unowned");
        unsupported.push(path);
      } else if (top !== "logs" || parts.length !== 2 || parts[1] !== "boot.jsonl") throw new Error("profile-inventory-unowned-entry");
      copies.push(path);
    };
    visit(root);
    for (const suspect of suspects) if (!identities.some(entry => entry.path === suspect.path)) throw new Error("profile-inventory-suspect-missing");
    for (const ref of custody.artifactReferences) {
      if (!identities.some(entry => entry.path === join(root, "artifacts", `${ref.sha256}.artifact`))) throw new Error("profile-inventory-artifact-missing");
    }
    return { custody, savedBrowserRoot, identities, copies, loginDataPaths, unsupported, backupPaths, manifests, suspects };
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
  const facts = AuthorityDatabase.stopped.readProfileMaintenanceInventory(admission);
  if (purpose === "manual") assertCredentialCopyResourcesClosed(facts);
  if (facts.settingsAuthority.state !== "initialized" && purpose === "manual") throw new Error("profile-stopped-upgrade-settings-required");
  const settings = facts.settingsAuthority.state === "never-initialized" ? initialSettingsFileRecord().settings
    : facts.settingsAuthority.record.saved?.settings ?? facts.settingsAuthority.record.initialization.settings.settings;
  const probeConfig = resolveConfigWithProvenance(settings, input.hostFacts, input.clock,
    { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot }).config;
  const savedBrowserRoot = probeConfig.paths.browserProfileRoot;
  const membership = enumerateProfileCredentialMembership(admission, facts, savedBrowserRoot, input.browserClosure);
  if (purpose === "manual" && membership.unsupported.length !== 0) throw new Error("profile-stopped-upgrade-copy-custody-unproved");
  const backups = membership.manifests.map(path => verifyStoppedBackupManifestAtPath(admission, path));
  const expectedBackupFiles = new Set(backups.flatMap(verifiedBackupFiles));
  if (membership.backupPaths.length !== expectedBackupFiles.size || membership.backupPaths.some(path => !expectedBackupFiles.has(path))
    || backups.some(backup => backup.manifest.installationId !== admission.profileBinding.installationId
      || backup.manifest.profileId !== admission.profileBinding.profileId)) throw new Error("profile-stopped-upgrade-backup-membership-unproved");
  const login = countProfileCredentialLoginRows(membership.loginDataPaths);
  if (login === "unreadable" || typeof login === "number" && login > 0) throw new Error("profile-stopped-upgrade-login-copy-present");
  assertOwner();
  return Object.freeze({ operationId: operation.operationId, facts, membership, backups });
}
