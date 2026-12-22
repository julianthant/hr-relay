import { fileStatus, fileIdentityObservation, privateFileNumber } from "../file-identity.js";
import { createHash } from "node:crypto";
import { hasAutomaticRestoreCustody, recordPredecessorBrowserClosure } from "../admission/profile-restore-custody.js";
import { lstatSync, opendirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { initialSettingsFileRecord } from "../../../models/config/settings.js";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { ProfileOperationSchema } from "../../../models/profiles/profile.js";
import { BrowserSystemIdSchema, type BrowserSystemId } from "../../../rules/identity/ids.js";
import type { Clock } from "../../../rules/time/clock.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { resolveConfigWithProvenance } from "../../app/config/resolve.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import type { InstallationLease } from "../admission/installation.js";
import type { OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { assertOfflineMaintenanceForProcessRoot } from "../admission/process-root.js";
import { createAutomaticRestoreBrowserRoots, createBrowserRoots } from "../browser-roots.js";
import { readPrivateFile } from "../configuration/credential-safe-file.js";
import { privatePathRejects } from "../private-path.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { AuthorityDatabase } from "../sqlite/authority-database.js";
import { readProbedMaintenanceFacts } from "./maintenance-facts.js";
import { PROFILE_LOG_FILES } from "../events/log-mutations.js";
import { retainedBrowserProfiles, type BrowserProfileCustody, type BrowserRegistryMembership } from "./profile-custody.js";

export interface ProfileBrowserClosure {
  workerDirectory(input: Readonly<{ profileRoot: string; slotOrdinal: number; system: BrowserSystemId }>): string;
  probeClosed(options: Readonly<{
    profiles: readonly RetainedBrowserProfile[];
    timing: Readonly<{ launchTimeoutMs: number; closeProofMs: number }>;
    clock: Clock;
    signal: AbortSignal;
    owner: RuntimeAdmission | InstallationLease;
    flatSource?: FlatProfileBrowserSource | undefined;
  }>): Promise<void>;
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
  await input.browserClosure.probeClosed({ profiles: retainedBrowserProfiles(input.admission.stateRoot, input.custody, input.config.paths.browserProfileRoot,
    { browserClosure: input.browserClosure, registry: registryMembership(input.admission) }),
    timing: { launchTimeoutMs: input.config.timeouts.sessionAcquireMs, closeProofMs: input.config.browser.closeProofMs },
    clock: input.clock, signal: input.signal, owner: input.admission });
  input.admission.assertLive();
}

export function stoppedBrowserFacts(admission: RuntimeAdmission, clock: Clock, processLockRoot?: string) {
  admission.assertLive();
  const custody = processLockRoot === undefined ? readProbedMaintenanceFacts(admission)
    : AuthorityDatabase.stopped.readStoppedBrowserInventory(admission,processLockRoot,clock);
  const settings = custody.settingsAuthority.state === "never-initialized" ? initialSettingsFileRecord().settings
    : custody.settingsAuthority.record.saved?.settings ?? custody.settingsAuthority.record.initialization.settings.settings;
  const config = resolveConfigWithProvenance(settings,{primaryDisplay:null},clock,
    {stateRoot:admission.stateRoot,artifactRoot:admission.artifactRoot}).config;
  return {custody,config};
}

export async function probeStoppedProfileBrowsersClosed(admission: RuntimeAdmission, clock: Clock, browserClosure: ProfileBrowserClosure, processLockRoot?: string): Promise<void> {
  const { custody, config } = stoppedBrowserFacts(admission, clock, processLockRoot);
  await browserClosure.probeClosed({ profiles: stoppedBrowserProfiles(admission, custody, config.paths.browserProfileRoot, { browserClosure }),
    timing: { launchTimeoutMs: config.timeouts.sessionAcquireMs, closeProofMs: config.browser.closeProofMs }, clock, signal: new AbortController().signal, owner: admission });
  admission.assertLive();
}

function inventoryBrowserRoots(admission: RuntimeAdmission) {
  return hasAutomaticRestoreCustody(admission) ? createAutomaticRestoreBrowserRoots(admission) : createBrowserRoots(admission);
}

export function registryMembership(admission: RuntimeAdmission): BrowserRegistryMembership | undefined {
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

export function stoppedBrowserProfiles(admission: RuntimeAdmission, custody: BrowserProfileCustody, savedBrowserRoot: string,
  { browserClosure, registry = registryMembership(admission) }: Readonly<{ browserClosure: Pick<ProfileBrowserClosure, "workerDirectory">; registry?: BrowserRegistryMembership }>): RetainedBrowserProfile[] {
  const profiles = retainedBrowserProfiles(admission.stateRoot, custody, savedBrowserRoot, { browserClosure, registry });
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

export async function probeRestoreProfileBrowsersClosed(admission: RuntimeAdmission, processLockRoot: string,
  restore: OfflineMaintenanceOperation, { clock, browserClosure }: Readonly<{ clock: Clock; browserClosure: ProfileBrowserClosure }>): Promise<void> {
  const owner = admission;
  admission = owner.stopped.forStoppedMaintenance(restore);
  let retain = false;
  try {
    let custody: ReturnType<typeof AuthorityDatabase.stopped.readProfileRestoreBrowserInventory>;
    try { custody = AuthorityDatabase.stopped.readProfileRestoreBrowserInventory(admission, processLockRoot, restore); }
    catch (error) {
      if (!unreadableRestoreSqlite(error)) throw error;
      await probeUnreadableRestoreBrowsersClosed(admission, processLockRoot, restore, { clock, browserClosure });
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

function restoreDirectories(admission: RuntimeAdmission) {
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
  return { inspect, children, addProfile, identities, profiles };
}

function collectWorkerSlot(profileRoot: string, path: string, { children, addProfile }: ReturnType<typeof restoreDirectories>) {
  for (const system of children(path)) {
    if (!system.isDirectory() || !BrowserSystemIdSchema.safeParse(system.name).success) throw new ProfileRestoreBrowserCustodyUnprovedError();
    addProfile(profileRoot, join(path, system.name));
  }
}

function collectCommandRoot(profileRoot: string, path: string, { children, addProfile }: ReturnType<typeof restoreDirectories>) {
  for (const child of children(path)) {
    if (!child.isDirectory() || child.name !== "sharepoint") throw new ProfileRestoreBrowserCustodyUnprovedError();
    addProfile(profileRoot, join(path, child.name));
  }
}

function collectRoot(profileRoot: string, binding: BrowserRegistryMembership, rows: BrowserRegistryMembership["roots"], directories: ReturnType<typeof restoreDirectories>) {
  for (const entry of directories.children(profileRoot)) {
    if (!entry.isDirectory()) throw new ProfileRestoreBrowserCustodyUnprovedError();
    const name = entry.name, path = join(profileRoot, name);
    if (/^w[1-9]\d*$/u.test(name)) collectWorkerSlot(profileRoot, path, directories);
    else if (name === "commands") {
      const command = rows.filter(row => row.owner.kind === "command" && join(binding.machineRoot, row.profileRoot) === profileRoot
        && join(binding.machineRoot, row.directory) === join(path, "sharepoint"));
      if (command.length !== 1) throw new ProfileRestoreBrowserCustodyUnprovedError();
      collectCommandRoot(profileRoot, path, directories);
    } else if (rows.some(row => (row.owner.kind === "signup" || row.owner.kind === "workflow-host") && join(binding.machineRoot, row.profileRoot) === profileRoot
      && join(binding.machineRoot, row.directory) === path)) directories.addProfile(profileRoot, path);
    else throw new ProfileRestoreBrowserCustodyUnprovedError();
  }
}

export function restoreBrowserCensus(admission: RuntimeAdmission, scope: "browser-roots" | "profile-root", binding = captureBrowserMembership(admission)) {
  const rows = binding.roots.filter(row => row.profileId === binding.profileId);
  const roots = [...new Set([join(admission.stateRoot, "browsers"), ...rows.map(row => join(binding.machineRoot, row.profileRoot))])];
  const directories = restoreDirectories(admission);
  const { children, inspect, profiles, identities } = directories;
  if (scope === "profile-root") {
    for (const entry of children(admission.stateRoot)) {
      if (entry.isFile() && ["state.db", "state.db-wal", "state.db-shm", "state.db-journal", ...PROFILE_LOG_FILES].includes(entry.name)) continue;
      if (!entry.isDirectory() || !["browsers", "credentials", "backups", "artifacts", "logs", "scratch", "files"].includes(entry.name)) throw new ProfileRestoreBrowserCustodyUnprovedError();
    }
  } else inspect(admission.stateRoot);
  for (const profileRoot of roots) {
    if (lstatSync(profileRoot, { throwIfNoEntry: false }) !== undefined) collectRoot(profileRoot, binding, rows, directories);
  }
  if (rows.length !== profiles.length || rows.some(row => !profiles.some(profile => profile.profileDirectory === join(binding.machineRoot, row.directory)))) throw new ProfileRestoreBrowserCustodyUnprovedError();
  return { identities, profiles, membership: rows.map(({ launch: _launch, native: _native, ...row }) => row) };
}

export function restoreBrowserMembershipDigest(admission: RuntimeAdmission): string {
  return createHash("sha256").update(canonicalJsonStringify(restoreBrowserCensus(admission, "browser-roots").membership)).digest("hex");
}

export async function probeAutomaticRestoreBrowsersClosed(admission: RuntimeAdmission, processLockRoot: string,
  restore: OfflineMaintenanceOperation, { clock, browserClosure }: Readonly<{ clock: Clock; browserClosure: ProfileBrowserClosure }>): Promise<void> {
  await probeUnreadableRestoreBrowsersClosed(admission, processLockRoot, restore, { clock, browserClosure, scope: "browser-roots" });
  recordPredecessorBrowserClosure(admission, () => restoreBrowserMembershipDigest(admission));
}

async function probeUnreadableRestoreBrowsersClosed(admission: RuntimeAdmission, processLockRoot: string,
  restore: OfflineMaintenanceOperation, { clock, browserClosure, scope = "profile-root" }: Readonly<{
    clock: Clock; browserClosure: ProfileBrowserClosure; scope?: "profile-root" | "browser-roots" }>): Promise<void> {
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
    await browserClosure.probeClosed({ profiles: census.profiles, timing: { launchTimeoutMs: 5_000, closeProofMs: 3_000 },
      clock, signal: new AbortController().signal, owner: admission });
    assertHeld();
    if (JSON.stringify(restoreBrowserCensus(admission, scope)) !== JSON.stringify(census)) throw new ProfileRestoreBrowserCustodyUnprovedError();
  } catch (error) {
    if (error instanceof AuthoritySourceClosureUnprovedError) throw retainAuthoritySourceClosure([error], { admission: { admission, operation }, restore });
    primary = { error };
  }
  if (primary !== undefined) throw primary.error;
}
