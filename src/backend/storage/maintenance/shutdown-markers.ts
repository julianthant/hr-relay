import { lstatSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { rebuildRuntimeIsolation } from "../../app/config/runtime-isolation.js";
import { readOfflineMaintenanceArtifactRoot } from "../admission/installation.js";
import { CONTROL } from "../admission/installation-recovery.js";
import { offlineMaintenanceWorkspace, type OfflineMaintenanceOperation, type RuntimeLifetimeLock } from "../admission/lifetime-lock.js";
import { noSymlinkAncestry, PrivateFileReadTransitionError, readPrivateFile, removeExactPath, statDirectory } from "../configuration/credential-safe-file.js";
import { fileChanged, fileModified, sameDirectory, type DirectoryIdentity } from "../file-identity.js";
import { fsyncPath, privatePathRejects, replacePrivateFile, writePrivateStage } from "../private-path.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { fixedLayoutUnfinished, readFixedLayoutIntent } from "./fixed-layout.js";

const PendingSchema = z.strictObject({ people: z.array(z.uuid()).min(1), stopping: z.literal(true).optional() });
type Pending = z.infer<typeof PendingSchema>;
type MarkerFile = NonNullable<ReturnType<typeof readPrivateFile>>;

function paths(workspace: string) {
  const data = join(workspace, rebuildRuntimeIsolation.stateRoot);
  const control = join(workspace, CONTROL);
  return { data, control, pending: join(control, "shutdown-backup.pending.json"),
    stage: join(control, "shutdown-backup.pending.json.stage"), stop: join(control, "stop-incomplete"),
    oldPending: join(data, "shutdown-backup.pending.json"), oldStage: join(data, "shutdown-backup.pending.json.stage"),
    oldStop: join(data, "stop-incomplete") };
}

function capture(workspace: string) {
  if (resolve(workspace) !== workspace || realpathSync(workspace) !== workspace) throw new Error("shutdown-marker-workspace-invalid");
  const locations = paths(workspace);
  const ancestry = new Map<string, DirectoryIdentity>();
  if (!noSymlinkAncestry(locations.control, ancestry) || !noSymlinkAncestry(locations.data, ancestry)) {
    throw new Error("shutdown-marker-parent-missing");
  }
  const control = statDirectory(locations.control, "shutdown marker control", 0o700);
  const data = statDirectory(locations.data, "shutdown marker data");
  const assertHeld = () => {
    if (!noSymlinkAncestry(locations.control, ancestry) || !noSymlinkAncestry(locations.data, ancestry)
      || !sameDirectory(control, statDirectory(locations.control, "shutdown marker control", 0o700))
      || !sameDirectory(data, statDirectory(locations.data, "shutdown marker data"))
      || privatePathRejects(locations.data, lstatSync(locations.data, { bigint: true }), "owner-write-only")) {
      throw new Error("shutdown-marker-parent-changed");
    }
    if (lstatSync(join(locations.data, "state.db"), { throwIfNoEntry: false }) !== undefined
      || lstatSync(join(locations.control, "flat-start-clean.json"), { throwIfNoEntry: false }) !== undefined
      || fixedLayoutUnfinished(readFixedLayoutIntent(workspace)?.phase ?? "absent")) throw new Error("shutdown-marker-layout-unfinished");
  };
  assertHeld();
  return { ...locations, workspace, assertHeld };
}

type Context = ReturnType<typeof capture>;

function read(context: Context, path: string, kind: "pending" | "stop", observePublication = false): MarkerFile | undefined {
  context.assertHeld();
  const publication = observePublication && kind === "pending" ? { publication: "pending-shutdown-marker" } as const : undefined;
  const file = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576, ...publication });
  context.assertHeld();
  if (file !== undefined) {
    if (kind === "pending") PendingSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
    else if (file.bytes.length !== 0) throw new Error("shutdown-marker-stop-invalid");
  }
  return file;
}

export function assertShutdownMarkersCurrent(workspace: string): void {
  if (resolve(workspace) !== workspace || (lstatSync(workspace, { throwIfNoEntry: false }) !== undefined && realpathSync(workspace) !== workspace)) {
    throw new Error("shutdown-marker-workspace-invalid");
  }
  const context = paths(workspace);
  for (const path of [context.oldPending, context.oldStop, context.oldStage, context.stage]) {
    if (lstatSync(path, { throwIfNoEntry: false }) !== undefined) {
      throw new Error("shutdown-marker-stopped-upgrade-required: Stop the backend and every launcher for this profile, then run storage upgrade --shutdown-markers --confirm-backend-and-launchers-stopped from the same profile. Keep it stopped until the upgrade succeeds; retained stages require inspection before retrying.");
    }
  }
}

export function validateStartupShutdownMarkers(workspace: string): void {
  assertShutdownMarkersCurrent(workspace);
  const { pending } = paths(workspace);
  if (lstatSync(pending, { throwIfNoEntry: false }) !== undefined) read(capture(workspace), pending, "pending");
}

function assertReady(context: Context): void {
  context.assertHeld();
  assertShutdownMarkersCurrent(context.workspace);
  context.assertHeld();
}

function assertUnchanged(context: Context, path: string, kind: "pending" | "stop", expected: MarkerFile | undefined): void {
  const current = read(context, path, kind);
  if (expected === undefined ? current !== undefined : current === undefined
    || !sameDirectory(expected.identity, current.identity) || !expected.bytes.equals(current.bytes)) {
    throw new Error("shutdown-marker-record-changed");
  }
}

function writePending(context: Context, input: Pending): void {
  const value = PendingSchema.parse(input);
  const bytes = Buffer.from(JSON.stringify(value));
  assertReady(context);
  const before = read(context, context.pending, "pending");
  writePrivateStage(context.stage, bytes);
  context.assertHeld();
  const staged = read(context, context.stage, "pending");
  if (staged === undefined) throw new Error("shutdown-marker-stage-missing");
  if (!staged.bytes.equals(bytes)) throw new Error("shutdown-marker-stage-changed");
  assertUnchanged(context, context.pending, "pending", before);
  replacePrivateFile(context.stage, context.pending);
  context.assertHeld();
  fsyncPath(context.control);
  assertUnchanged(context, context.pending, "pending", staged);
}

function remove(context: Context, path: string, kind: "pending" | "stop", expected?: MarkerFile): boolean {
  assertReady(context);
  const file = read(context, path, kind);
  if (file === undefined) return false;
  if (expected !== undefined && (!sameDirectory(expected.identity, file.identity) || !expected.bytes.equals(file.bytes)
    || fileChanged(expected.stat) !== fileChanged(file.stat) || fileModified(expected.stat) !== fileModified(file.stat)
    || expected.stat.birthtimeMs !== file.stat.birthtimeMs)) throw new Error("shutdown-marker-record-changed");
  context.assertHeld();
  removeExactPath(path, expected?.identity ?? file.identity, false, "shutdown-marker-record-changed");
  context.assertHeld();
  fsyncPath(context.control);
  context.assertHeld();
  return true;
}

function noteStop(context: Context): MarkerFile | undefined {
  assertReady(context);
  if (read(context, context.stop, "stop") !== undefined) return;
  try { writePrivateStage(context.stop, Buffer.alloc(0)); }
  catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    if (read(context, context.stop, "stop") === undefined) throw error;
    return;
  }
  const file = read(context, context.stop, "stop");
  if (file === undefined) throw new Error("shutdown-marker-stop-missing");
  context.assertHeld();
  fsyncPath(context.control);
  assertUnchanged(context, context.stop, "stop", file);
  return file;
}

export function openShutdownMarkers(workspace: string) {
  const context = capture(workspace);
  assertReady(context);
  let stop: MarkerFile | false | undefined;
  return Object.freeze({
    readPending(): Pending | undefined {
      assertReady(context);
      const file = read(context, context.pending, "pending");
      return file === undefined ? undefined : PendingSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)));
    },
    writePending: (value: Pending): void => writePending(context, value),
    removePending: (): void => { remove(context, context.pending, "pending"); },
    noteStop(): boolean {
      const published = noteStop(context);
      if (published === undefined) return false;
      stop = published;
      return true;
    },
    consumeStop(): boolean {
      assertReady(context);
      if (stop === false) return false;
      const removed = remove(context, context.stop, "stop", stop);
      stop = false;
      return removed;
    },
  });
}

function stagePresent(context: Context): boolean {
  context.assertHeld();
  return [context.oldStage, context.stage].some(path => lstatSync(path, { throwIfNoEntry: false }) !== undefined);
}

function publishedRecord(context: Context, kind: "pending" | "stop", observePublication = false) {
  const source = kind === "pending" ? context.oldPending : context.oldStop;
  const target = kind === "pending" ? context.pending : context.stop;
  const before = read(context, source, kind, observePublication);
  const current = read(context, target, kind, observePublication);
  if (before !== undefined && current !== undefined) throw new Error("shutdown-marker-upgrade-conflict");
  return { kind, source, target, before, current };
}

function publishedPendingNeedsBackup(file: MarkerFile | undefined): boolean {
  return file !== undefined && PendingSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes))).stopping === undefined;
}

function upgradeCustody(operation: OfflineMaintenanceOperation, assertPublishersClosed: () => void) {
  const workspace = offlineMaintenanceWorkspace(operation);
  const context = capture(workspace);
  const artifactRoot = readOfflineMaintenanceArtifactRoot(operation);
  const artifact = statDirectory(artifactRoot, "shutdown marker artifacts");
  const authority = [join(context.control, "installation.json"), join(context.control, "locator.json"),
    join(context.control, "profile-registry.json"), join(context.data, ".runtime-owner.json"), join(artifactRoot, ".runtime-owner.json")]
    .map(path => {
      const file = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
      if (file === undefined) throw new Error("shutdown-marker-authority-missing");
      return { path, file };
    });
  const assertHeld = () => {
    if (offlineMaintenanceWorkspace(operation) !== workspace) throw new Error("shutdown-marker-operation-changed");
    assertPublishersClosed();
    if (stagePresent(context)) throw new Error("shutdown-marker-stage-unresolved");
    readOfflineMaintenanceArtifactRoot(operation);
    if (!sameDirectory(artifact, statDirectory(artifactRoot, "shutdown marker artifacts"))) throw new Error("shutdown-marker-artifacts-changed");
    for (const { path, file } of authority) {
      const current = readPrivateFile(path, { label: "lock", maxBytes: 1_048_576 });
      if (current === undefined || !sameDirectory(file.identity, current.identity) || !file.bytes.equals(current.bytes)) {
        throw new Error("shutdown-marker-authority-changed");
      }
    }
  };
  assertHeld();
  if (statDirectory(context.data, "shutdown marker data").device !== statDirectory(context.control, "shutdown marker control", 0o700).device) {
    throw new Error("shutdown-marker-upgrade-cross-device");
  }
  return { context, assertHeld };
}

export function upgradeShutdownMarkers({ operation, assertPublishersClosed }: Readonly<{
  operation: OfflineMaintenanceOperation;
  assertPublishersClosed: () => void;
}>): void {
  const { context, assertHeld } = upgradeCustody(operation, assertPublishersClosed);
  const records = [publishedRecord(context, "pending"), publishedRecord(context, "stop")];
  for (const { kind, source, target, before, current } of records) {
    assertHeld();
    assertUnchanged(context, source, kind, before);
    assertUnchanged(context, target, kind, current);
    if (before !== undefined) {
      replacePrivateFile(source, target);
      assertHeld();
      assertUnchanged(context, source, kind, undefined);
      assertUnchanged(context, target, kind, before);
    }
    fsyncPath(context.control);
    assertHeld();
    fsyncPath(context.data);
    assertHeld();
  }
}

export function shutdownBackupPendingWithLock(workspace: string, lock: RuntimeLifetimeLock): boolean {
  lock.assertSourceCustody();
  assertShutdownMarkersCurrent(workspace);
  const { pending, stop } = paths(workspace);
  if ([pending, stop].every(path => lstatSync(path, { throwIfNoEntry: false }) === undefined)) return false;
  try {
    const context = capture(workspace);
    const debt = read(context, pending, "pending");
    read(context, stop, "stop");
    return publishedPendingNeedsBackup(debt);
  } catch (error) {
    lock.retainSourceClosure(error);
    throw error;
  }
}

export function shutdownBackupPendingBeforeLock(workspace: string): boolean {
  return shutdownBackupDispositionBeforeLock(workspace) !== "settled";
}

export function shutdownBackupDispositionBeforeLock(workspace: string): "publishing" | "pending" | "settled" {
  if (resolve(workspace) !== workspace || (lstatSync(workspace, { throwIfNoEntry: false }) !== undefined && realpathSync(workspace) !== workspace)) {
    throw new Error("shutdown-marker-workspace-invalid");
  }
  const locations = paths(workspace);
  const candidates = [locations.oldPending, locations.pending, locations.oldStage, locations.stage];
  if (candidates.every(path => lstatSync(path, { throwIfNoEntry: false }) === undefined)) return "settled";
  const context = capture(workspace);
  try { return pendingUnderPublication(context); }
  catch (error) {
    if (!(error instanceof PrivateFileReadTransitionError) || hasUnprovedSourceClosure(error)) throw error;
    return pendingUnderPublication(context);
  }
}

function pendingUnderPublication(context: Context): "publishing" | "pending" | "settled" {
  if (stagePresent(context)) return "publishing";
  const debt = publishedRecord(context, "pending", true);
  return publishedPendingNeedsBackup(debt.before ?? debt.current) ? "pending" : "settled";
}
