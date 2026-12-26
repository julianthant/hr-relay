import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname, join } from "node:path";
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createPrivateDirectory, fsyncPath } from "../private-path.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { backupLogNames, loadCustodyNative } from "../windows-backup-handles.js";
import { publishWindowsPrivateFile } from "../windows-private-path.js";
import { removeExactPath } from "../configuration/credential-safe-file.js";
import { hasUnprovedSourceClosure } from "../source-closure.js";
import { backupIdentity, recoverWindowsAttempts, windowsAttempt } from "./windows-backup-attempt.js";
import { windowsClosureCensus } from "./windows-root-custody.js";

export function removeBackupEntry(path: string, expected: { device: string | number | bigint; inode: string | number | bigint }) {
  if (process.platform === "win32") loadCustodyNative().removeBackup(path, [expected.device, expected.inode].join("/"));
  else removeExactPath(path, expected, false, "shutdown-backup-retirement-changed");
}

export function backupRefusalMessage(error: unknown) {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    switch (error.message) {
      case "windows-backup-pending": return "Backup is unfinished. Relay will try again.";
      case "windows-backup-published": return "Backup made. Clean-up is not finished.";
      case "windows-root-busy":
      case "windows-root-command": return "Backup not made. A file is busy.";
      case "windows-root-unproved": return "Backup not made. Windows could not confirm that the files were closed.";
      case "authority-readonly-source-journal-unsettled": return "Backup not made. A database journal is unfinished.";
      case "authority-readonly-source-changed":
      case "windows-root-changed": return "Backup not made. A database file changed during the copy.";
      case "windows-backup-stage-changed": return "Backup not made. An unfinished backup file could not be identified.";
    }
    error = error.cause;
  }
  return "Backup not made. Relay could not verify the backup files.";
}

type Scope = {
  active: boolean;
  root: string;
  held: () => void;
  census: () => void;
  sources: Map<string, (publish?: () => void) => void>;
  probed?: true;
  createLog?: (path: string) => void;
  verify?: () => void;
  complete?: () => void;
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
  const census = () => windowsClosureCensus(machine, operation, [root])();
  let checked = false;
  const held = () => {
    machine.machine.assertOfflineMaintenance(operation);
    machine.checks.assertStateRoot(root);
    if (!checked) {
      census();
      checked = true;
    }
  };
  const scope: Scope = { root, active: true, held, census, sources: new Map() };
  try {
    return await backup.run(scope, work);
  } catch (error) {
    if (scope.published) throw new Error("windows-backup-published", { cause: error });
    if (scope.complete) throw new Error("windows-backup-pending", { cause: error });
    throw error;
  } finally {
    scope.active = false;
  }
}

export function verifyWindowsBackup() {
  const scope = windowsBackupScope();
  if (!scope) return;
  scope.census();
  scope.verify?.();
  for (const check of scope.sources.values()) check();
}

function publishBackupFile(stage: string, path: string, check: (path: string) => string) {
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
    publishWindowsPrivateFile(stage, path);
    moved = id;
  };
  if (!basename(path).endsWith(".manifest.json.pending")) throw new Error("windows-backup-stage-changed");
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
      try { loadCustodyNative().removeBackup(path, moved); }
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
    const recovered = recoverWindowsAttempts(directory, () => {
      assertHeld();
      const scope = windowsBackupScope();
      if (!scope || directory !== join(scope.root, "backups", "authority")) throw new Error("windows-backup-custody-required");
    });
    return { recovered };
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw error;
    return { deferred: error };
  }
}

function ownedFiles(owned: Map<string, string>) {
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
  return { check, remove };
}

function deferManifest(path: string, target: string, attempt: ReturnType<typeof windowsAttempt> | undefined, check: (path: string) => string) {
  const scope = windowsBackupScope();
  if (!scope || !attempt || scope.complete) throw new Error("windows-backup-custody-required");
  scope.complete = () => {
    scope.held();
    const expected = check(path);
    publishWindowsPrivateFile(path, target);
    scope.published = true;
    if (backupIdentity(target) !== expected) throw new Error("windows-backup-publication-changed");
    fsyncPath(dirname(target));
    attempt.finish();
  };
}

function statePath(root: string, token: string) {
  return process.platform === "win32" ? join(root, "state.sqlite.tmp") : join(dirname(root), ".authority-" + token + ".sqlite.tmp");
}

export function backupPublication() {
  const owned = new Map<string, string>();
  const windows = process.platform === "win32";
  const { check, remove } = ownedFiles(owned);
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
    publish(stage: string, target: string) {
      const pending = windows && target.endsWith(".manifest.json");
      const path = pending ? target + ".pending" : target;
      publishBackupFile(stage, path, check);
      if (!windows) return;
      const expected = owned.get(stage);
      if (!expected || backupIdentity(path) !== expected) throw new Error("windows-backup-publication-changed");
      owned.delete(stage);
      owned.set(path, expected);
      if (!pending) return;
      deferManifest(path, target, attempt, check);
    },
    remove,
    removeLogs(root: string, assertHeld: () => void, ordinary: (root: string, held: () => void) => void) {
      if (!windows) return ordinary(root, assertHeld);
      assertHeld();
      check(root);
      for (const name of readdirSync(root)) remove(join(root, name));
      remove(root, true);
    },
    finish() { if (!backup.getStore()?.complete) attempt?.finish(); },
  };
}
