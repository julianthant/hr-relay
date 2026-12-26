import { AsyncLocalStorage } from "node:async_hooks";
import { basename, dirname, join } from "node:path";
import { lstatSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createPrivateDirectory, privatePathRejects, writePrivateStage } from "../private-path.js";
import type { RuntimeAdmission } from "../admission/admission.js";
import { loadNative } from "../windows-native-path.js";
import { publishWindowsPrivateFile } from "../windows-private-path.js";
import { windowsClosureCensus } from "./windows-root-custody.js";

export function backupRefusalMessage(error: unknown) {
  const seen = new Set<unknown>();
  while (error instanceof Error && !seen.has(error)) {
    seen.add(error);
    switch (error.message) {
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
  logCreated?: (path: string) => void;
  verify?: () => void;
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

function publishBackupFile(stage: string, path: string, check: (path: string) => void) {
  if (process.platform !== "win32") return renameSync(stage, path);
  const scope = windowsBackupScope();
  if (!scope?.probed || !scope.verify || dirname(path) !== join(scope.root, "backups", "authority")) throw new Error("windows-backup-custody-required");
  if (dirname(stage) !== dirname(path)) {
    scope.verify();
    for (const check of scope.sources.values()) check();
    check(stage);
    return loadNative().publishBackupLog(stage, path);
  }
  verifyWindowsBackup();
  const publish = () => {
    check(stage);
    publishWindowsPrivateFile(stage, path);
  };
  if (!basename(path).endsWith(".manifest.json")) return publish();
  const hold = (name: string) => {
    const source = scope.sources.get(join(scope.root, name));
    if (!source) throw new Error("windows-backup-source-unproved");
    return source;
  };
  const state = hold("state.db");
  const timeline = hold("timeline.db");
  const dashboard = hold("dashboard.db");
  const commit = () => {
    for (const verify of scope.sources.values()) verify();
    publish();
  };
  state(() => timeline(() => dashboard(commit)));
}

function identity(path: string) {
  const stat = lstatSync(path, { bigint: true });
  if (privatePathRejects(path, stat, stat.isDirectory() ? "directory-0700" : "file-0600")) throw new Error("windows-backup-stage-unsafe");
  return [stat.dev, stat.ino].join("/");
}

export function backupPublication() {
  const owned = new Map<string, string>();
  const windows = process.platform === "win32";
  const check = (path: string) => {
    if (windows && owned.get(path) !== identity(path)) throw new Error("windows-backup-stage-changed");
  };
  return {
    prepareLogs(root: string, state: string) {
      createPrivateDirectory(root, { mode: 0o700 });
      if (!windows) return;
      owned.set(root, identity(root));
      writePrivateStage(state, Buffer.alloc(0));
      owned.set(state, identity(state));
      const scope = windowsBackupScope();
      if (!scope) throw new Error("windows-backup-custody-required");
      scope.logCreated = path => {
        check(root);
        if (dirname(path) !== root || owned.has(path)) throw new Error("windows-backup-stage-changed");
        owned.set(path, identity(path));
      };
    },
    manifest(path: string, text: string) {
      writeFileSync(path, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
      if (windows) owned.set(path, identity(path));
    },
    publish(stage: string, path: string) {
      publishBackupFile(stage, path, check);
      if (!windows) return;
      const expected = owned.get(stage);
      if (!expected || identity(path) !== expected) throw new Error("windows-backup-publication-changed");
      owned.delete(stage);
      owned.set(path, expected);
    },
    remove(path: string) {
      check(path);
      rmSync(path);
    },
    checkLogs(root: string) {
      if (!windows) return;
      check(root);
      for (const name of readdirSync(root)) check(join(root, name));
    },
  };
}
