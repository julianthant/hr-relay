import { LOCAL_OPERATOR_ACTOR_ID } from "../../../rules/identity/ids.js";
import type { SettingsFileRecord } from "../../../models/config/settings.js";
import { resolveConfigWithProvenance } from "../../app/config/resolve.js";
import { publishLayoutStage } from "../layout-stage.js";
import type { storeOwner } from "../admission/stopped-store-witness.js";
import type { LayoutFiles } from "./layout-files.js";
import { assertMovingWitnesses, layoutWitnessRewrites } from "./fixed-layout-witness.js";
import { assertMaintenanceCustodyAvailable } from "./custody-availability.js";
import { lstatSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { canonicalJsonStringify } from "../../../rules/validation/canonical-json.js";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { offlineMaintenanceWorkspace, type OfflineMaintenanceOperation } from "../admission/lifetime-lock.js";
import { noSymlinkAncestry, type DirectoryIdentity } from "../configuration/credential-safe-file.js";
import { createPrivateDirectory, fsyncPath, privatePathRejects } from "../private-path.js";
import { hash } from "./existing-data-backup-files.js";
import { assertDistinctActivations, readFixedLayoutIntent } from "./fixed-layout-claims.js";
import { FixedLayoutIntentSchema, type FixedLayoutActivation, type FixedLayoutIntent, fixedLayoutEntries, assertFixedLayoutEntries, fixedLayoutTransition } from "./fixed-layout-plan.js";

export { assertMovingWitnesses };
export { readFixedLayoutIntent, requireFixedLayoutProfileClaim, type FixedLayoutProfileClaim } from "./fixed-layout-claims.js";
export * from "./fixed-layout-plan.js";

export class FixedLayoutRefusedError extends Error {
  readonly code = "STORAGE_FIXED_LAYOUT_REFUSED";
  constructor(cause: unknown) { super(ERROR_CATALOG.STORAGE_FIXED_LAYOUT_REFUSED.text, { cause }); this.name = "FixedLayoutRefusedError"; }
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

export function publishFixedLayoutIntent(operation: OfflineMaintenanceOperation, input: FixedLayoutIntent, files?: LayoutFiles): FixedLayoutIntent {
  const intent = FixedLayoutIntentSchema.parse(input), workspace = offlineMaintenanceWorkspace(operation);
  assertDistinctActivations(intent);
  if (workspace !== intent.sourceWorkspace && workspace !== intent.targetWorkspace) throw new Error("fixed-layout-operation-foreign");
  operation.assertHeld();
  assertMaintenanceCustodyAvailable("layout-migration");
  createFixedLayoutDirectory(intent.targetWorkspace);
  const directory = join(intent.targetWorkspace, ".tracker"); createFixedLayoutDirectory(directory);
  const path = join(directory, "fixed-layout.json"), stage = join(directory, `.fixed-layout-${intent.operationId}-${intent.phase}.stage`);
  const previous = assertPublication(intent, directory);
  const content = Buffer.from(`${JSON.stringify(intent)}\n`);
  if (lstatSync(path, { throwIfNoEntry: false }) !== undefined && previous?.phase === intent.phase) {
    fsyncPath(directory);
    return previous;
  }
  operation.assertHeld();
  files?.check();
  publishLayoutStage(stage, path, content, { resume: true, before() {
    files?.replace({}, stage, path, content);
    operation.assertHeld();
  } });
  fsyncPath(directory);
  files?.check();
  return readFixedLayoutIntent(intent.targetWorkspace) ?? (() => { throw new Error("fixed-layout-journal-missing"); })();
}

export function assertLayoutSnapshot(plan: FixedLayoutActivation, settings: SettingsFileRecord["settings"]) {
  const { snapshot } = plan;
  const stateRoot = dirname(plan.authorityPath);
  const resolved = resolveConfigWithProvenance(settings, { primaryDisplay: snapshot.config.display }, undefined,
    { stateRoot, artifactRoot: join(stateRoot, "artifacts") });
  const expected = { ...resolved, configSnapshotId: snapshot.configSnapshotId, capturedAt: snapshot.capturedAt,
    capturedBy: LOCAL_OPERATOR_ACTOR_ID, revision: plan.settingsRevision + (plan.settingsUpdate ? 1 : 0) };
  if (canonicalJsonStringify(expected) !== canonicalJsonStringify(snapshot)) throw new Error("fixed-layout-snapshot-mismatch");
}

export function fixedLayoutBindingEntries(intent: FixedLayoutIntent) {
  return intent.bindings.map((binding, index) => {
    if (binding.role !== ["state", "artifact", "installation", "locator"][index]) throw new Error("fixed-layout-binding-prefix-invalid");
    const tree: "data" | "control" = binding.role === "state" || binding.role === "artifact" ? "data" : "control";
    const path = binding.role === "state" ? ".runtime-owner.json" : binding.role === "artifact" ? "artifacts/.runtime-owner.json"
      : binding.role === "installation" ? "installation.json" : "locator.json";
    const entry = intent[tree].find(entry => entry.path === path);
    if (entry?.kind !== "file") throw new Error("fixed-layout-binding-unbound");
    return { ...binding, tree, path, before: entry.digest, after: hash(Buffer.from(binding.content)) } as const;
  });
}

export function fixedLayoutDataRoot(workspace: string) {
  return join(workspace, rebuildRuntimeIsolation.stateRoot);
}

export function assertMovingLayoutOwner(operation: OfflineMaintenanceOperation, store: ReturnType<typeof storeOwner>,
  plan: FixedLayoutActivation) {
  const source = offlineMaintenanceWorkspace(operation);
  const { binding, stateRoot, control } = store;
  if (store.assertRestoreHeld || binding.profileId !== plan.profileId
    || plan.sourceRoot !== join(fixedLayoutDataRoot(source), "profiles", plan.profileId)) throw new Error("fixed-layout-source-unbound");
  const original = join(source, ".tracker", "control");
  if (stateRoot === fixedLayoutDataRoot(source) && control === original) return;
  const target = dirname(dirname(stateRoot)), journal = readFixedLayoutIntent(target);
  if (journal?.phase !== "moving" || journal.sourceWorkspace !== source || journal.installationId !== binding.installationId
    || stateRoot !== fixedLayoutDataRoot(target) || control !== original && control !== join(target, ".tracker", "control")
    || !journal.profiles.some(row => canonicalJsonStringify(row) === canonicalJsonStringify(plan))) throw new Error("fixed-layout-move-unbound");
}

export function fixedLayoutSourceFence(intent: FixedLayoutIntent): string {
  return `${JSON.stringify({ schemaVersion: 1, operationId: intent.operationId, installationId: intent.installationId, targetWorkspace: intent.targetWorkspace })}\n`;
}

export function assertFixedLayoutSourceFence(intent: FixedLayoutIntent): void {
  const root = fixedLayoutDataRoot(intent.sourceWorkspace), entries = fixedLayoutEntries(root);
  const fence = entries.find(row => row.path === ".runtime-source-fence.json");
  if (entries.length !== 2 || entries[0]?.kind !== "directory" || entries[0].path !== ""
    || fence?.kind !== "file" || fence.digest !== hash(Buffer.from(fixedLayoutSourceFence(intent)))
    || (fence.mode & 0o7777) !== 0o600) throw new Error("fixed-layout-source-fence-changed");
}

function checkMovePrefix(intent: FixedLayoutIntent, completed: boolean) {
  const sourceData = fixedLayoutDataRoot(intent.sourceWorkspace), targetData = fixedLayoutDataRoot(intent.targetWorkspace);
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

function assertBindingPrefix(bindings: ReturnType<typeof fixedLayoutBindingEntries>, published: boolean[], movedControl: boolean) {
  let unfinished = !movedControl;
  for (const [index, binding] of bindings.entries()) {
    if (!published[index]) unfinished = true;
    else if (unfinished && binding.before !== binding.after) throw new Error("fixed-layout-binding-prefix-invalid");
  }
}

export function assertFixedLayoutMove(intent: FixedLayoutIntent, completed = false, inspect?: Parameters<typeof assertMovingWitnesses>[3]): void {
  const { sourceData, targetData, sourceControl, targetControl, movedData, movedControl } = checkMovePrefix(intent, completed);
  const data = movedData ? targetData : sourceData, control = movedControl ? targetControl : sourceControl;
  const trees = { data: fixedLayoutEntries(data), control: fixedLayoutEntries(control) };
  const bindings = fixedLayoutBindingEntries(intent);
  const published = bindings.map(binding => {
    const row = trees[binding.tree].find(entry => entry.path === binding.path);
    return row?.kind === "file" && row.digest === binding.after;
  });
  const next = bindings[published.indexOf(false)];
  const names = readdirSync(join(intent.targetWorkspace, ".tracker"));
  if (names.includes(`.fixed-layout-${intent.operationId}-configuring.stage`) && (!movedControl || next)
    || names.includes(`.fixed-layout-${intent.operationId}-moving.stage`) && movedData) throw new Error("fixed-layout-journal-stage-changed");
  assertBindingPrefix(bindings, published, movedControl);
  for (const tree of ["data", "control"] as const) {
    const entries = trees[tree].filter(entry => {
      if (!/(?:^|\/)\.fixed-layout-[^/]*\.stage$/u.test(entry.path)) return true;
      if (!movedControl || completed || next?.tree !== tree || entry.path !== join(dirname(next.path), `.fixed-layout-${intent.operationId}.stage`).replaceAll("\\", "/")
        || entry.kind !== "file" || entry.digest !== next.after || (entry.mode & 0o7777) !== 0o600) throw new Error("fixed-layout-binding-stage-changed");
      return false;
    });
    assertFixedLayoutEntries(intent[tree], entries, movedControl ? bindings.filter(row => row.tree === tree && row.before !== row.after) : [], completed);
  }
  if (canonicalJsonStringify(readFixedLayoutIntent(intent.targetWorkspace)) !== canonicalJsonStringify(intent)) throw new Error("fixed-layout-journal-changed");
  const allowed = new Set(["fixed-layout.json", `.fixed-layout-${intent.operationId}-moving.stage`, `.fixed-layout-${intent.operationId}-configuring.stage`]);
  if (movedData) allowed.add("data");
  if (movedControl) allowed.add("control");
  if (readdirSync(join(intent.targetWorkspace, ".tracker")).some(name => !allowed.has(name))) throw new Error("fixed-layout-target-membership-unknown");
  assertMovingWitnesses(intent, data, control, inspect);
  assertFixedLayoutEntries(trees.data, fixedLayoutEntries(data));
  assertFixedLayoutEntries(trees.control, fixedLayoutEntries(control));
}

export function assertFixedLayoutConfiguring(intent: FixedLayoutIntent, mode: "preflight" | "held" = "held"): void {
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
  const bindings = [...fixedLayoutBindingEntries(intent).filter(row => row.before !== row.after), ...intent.profiles.flatMap(plan => layoutWitnessRewrites(intent, plan, mode))];
  assertFixedLayoutEntries(intent.data.filter(row => !mutable.has(row.path)), data.filter(row => !mutable.has(row.path)), bindings.filter(row => row.tree === "data"), true);
  assertFixedLayoutEntries(intent.control, fixedLayoutEntries(join(target, "control")), bindings.filter(row => row.tree === "control"), true);
  if (canonicalJsonStringify(readFixedLayoutIntent(intent.targetWorkspace)) !== canonicalJsonStringify(intent)) throw new Error("fixed-layout-journal-changed");
  if (readdirSync(target).some(name => !["data", "control", "fixed-layout.json", `.fixed-layout-${intent.operationId}-configuring.stage`, `.fixed-layout-${intent.operationId}-complete.stage`].includes(name))) throw new Error("fixed-layout-target-membership-unknown");
}
