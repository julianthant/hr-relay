import { profileBrowserClosure } from "../../runtime/browser/profile-browser-closure.js";
import { inspectStoppedCanonicalConversion } from "../../storage/configuration/canonical-credential-store.js";
import { prepareStoppedCredentialConversion, releaseStoppedCredentialConversion, type StoppedCredentialCopyInspection } from "../../storage/configuration/credential-conversion.js";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../../storage/source-closure.js";
import { planStoppedBrowserRoots } from "../../storage/browser-roots.js";
import { AuthoritySourceClosureUnprovedError, retainAuthoritySourceClosure } from "../../storage/source-closure.js";
import { inventoryFileIdentity, enumerateProfileCredentialMembership } from "../../storage/maintenance/profile-inventory.js";
import { assertRetainedProfileBrowserRoot, assertCredentialCopyResourcesClosed } from "../../storage/maintenance/profile-custody.js";
import { migrationTableNames } from "../../storage/sqlite/migrations.js";
import { PROFILE_LOG_FILES } from "../../storage/events/log-mutations.js";
import { initialSettingsFileRecord } from "../../../models/config/settings.js";
import type { HostConfigFacts } from "../../../models/config/host-display.js";
import { resolveConfigWithProvenance } from "../config/resolve.js";
import { lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { countProfileCredentialLoginRows } from "../../profiles/credential-inventory.js";
import { verifiedBackupFiles, verifiedBackupLogs, verifyBackupManifestAtPath, verifyStoppedBackupManifestAtPath } from "../../storage/sqlite/backup-service.js";
import { withAuthorityDatabaseReadOnly, withReadonlyAuthoritySnapshot } from "../../storage/sqlite/readonly-authority-snapshot.js";
import { requireStoppedControlProfileInventory, type StoppedControlProfileInventory } from "../../storage/admission/installation.js";
import { RuntimeAdmission } from "../../storage/admission/admission.js";
import { requireRuntimeAdmission } from "../../storage/admission/admission-identity.js";
import type { Clock } from "../../../rules/time/clock.js";
import { AuthorityDatabase } from "../../storage/sqlite/authority-database.js";

import { credentialSearchBytes, containsCredentialValue, inspectCredentialDocument, scanProfileCredentialCopy } from "./credential-copy-scan.js";

export function assertProfileBrowserRoot(admissionInput: RuntimeAdmission, path: string): void {
  const admission = requireRuntimeAdmission(admissionInput);
  admission.assertProfileRuntime();
  assertRetainedProfileBrowserRoot(admission, path);
}


export { composeProfileClosureInventory } from "./profile-closure.js";
export { scanProfileCredentialCopy } from "./credential-copy-scan.js";

type BackupCredentialScans = Map<string, Readonly<{ identity: string; digest: string; containsSecret: boolean }>>;

type ScanFields = Readonly<{ capturedSecrets: readonly string[]; containsKey(value: unknown): boolean }>;

function rowContainsCredential(row: Record<string, unknown>, fields: ScanFields, bytes: readonly Buffer[]) {
  for (const [column, value] of Object.entries(row)) {
    if (fields.containsKey(value)) return true;
    if (containsCredentialValue(typeof value === "string" && column.endsWith("_json") ? JSON.parse(value) : value, fields.capturedSecrets)) return true;
    if (value instanceof Uint8Array && bytes.some(secret => secret.length > 0 && Buffer.from(value).includes(secret))) return true;
  }
  return false;
}

function scanRows(fields: ScanFields, tables: readonly string[]) {
  return (database: Parameters<Parameters<typeof withReadonlyAuthoritySnapshot<boolean>>[1]>[0]) => {
    const bytes = credentialSearchBytes(fields.capturedSecrets);
    for (const table of tables) for (const row of database.prepare(`SELECT * FROM ${table}`).iterate()) {
      if (rowContainsCredential(row, fields, bytes)) return true;
    }
    return false;
  };
}


type Membership = ReturnType<typeof enumerateProfileCredentialMembership>;
type Backups = readonly Awaited<ReturnType<typeof verifyBackupManifestAtPath>>[];
type Inspection = {
  admission: RuntimeAdmission; before: Membership; backups: Backups; fields: StoppedCredentialCopyInspection;
  claim: StoppedControlProfileInventory; backupScans: BackupCredentialScans;
};

function assessProfileCredentialCopies(input: Inspection) {
  const { admission, before, backups, claim } = input;
  const root = admission.stateRoot, backupPlaintext: string[] = [], unknownFormats = [...before.unsupported];
  const issued = requireStoppedControlProfileInventory(claim);
  if (issued.binding.profileId !== admission.profileBinding.profileId || issued.stateRoot !== root) throw new Error("profile-control-upgrade-inventory-owner-mismatch");
  const pairedLogs = new Map(backups.flatMap(verifiedBackupLogs).map(log => [log.path, log]));
  const context = { ...input, root, pairedLogs, backupPlaintext, unknownFormats };
  for (const path of [...before.copies, ...before.backupPaths]) assessCopy(path, context);
  return { backupPlaintext, unknownFormats };
}

type CopyContext = Inspection & {
  root: string; pairedLogs: Map<string, ReturnType<typeof verifiedBackupLogs>[number]>;
  backupPlaintext: string[]; unknownFormats: string[];
};

function scanCopy(path: string, { before, backups, fields, pairedLogs, backupScans }: CopyContext) {
  const backup = backups.find(value => value.backupPath === path);
  const pairedLog = pairedLogs.get(path);
  const digest = backup?.manifest.sha256 ?? pairedLog?.digest.sha256;
  const identity = canonicalJsonStringify(inventoryFileIdentity(path)), kept = digest === undefined ? undefined : backupScans.get(path);
  const reused = kept?.identity === identity ? kept : undefined;
  const scanned = reused ?? scanProfileCredentialCopy(path, fields.capturedSecrets, fields);
  const suspect = before.suspects.find(value => value.path === path);
  if (digest !== undefined && scanned.digest !== digest) throw new Error("profile-inventory-backup-changed");
  if (suspect !== undefined && scanned.digest !== suspect.sha256) throw new Error("profile-inventory-suspect-changed");
  return { backup, pairedLog, digest, identity, reused, scanned, suspect };
}

function assessCopy(path: string, context: CopyContext) {
  const { root, fields, unknownFormats, backupPlaintext, backupScans } = context;
  const copy = scanCopy(path, context);
  const { digest, identity, scanned, suspect } = copy;
  const retainedEngine = path === join(root, "credentials", "duo-webauthn.json");
  const scan = { ...scanned, retainedEngine };
  if (digest === undefined && suspect === undefined && basename(path) !== "Login Data" && !context.before.unsupported.includes(path)) {
    try { inspectCredentialDocument(path, root, fields, scan); }
    catch (error) {
      if (error instanceof AuthoritySourceClosureUnprovedError) throw error;
      unknownFormats.push(path);
    }
  }
  const containsSecret = inspectDatabaseCopy(path, context, copy, scan.containsSecret);
  if (digest !== undefined) backupScans.set(path, { identity, digest: scanned.digest, containsSecret });
  if (containsSecret) backupPlaintext.push(path);
  if (!fields.capturedSecretsComplete && !retainedEngine) unknownFormats.push(path);
}

function inspectAuthorityCopy(path: string, { admission, fields }: Pick<CopyContext, "admission" | "fields">,
  { backup, suspect }: Pick<ReturnType<typeof scanCopy>, "backup" | "suspect">, containsSecret: boolean) {
  const digest = backup?.manifest.sha256 ?? suspect?.sha256;
  if (digest === undefined) throw new Error("profile-inventory-copy-custody-unproved");
  const copyAdmission = admission.copies.verifiedReadOnlyCopy(path, digest);
  try {
    const schemaVersion = backup?.manifest.schemaVersion ?? AuthorityDatabase.stopped.inspectExistingReadOnly(copyAdmission, path).schemaVersion;
    containsSecret ||= withAuthorityDatabaseReadOnly(copyAdmission, path, scanRows(fields, migrationTableNames(schemaVersion)));
  } finally { copyAdmission.release(); }
  return containsSecret;
}

function inspectDatabaseCopy(path: string, { admission, fields }: CopyContext,
  { backup, reused, suspect, pairedLog, identity }: ReturnType<typeof scanCopy>, containsSecret: boolean) {
  if (backup !== undefined && reused === undefined || suspect !== undefined && !suspect.companion) {
    containsSecret = inspectAuthorityCopy(path, { admission, fields }, { backup, suspect }, containsSecret);
  }
  if (pairedLog !== undefined && reused === undefined) {
    containsSecret ||= withReadonlyAuthoritySnapshot(path, scanRows(fields, [pairedLog.table]));
    if (canonicalJsonStringify(inventoryFileIdentity(path)) !== identity) throw new Error("profile-inventory-backup-changed");
  }
  return containsSecret;
}

type ControlInput = Readonly<{ claim: StoppedControlProfileInventory; hostFacts: HostConfigFacts; clock: Clock }>;
type ControlSource = ReturnType<RuntimeAdmission["stopped"]["readStoppedControlCredentialInventorySource"]>;

function inspectMembership(input: ControlInput, admission: RuntimeAdmission, source: ControlSource) {
  source.revalidateSource();
  const plan = source.pendingPlan();
  if (plan !== undefined) inspectStoppedCanonicalConversion(admission, input.claim, plan);
  const stages = plan === undefined ? [] : ["protected", "chatgpt"].map(kind => join(admission.stateRoot, "credentials", `.${source.binding.profileId}.${plan.operation.operationId}.${kind}.canonical.tmp`));
  const facts = AuthorityDatabase.stopped.readProfileMaintenanceInventory(admission);
  assertCredentialCopyResourcesClosed(facts);
  const settings = facts.settingsAuthority.state === "never-initialized" ? initialSettingsFileRecord().settings
    : facts.settingsAuthority.record.saved?.settings ?? facts.settingsAuthority.record.initialization.settings.settings;
  const config = resolveConfigWithProvenance(settings, input.hostFacts, input.clock,
    { stateRoot: admission.stateRoot, artifactRoot: admission.artifactRoot }).config;
  const browserPlan = source.browserPlan() ?? planStoppedBrowserRoots(admission, input.claim, { nextGeneration: 1, nextHandle: 1, clock: input.clock });
  if (browserPlan.roots.some(row => row.profileId === source.binding.profileId && (row.launch.state !== "closed" || row.native?.phase !== "observed"))) throw new Error("profile-control-upgrade-browser-closure-unproved");
  const membership = enumerateProfileCredentialMembership(admission, facts, config.paths.browserProfileRoot, {
    workerDirectory: directory => profileBrowserClosure.workerDirectory(directory),
    ownedCredentialStages: stages,
  });
  const backups = membership.manifests.map(path => verifyStoppedBackupManifestAtPath(admission, path));
  const expectedBackupFiles = new Set(backups.flatMap(verifiedBackupFiles));
  if (membership.backupPaths.length !== expectedBackupFiles.size || membership.backupPaths.some(path => !expectedBackupFiles.has(path))) throw new Error("credential-maintenance-backup-membership-unproved");
  const currentRecord = join(admission.stateRoot, "credentials", "chatgpt-account.json");
  return { membership, backups, currentRecord, stages };
}

function inspectLiveFiles(admission: RuntimeAdmission, copies: StoppedCredentialCopyInspection) {
  for (const name of ["state.db", "state.db-wal", "state.db-shm", ...PROFILE_LOG_FILES]) {
    const path = join(admission.stateRoot, name);
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined && scanProfileCredentialCopy(path, copies.capturedSecrets, copies).containsSecret) throw new Error("credential-maintenance-live-authority-copy-present");
  }
  for (const [name, table] of [["timeline.db", "timeline_events"], ["dashboard.db", "debug_events"]] as const) {
    const path = join(admission.stateRoot, name);
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined && withReadonlyAuthoritySnapshot(path, scanRows(copies, [table]))) {
      throw new Error("credential-maintenance-live-authority-copy-present");
    }
  }
}

function verifyCopies(context: ReturnType<typeof inspectMembership>, input: ControlInput, admission: RuntimeAdmission,
  inspection: Pick<Inspection, "fields" | "backupScans">) {
  const { membership, backups, currentRecord } = context;
  const assessment = assessProfileCredentialCopies({ admission, before: { ...membership, copies: membership.copies.filter(path => path !== currentRecord) },
    backups, ...inspection, claim: input.claim });
  if (assessment.backupPlaintext.length !== 0 || assessment.unknownFormats.length !== 0) throw new Error("credential-maintenance-copy-capture-incomplete");
  const login = countProfileCredentialLoginRows(membership.loginDataPaths);
  if (login === "unreadable" || typeof login === "number" && login > 0) throw new Error("credential-maintenance-login-copy-present");
}

export function composeStoppedControlCredentialInventory(input: ControlInput) {
  const admission = RuntimeAdmission.issue.forStoppedControlInventory(input.claim);
  try {
    const source = admission.stopped.readStoppedControlCredentialInventorySource(input.claim);
    const assess = (copies: StoppedCredentialCopyInspection) => {
      const backupScans: BackupCredentialScans = new Map();
      const observe = () => {
        const context = inspectMembership(input, admission, source);
        const { membership, currentRecord, stages } = context;
        verifyCopies(context, input, admission, { fields: copies, backupScans });
        const database = join(admission.stateRoot, "state.db");
        inspectLiveFiles(admission, copies);
        withAuthorityDatabaseReadOnly(admission, database, db => {
          for (const table of migrationTableNames(source.schemaVersion)) for (const row of db.prepare(`SELECT * FROM ${table}`).iterate()) {
            if (containsCredentialValue(row, copies.capturedSecrets) || copies.containsKey(row)) throw new Error("credential-maintenance-live-authority-copy-present");
          }
        });
        source.revalidateSource();
        const credentials = join(admission.stateRoot, "credentials"), protectedPath = join(credentials, "protected.json");
        return canonicalJsonStringify({ ...membership,
          copies: membership.copies.filter(path => path !== currentRecord),
          identities: membership.identities.filter(entry => entry.path !== currentRecord && entry.path !== protectedPath && !stages.includes(entry.path)).map(entry =>
            entry.path === credentials ? { path: entry.path, directory: entry.directory, device: entry.device, inode: entry.inode, mode: entry.mode } : entry),
          binding: source.binding });
      };
      const before = observe();
      const revalidate = () => { if (observe() !== before) throw new Error("credential-maintenance-inventory-changed"); };
      return { revalidateBeforeKeyIntent: revalidate, revalidate: () => { revalidate(); return revalidate; } };
    };
    const proof = prepareStoppedCredentialConversion(admission, input.claim, assess);
    return Object.freeze({ proof, dispose() {
      try { releaseStoppedCredentialConversion(proof); admission.release(); }
      catch (error) { throw retainAuthoritySourceClosure([error], { admission: { admission, proof } }); }
    } });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) { admission.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission }); throw error; }
    try { admission.release(); }
    catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission }); }
    throw error;
  }
}
