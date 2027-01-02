import { channel } from "node:diagnostics_channel";
import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname, join } from "node:path";
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createPrivateDirectory } from "../private-path.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { lstatMaybe } from "../admission/process-root.js";
import { assertWindowsBackupSelfContained } from "../sqlite/backup-manifests.js";
import { backupLogNames, loadCustodyNative } from "../windows-backup-handles.js";
import { publishWindowsPrivateFile } from "../windows-private-path.js";
import { removeExactPath } from "../configuration/credential-safe-file.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { backupIdentity, linkedAttempt, recoverWindowsAttempts, windowsAttempt } from "./windows-backup-attempt.js";
import { withWindowsQueryHost } from "./windows-query-host.js";
import { custodyFailureStage, LinkedCustodyFileError, windowsClosureCensus } from "./windows-root-custody.js";

export function removeBackupEntry(path: string, expected: { device: string | number | bigint; inode: string | number | bigint }) {
  if (process.platform === "win32") loadCustodyNative().removeBackup(path, [expected.device, expected.inode].join("/"));
  else removeExactPath(path, expected, false, "shutdown-backup-retirement-changed");
}
function reportCustodyStage(error: unknown, pending = false) {
  if (!(error instanceof Error)) return;
  const stage = custodyFailureStage(error);
  if (stage && (!pending || stage.startsWith("process-query "))) channel("relay.windows.backup-refusal").publish(stage);
}

const diagnostics = new Map([
  ["windows-backup-pending", "Backup could not be confirmed. Relay will try again."],
  ["windows-backup-published", "Backup made. Clean-up is not finished."],
  ["windows-root-protected-process", "Backup not made. Windows could not inspect a protected process for mapped files."],
  ["windows-root-unproved", "Backup not made. Windows could not confirm that the files were closed."],
]);
const refusals = new Map([
  ["windows-root-busy", "Backup not made. A file is busy."],
  ["windows-root-command", "Backup not made. A file is busy."],
  ["authority-readonly-source-journal-unsettled", "Backup not made. A database journal is unfinished."],
  ["authority-readonly-source-changed", "Backup not made. A database file changed during the copy."],
  ["windows-root-changed", "Backup not made. A database file changed during the copy."],
  ["windows-backup-stage-changed", "Backup not made. An unfinished backup file could not be identified."],
]);
const unverifiedBackup = "Backup not made. Relay could not verify the backup files.";
export const backupRefusalMessages = Object.freeze([...diagnostics.values(), ...refusals.values(), unverifiedBackup]);
class PublicationFailure extends Error {}
export function isBackupRefusal(error: unknown) {
  if (!(error instanceof Error) || hasUnprovedSourceClosure(error)) return false;
  const seen = new Set<Error>();
  for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
    if (seen.has(cause) || cause instanceof AggregateError || cause.name === "AbortError" || cause.message === "windows-root-unproved" || cause.message === "windows-root-protected-process") return false;
    seen.add(cause);
  }
  if (!(error instanceof PublicationFailure)) return refusals.has(error.message);
  if (error.message === "windows-backup-published") return true;
  return error.cause instanceof Error && (error.cause.message === "windows-backup-publication-changed" || refusals.has(error.cause.message));
}
export function backupRefusalMessage(error: unknown) {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    if (error.message === "windows-backup-pending") reportCustodyStage(error.cause, true);
    else if (error.message === "windows-root-unproved") reportCustodyStage(error);
    const message = refusals.get(error.message) ?? diagnostics.get(error.message);
    if (message) return message;
    error = error.cause;
  }
  return unverifiedBackup;
}

type Scope = {
  active: boolean;
  root: string;
  held: () => void;
  census: () => void;
  checkFolder: (path: string) => void;
  sources: Map<string, (publish?: () => void) => void>;
  probed?: true;
  createLog?: (path: string) => void;
  verify?: () => void;
  complete?: () => void;
  moved?: true;
  published?: true;
};
const backup = new AsyncLocalStorage<Scope>();

export function windowsBackupScope() {
  const scope = backup.getStore();
  if (!scope?.active) return;
  scope.held();
  return scope;
}

export async function withWindowsBackupCustody<T>(machine: RuntimeAdmission, profileId: string, work: () => Promise<T>): Promise<T> {
  if (process.platform !== "win32") return work();
  const operation = machine.machine.maintenanceOperation();
  const root = join(machine.stateRoot, "profiles", profileId);
  const checkFolder = (path: string) => windowsClosureCensus(machine, operation, [path])();
  const census = () => checkFolder(root);
  let checked = false;
  const held = () => {
    machine.machine.assertOfflineMaintenance(operation);
    machine.checks.assertStateRoot(root);
    if (!checked) { census(); checked = true; }
  };
  const scope: Scope = { root, active: true, held, census, checkFolder, sources: new Map() };
  return withWindowsQueryHost(async () => {
    try {
      return await backup.run(scope, work);
    } catch (error) {
      if (scope.published) throw new PublicationFailure("windows-backup-published", { cause: error });
      if (scope.moved) throw new PublicationFailure("windows-backup-pending", { cause: error });
      throw error;
    } finally {
      scope.active = false;
    }
  });
}

export function verifyWindowsBackup() {
  const scope = windowsBackupScope();
  if (!scope) return;
  scope.census();
  scope.verify?.();
  for (const check of scope.sources.values()) check();
}

function checkBackupMembers(manifest: string, check: (path: string) => string) {
  const state = manifest.slice(0, -".manifest.json".length);
  for (const path of [state, ...backupLogNames.map(name => state + "." + name)]) {
    check(path);
    assertWindowsBackupSelfContained(path);
  }
}

function publishBackupFile(stage: string, path: string, check: (path: string) => string, rolledBack: () => void) {
  if (process.platform !== "win32") return renameSync(stage, path);
  const scope = windowsBackupScope();
  if (!scope?.probed || !scope.verify || dirname(path) !== join(scope.root, "backups", "authority")) throw new Error("windows-backup-custody-required");
  if (dirname(stage) !== dirname(path)) {
    if (basename(stage) === "state.sqlite.tmp") scope.census();
    scope.verify();
    for (const check of scope.sources.values()) check();
    check(dirname(stage));
    check(stage);
    return loadCustodyNative().publishBackupMember(stage, path);
  }
  verifyWindowsBackup();
  let moved: string | undefined;
  const publish = () => {
    const id = check(stage);
    checkBackupMembers(path, check);
    publishWindowsPrivateFile(stage, path);
    moved = id;
    scope.moved = true;
  };
  if (!path.endsWith(".manifest.json")) throw new Error("windows-backup-stage-changed");
  const hold = (name: string) => {
    const source = scope.sources.get(join(scope.root, name));
    if (!source) throw new Error("windows-backup-source-unproved");
    return source;
  };
  const state = hold("state.db");
  const [timeline, dashboard] = backupLogNames.map(hold);
  const commit = () => {
    for (const verify of scope.sources.values()) verify();
    publish();
  };
  try { state(() => timeline(() => dashboard(commit))); }
  catch (error) {
    if (moved && !hasUnprovedSourceClosure(error)) {
      try {
        loadCustodyNative().removeBackup(path, moved);
        rolledBack();
        delete scope.moved;
      }
      catch (cleanup) { throw new AggregateError([error, cleanup], "windows-backup-rollback-failed", { cause: cleanup }); }
    }
    throw error;
  }
}

export function reconcileWindowsBackups(directory: string, assertHeld: () => void) {
  const result = reconcileAttempts(directory, assertHeld);
  if ("deferred" in result) {
    process.stderr.write("[dashboard] Backup clean-up is not finished. Relay will try again.\n");
    return 0;
  }
  return result.recovered;
}

function reconcileAttempts(directory: string, assertHeld: () => void) {
  try {
    const scope = backup.getStore();
    if (!scope?.active || directory !== join(scope.root, "backups", "authority")) throw new Error("windows-backup-custody-required");
    let isolated: LinkedCustodyFileError | undefined;
    const held = () => {
      assertHeld();
      if (!scope.active) throw new Error("windows-backup-custody-required");
      if (isolated) return false;
      try { scope.held(); }
      catch (error) {
        if (!(error instanceof LinkedCustodyFileError) || !linkedAttempt(directory, error.path)) throw error;
        isolated = error;
      }
      return !isolated;
    };
    const recovered = recoverWindowsAttempts(directory, held, folder => {
      if (isolated) scope.checkFolder(folder);
    });
    return { recovered };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    return { deferred: error };
  }
}

function ownedFiles(owned: Map<string, string>, windows: boolean) {
  const check = (path: string) => {
    const id = owned.get(path);
    if (!id || backupIdentity(path) !== id) throw new Error("windows-backup-stage-changed");
    return id;
  };
  const remove = (path: string, directory = false) => {
    if (process.platform !== "win32") return rmSync(path);
    loadCustodyNative().removeBackup(path, check(path), directory);
    owned.delete(path);
  };
  return {
    check,
    remove,
    removeLogs(root: string, assertHeld: () => void, ordinary: (root: string, held: () => void) => void) {
      if (!windows) return ordinary(root, assertHeld);
      assertHeld();
      check(root);
      for (const name of readdirSync(root)) remove(join(root, name));
      remove(root, true);
    },
  };
}

function deferCompletion(path: string, attempt: ReturnType<typeof windowsAttempt> | undefined, check: (path: string) => string) {
  const scope = windowsBackupScope();
  if (!scope || !attempt || scope.complete) throw new Error("windows-backup-custody-required");
  scope.complete = () => {
    verifyWindowsBackup();
    check(path);
    checkBackupMembers(path, check);
    attempt.finish();
    scope.published = true;
  };
}

function statePath(root: string, token: string) {
  return process.platform === "win32" ? join(root, "state.sqlite.tmp") : join(dirname(root), ".authority-" + token + ".sqlite.tmp");
}

export function backupPublication() {
  const owned = new Map<string, string>();
  const windows = process.platform === "win32";
  const files = ownedFiles(owned, windows);
  const { check, remove } = files;
  let attempt: ReturnType<typeof windowsAttempt> | undefined;
  return {
    statePath,
    prepareLogs(root: string, state: string) {
      createPrivateDirectory(root, { mode: 0o700 });
      if (!windows) return;
      const scope = windowsBackupScope();
      if (!scope) throw new Error("windows-backup-custody-required");
      const current = windowsAttempt(root, owned);
      attempt = current;
      current.create(state, "sqlite.tmp");
      scope.createLog = path => {
        check(root);
        const name = backupLogNames.find(file => file === basename(path));
        if (dirname(path) !== root || !name) throw new Error("windows-backup-stage-changed");
        current.create(path, name);
      };
    },
    manifest(path: string, text: string) {
      if (!windows) return writeFileSync(path, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      if (!attempt) throw new Error("windows-backup-custody-required");
      attempt.create(path, "manifest.json.tmp", text);
    },
    publish(stage: string, path: string) {
      publishBackupFile(stage, path, check, () => owned.delete(stage));
      if (!windows) return;
      const expected = owned.get(stage);
      if (!expected) throw new Error("windows-backup-publication-changed");
      owned.delete(stage);
      owned.set(path, expected);
      if (!lstatMaybe(path) || backupIdentity(path) !== expected) throw new Error("windows-backup-publication-changed");
      if (path.endsWith(".manifest.json")) deferCompletion(path, attempt, check);
    },
    remove,
    removeLogs: files.removeLogs.bind(files),
    finish() {
      if (backup.getStore()?.moved || owned.size > 0) return;
      attempt?.finish();
    },
  };
}
