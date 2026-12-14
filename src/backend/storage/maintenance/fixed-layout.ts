import { bindLayoutDatabase, layoutWitnessRewrites } from "./fixed-layout-witness.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { deepFreeze } from "../../../rules/validation/immutability.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { offlineMaintenanceWorkspace, type OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { noSymlinkAncestry, readPrivateFile, type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { createPrivateDirectory, fsyncPath, privatePathRejects, replacePrivateFile, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../source-closure.js";
import { assertCanonicalProfileBinding } from "../sqlite/profile-local-databases.js";
import { file, hash, profileAuthorityFileWitnesses } from "./existing-data-backup-files.js";
import { proveProfileRootsUnused } from "./process-closure.js";
import { FixedLayoutIntentSchema, FixedLayoutActivationSchema, type FixedLayoutActivation, type FixedLayoutIntent, fixedLayoutEntries, assertFixedLayoutEntries, fixedLayoutTransition } from "./fixed-layout-plan.js";

export * from "./fixed-layout-plan.js";

export class FixedLayoutRefusedError extends Error {
  readonly code = "STORAGE_FIXED_LAYOUT_REFUSED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_FIXED_LAYOUT_REFUSED.text, { cause }); this.name = "FixedLayoutRefusedError"; }
}

function validateStage(intent: FixedLayoutIntent | undefined, staged: FixedLayoutIntent | undefined, stageName: string | undefined, published: boolean) {
  if (intent === undefined || staged !== undefined && (stageName !== `.fixed-layout-${staged.operationId}-${staged.phase}.stage`
    || canonicalJsonStringify({ ...staged, phase: intent.phase }) !== canonicalJsonStringify(intent)
    || fixedLayoutTransition(!published ? "absent" : intent.phase, staged.phase) !== "advance")) throw new Error("fixed-layout-journal-stage-changed");
  return intent;
}

export function readFixedLayoutIntent(workspace: string): FixedLayoutIntent | undefined {
  const path = join(workspace, ".tracker", "fixed-layout.json"), ancestry = new Map<string, DirectoryIdentity>();
  if (!noSymlinkAncestry(dirname(path), ancestry)) return undefined;
  const document = readPrivateFile(path, { label: "lock", maxBytes: 16 * 1024 * 1024 });
  if (!noSymlinkAncestry(dirname(path), ancestry)) throw new Error("fixed-layout-journal-ancestry-changed");
  const parse = (bytes: Uint8Array) => FixedLayoutIntentSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  const stages = readdirSync(dirname(path)).filter(name => name.startsWith(".fixed-layout-"));
  if (stages.length > 1) throw new Error("fixed-layout-journal-stages-unknown");
  const stageName = stages[0], stage = stageName === undefined ? undefined : readPrivateFile(join(dirname(path), stageName), { label: "lock", maxBytes: 16 * 1024 * 1024 });
  if (document === undefined && stage === undefined) return undefined;
  const staged = stage === undefined ? undefined : parse(stage.bytes);
  const intent = validateStage(document === undefined ? staged : parse(document.bytes), staged, stageName, document !== undefined);
  if (intent.targetWorkspace !== workspace || intent.targetWorkspace === intent.sourceWorkspace) throw new Error("fixed-layout-workspace-mismatch");
  if (!noSymlinkAncestry(dirname(path), ancestry)) throw new Error("fixed-layout-journal-ancestry-changed");
  return deepFreeze(intent);
}

export function createFixedLayoutDirectory(workspace: string): void {
  if (!isAbsolute(workspace) || resolve(workspace) !== workspace || dirname(workspace) === workspace) throw new Error("fixed-layout-directory-invalid");
  if (lstatSync(dirname(workspace), { throwIfNoEntry: false }) === undefined) createFixedLayoutDirectory(dirname(workspace));
  const ancestry = new Map<string, DirectoryIdentity>();
  if (!noSymlinkAncestry(dirname(workspace), ancestry)) throw new Error("fixed-layout-parent-missing");
  if (lstatSync(workspace, { throwIfNoEntry: false }) === undefined) {
    createPrivateDirectory(workspace, { mode: 0o700 }); fsyncPath(dirname(workspace));
  }
  const directory = lstatSync(workspace, { bigint: true });
  if (!directory.isDirectory() || privatePathRejects(workspace, directory, "directory-0700")
    || !noSymlinkAncestry(workspace, ancestry)) throw new Error("fixed-layout-directory-unsafe");
}

function assertPublication(intent: FixedLayoutIntent, directory: string) {
  const previous = readFixedLayoutIntent(intent.targetWorkspace);
  if (previous === undefined && readdirSync(directory).length !== 0) throw new Error("fixed-layout-target-not-empty");
  if (previous !== undefined && canonicalJsonStringify({ ...previous, phase: intent.phase }) !== canonicalJsonStringify(intent)
    || fixedLayoutTransition(previous?.phase ?? "absent", intent.phase) === "refused") throw new Error("fixed-layout-journal-changed");
  return previous;
}

export function publishFixedLayoutIntent(operation: OfflineMaintenanceOperation, input: FixedLayoutIntent): FixedLayoutIntent {
  const intent = FixedLayoutIntentSchema.parse(input), workspace = offlineMaintenanceWorkspace(operation);
  if (workspace !== intent.sourceWorkspace && workspace !== intent.targetWorkspace) throw new Error("fixed-layout-operation-foreign");
  operation.assertHeld();
  assertMaintenanceCustodyAvailable("layout-migration");
  createFixedLayoutDirectory(intent.targetWorkspace);
  const directory = join(intent.targetWorkspace, ".tracker"); createFixedLayoutDirectory(directory);
  const path = join(directory, "fixed-layout.json"), stage = join(directory, `.fixed-layout-${intent.operationId}-${intent.phase}.stage`);
  const previous = assertPublication(intent, directory);
  const content = Buffer.from(`${JSON.stringify(intent)}\n`);
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined && previous?.phase === intent.phase) return previous;
  operation.assertHeld();
  if (lstatSync(stage, { throwIfNoEntry: false }) === undefined) writePrivateStage(stage, content);
  else if (hash(file(stage, "managed data").bytes) !== hash(content)) throw new Error("fixed-layout-journal-stage-changed");
  operation.assertHeld(); replacePrivateFile(stage, path); fsyncPath(directory);
  return readFixedLayoutIntent(intent.targetWorkspace) ?? (() => { throw new Error("fixed-layout-journal-missing"); })();
}

export function fixedLayoutBindingEntries(intent: FixedLayoutIntent) {
  return intent.bindings.map(binding => {
    const tree = binding.role === "state" || binding.role === "artifact" ? "data" : "control";
    const path = binding.role === "state" ? ".runtime-owner.json" : binding.role === "artifact" ? "artifacts/.runtime-owner.json"
      : binding.role === "installation" ? "installation.json" : "locator.json";
    const entry = intent[tree].find(entry => entry.path === path);
    if (entry?.kind !== "file") throw new Error("fixed-layout-binding-unbound");
    return { ...binding, tree, path, before: entry.digest, after: hash(Buffer.from(binding.content)) };
  });
}

export function fixedLayoutSourceFence(intent: FixedLayoutIntent): string {
  return `${JSON.stringify({ schemaVersion: 1, operationId: intent.operationId, installationId: intent.installationId, targetWorkspace: intent.targetWorkspace })}\n`;
}

export function assertFixedLayoutSourceFence(intent: FixedLayoutIntent): void {
  const root = join(intent.sourceWorkspace, rebuildRuntimeIsolation.stateRoot), entries = fixedLayoutEntries(root);
  const fence = entries.find(row => row.path === ".runtime-source-fence.json");
  if (entries.length !== 2 || entries[0]?.kind !== "directory" || entries[0].path !== ""
    || fence?.kind !== "file" || fence.digest !== hash(Buffer.from(fixedLayoutSourceFence(intent)))
    || (fence.mode & 0o7777) !== 0o600) throw new Error("fixed-layout-source-fence-changed");
}

function checkMovePrefix(intent: FixedLayoutIntent, completed: boolean) {
  const sourceData = join(intent.sourceWorkspace, rebuildRuntimeIsolation.stateRoot), targetData = join(intent.targetWorkspace, rebuildRuntimeIsolation.stateRoot);
  const sourceControl = join(intent.sourceWorkspace, ".tracker", "control"), targetControl = join(intent.targetWorkspace, ".tracker", "control");
  const movedData = lstatSync(targetData, { throwIfNoEntry: false }) !== undefined;
  const movedControl = lstatSync(targetControl, { throwIfNoEntry: false }) !== undefined;
  if (movedControl && !movedData || completed && (!movedData || !movedControl)) throw new Error("fixed-layout-move-prefix-invalid");
  if (movedData) {
    if (lstatSync(sourceData, { throwIfNoEntry: false }) !== undefined) {
      if (movedControl || completed || fixedLayoutEntries(sourceData).length !== 1) assertFixedLayoutSourceFence(intent);
    }
    else if (movedControl || completed) throw new Error("fixed-layout-source-fence-missing");
  }
  if (movedControl && lstatSync(sourceControl, { throwIfNoEntry: false }) !== undefined) throw new Error("fixed-layout-control-duplicated");
  return { sourceData, targetData, sourceControl, targetControl, movedData, movedControl };
}

export function assertFixedLayoutMove(intent: FixedLayoutIntent, completed = false): void {
  const { sourceData, targetData, sourceControl, targetControl, movedData, movedControl } = checkMovePrefix(intent, completed);
  const bindings = fixedLayoutBindingEntries(intent);
  for (const [tree, root, moved] of [["data", movedData ? targetData : sourceData, movedData], ["control", movedControl ? targetControl : sourceControl, movedControl]] as const) {
    const entries = fixedLayoutEntries(root).filter(entry => {
      const binding = moved ? bindings.find(binding => binding.tree === tree && entry.path === join(dirname(binding.path), `.fixed-layout-${intent.operationId}.stage`)) : undefined;
      if (binding === undefined) return true;
      if (entry.kind !== "file" || entry.digest !== binding.after || (entry.mode & 0o7777) !== 0o600) throw new Error("fixed-layout-binding-stage-changed");
      return false;
    });
    assertFixedLayoutEntries(intent[tree], entries, moved ? bindings.filter(row => row.tree === tree) : [], completed);
  }
  readFixedLayoutIntent(intent.targetWorkspace);
  const allowed = new Set(["fixed-layout.json", `.fixed-layout-${intent.operationId}-moving.stage`, `.fixed-layout-${intent.operationId}-configuring.stage`, ...(movedData ? ["data"] : []), ...(movedControl ? ["control"] : [])]);
  if (readdirSync(join(intent.targetWorkspace, ".tracker")).some(name => !allowed.has(name))) throw new Error("fixed-layout-target-membership-unknown");
}

export function assertFixedLayoutConfiguring(intent: FixedLayoutIntent): void {
  assertFixedLayoutSourceFence(intent);
  if (lstatSync(join(intent.sourceWorkspace, ".tracker", "control"), { throwIfNoEntry: false }) !== undefined) throw new Error("fixed-layout-control-duplicated");
  const mutable = new Set(intent.profiles.flatMap(profile => {
    const path = `profiles/${profile.profileId}/state.db`; return [path, `${path}-wal`, `${path}-shm`];
  }));
  const target = join(intent.targetWorkspace, ".tracker"), data = fixedLayoutEntries(join(target, "data"));
  for (const profile of intent.profiles) {
    const path = `profiles/${profile.profileId}/state.db`, before = intent.data.find(row => row.path === path), after = data.find(row => row.path === path);
    if (before?.kind !== "file" || after?.kind !== "file" || after.device !== before.device || after.inode !== before.inode || after.mode !== before.mode) throw new Error("fixed-layout-person-file-changed");
  }
  const bindings = [...fixedLayoutBindingEntries(intent), ...intent.profiles.flatMap(plan => layoutWitnessRewrites(intent, plan))];
  assertFixedLayoutEntries(intent.data.filter(row => !mutable.has(row.path)), data.filter(row => !mutable.has(row.path)), bindings.filter(row => row.tree === "data"), true);
  assertFixedLayoutEntries(intent.control, fixedLayoutEntries(join(target, "control")), bindings.filter(row => row.tree === "control"), true);
  readFixedLayoutIntent(intent.targetWorkspace);
  if (readdirSync(target).some(name => !["data", "control", "fixed-layout.json", `.fixed-layout-${intent.operationId}-configuring.stage`, `.fixed-layout-${intent.operationId}-complete.stage`].includes(name))) throw new Error("fixed-layout-target-membership-unknown");
}

const FixedLayoutProfileClaimSchema = z.strictObject({ operationId: z.uuid(), profileId: z.uuid() });
export type FixedLayoutProfileClaim = z.infer<typeof FixedLayoutProfileClaimSchema>;
type FixedLayoutProfileSource = Readonly<{ machine: RuntimeAdmission; operation: OfflineMaintenanceOperation;
  stateRoot: string; artifactRoot: string; binding: Readonly<{ installationId: string; profileId: string }>;
  activation: FixedLayoutActivation; assertHeld(): void }>;
const layoutProfiles = new WeakMap<FixedLayoutProfileClaim, FixedLayoutProfileSource>();

export function requireFixedLayoutProfileClaim(claim: FixedLayoutProfileClaim, machine?: RuntimeAdmission): FixedLayoutProfileSource {
  const source = layoutProfiles.get(claim);
  if (source === undefined || machine !== undefined && source.machine !== machine) throw new Error("fixed-layout-claim-unissued");
  source.assertHeld(); return source;
}

function issueFixedLayoutProfile(machine: RuntimeAdmission, operation: OfflineMaintenanceOperation,
  activation: FixedLayoutActivation): FixedLayoutProfileClaim {
  machine.checks.assertExclusive(); machine.machine.assertOfflineMaintenance(operation);
  const context = machine.readInstallationContext();
  if (context === undefined) throw new Error("fixed-layout-installation-required");
  const registry = machine.readProfileRegistry();
  if (!machine.machine.readStartupProfileIds().includes(activation.profileId)) throw new Error("fixed-layout-registered-person-required");
  const stateRoot = join(machine.stateRoot, "profiles", activation.profileId), artifactRoot = join(stateRoot, "artifacts");
  const binding = { installationId: machine.locator.installationId, profileId: activation.profileId };
  const plan = deepFreeze(FixedLayoutActivationSchema.parse(activation));
  if (plan.authorityPath !== join(stateRoot, "state.db") || plan.snapshot.config.paths.stateRoot !== stateRoot
      || plan.snapshot.config.paths.artifactRoot !== artifactRoot || plan.snapshot.config.paths.browserProfileRoot !== join(stateRoot, "browsers")) throw new Error("fixed-layout-config-path-mismatch");
  const journal = readFixedLayoutIntent(context.workspace);
  if (journal?.phase !== "configuring") throw new Error("fixed-layout-publication-required");
  const journalIdentity = canonicalJsonStringify(journal);
  assertCanonicalProfileBinding(plan.authorityPath, binding);
  const assertDatabase = bindLayoutDatabase(plan.authorityPath);
  const ancestry = new Map<string, DirectoryIdentity>();
  const assertHeld = () => {
    machine.checks.assertExclusive(); machine.machine.assertOfflineMaintenance(operation);
    const current = readFixedLayoutIntent(context.workspace);
    if (current?.phase !== "configuring" || canonicalJsonStringify(current) !== journalIdentity || current.installationId !== binding.installationId
      || canonicalJsonStringify(current.profiles.find(profile => profile.profileId === binding.profileId)) !== canonicalJsonStringify(plan)
      || canonicalJsonStringify(machine.readProfileRegistry()) !== canonicalJsonStringify(registry)
      || !noSymlinkAncestry(stateRoot, ancestry) || !noSymlinkAncestry(artifactRoot, ancestry)) throw new Error("fixed-layout-claim-changed");
    assertDatabase();
  };
  assertHeld(); proveProfileRootsUnused([stateRoot]); assertHeld();
  const claim = Object.freeze(FixedLayoutProfileClaimSchema.parse({ operationId: operation.operationId, profileId: binding.profileId }));
  layoutProfiles.set(claim, Object.freeze({ machine, operation, stateRoot, artifactRoot, binding: Object.freeze(binding), activation: plan, assertHeld }));
  return claim;
}

function checkActivationBackup(backup: Awaited<ReturnType<typeof import("../sqlite/backup-service.js").verifyBackupManifestAtPath>>, plan: FixedLayoutActivation) {
  if (backup.manifest.sha256 !== plan.backupSha256 || backup.manifest.authorityGeneration !== plan.preAuthorityGeneration
    || backup.manifest.authorityContentFingerprint !== plan.preAuthorityContentFingerprint) throw new Error("fixed-layout-backup-changed");
}

export async function activateFixedLayoutProfiles(machine: RuntimeAdmission): Promise<void> {
  machine.checks.assertExclusive();
  assertMaintenanceCustodyAvailable("layout-migration");
  const context = machine.readInstallationContext(), operation = machine.machine.maintenanceOperation();
  if (context === undefined) throw new Error("fixed-layout-installation-required");
  const intent = readFixedLayoutIntent(context.workspace), profiles = machine.machine.readStartupProfileIds();
  if (intent?.phase !== "configuring" || intent.installationId !== machine.locator.installationId
    || intent.profiles.length !== profiles.length || profiles.some(profileId => !intent.profiles.some(plan => plan.profileId === profileId))) throw new Error("fixed-layout-profile-membership-mismatch");
  const { RuntimeAdmission } = await import("../admission/admission.js");
  const { AuthorityDatabase } = await import("../sqlite/authority-database.js");
  const { verifyBackupManifestAtPath } = await import("../sqlite/backup-service.js");
  const completed = new Map<string, ReturnType<typeof profileAuthorityFileWitnesses>>();
  for (const plan of intent.profiles) {
    machine.machine.assertOfflineMaintenance(operation); assertFixedLayoutConfiguring(intent);
    const admission = RuntimeAdmission.issue.forFixedLayoutProfile(machine, issueFixedLayoutProfile(machine, operation, plan));
    let retain = false;
    try {
      const manifestPath = join(admission.stateRoot, "backups", "authority", `${plan.backupFileName}.manifest.json`);
      if (hash(file(manifestPath, "managed data").bytes) !== plan.backupManifestSha256) throw new Error("fixed-layout-backup-manifest-changed");
      const backup = await verifyBackupManifestAtPath(admission, manifestPath);
      checkActivationBackup(backup, plan);
      AuthorityDatabase.stopped.publishFixedLayoutActivation(admission);
      assertFixedLayoutConfiguring(intent); proveProfileRootsUnused([admission.stateRoot]);
      completed.set(admission.stateRoot, profileAuthorityFileWitnesses(admission.stateRoot));
    } catch (error) {
      retain = hasUnprovedSourceClosure(error);
      if (retain) { machine.retainSourceClosure(error); throw retainAuthoritySourceClosure([error], { admission, restore: operation }); }
      throw error;
    } finally { if (!retain) admission.release(); }
  }
  machine.machine.assertOfflineMaintenance(operation); assertFixedLayoutConfiguring(intent);
  proveProfileRootsUnused([machine.stateRoot]);
  for (const [root, files] of completed) if (canonicalJsonStringify(profileAuthorityFileWitnesses(root)) !== canonicalJsonStringify(files)) throw new Error("fixed-layout-completed-person-changed");
  publishFixedLayoutIntent(operation, { ...intent, phase: "complete" });
}
