import { spawnSync } from "node:child_process";
import { lstatSync, type BigIntStats } from "node:fs";
import { arch, platform } from "node:os";
import { backup as sqliteBackup, type DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { workerBootstrapEnvironment } from "../../../../models/config/secrets.js";
import type { RuntimeAdmission } from "../../admission/admission.js";
import { fileStatus, sameDirectory, type DirectoryIdentity } from "../../file-identity.js";
import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { retainAuthoritySourceClosure } from "../../source-closure.js";
import type { ChangeLogReader } from "../authority-change-admission.js";
import { optimizeAuthorityPlanner } from "../authority-connection.js";
import { authoritySourceDatabaseIdentity } from "../database-identity.js";
import type { AuthorityImageOwner } from "../readonly-authority-snapshot.js";
import { captureClosingCheckpoint, publishClosingCheckpoint, type StartupOwner } from "./startup-checkpoints.js";
import { readUpgradePhases } from "./stopped-upgrades.js";
import { isWorkerExecutionLost } from "../authority-repositories/write-intent-rows.js";
import type { SessionReader } from "./session.js";
import { windowsOwnerHandleListing } from "./windows-owner-handles.js";

export type NativeClosureState = { closed: boolean; optimizeOnClose: boolean; startupOwner?: StartupOwner };
export type NativeClosure = Readonly<{
  database(): DatabaseSync;
  admission(): RuntimeAdmission;
  path(): string;
  fileIdentity(): DirectoryIdentity | undefined;
  state: NativeClosureState;
  assertOpen(): void;
  admitMutation(): void;
  closeHistoryReader(): void;
  historyReadersOpen(): boolean;
  transactionDepth(): number;
  changeReader(): ChangeLogReader | undefined;
  clearNativeCaches(): void;
  isOwnerLost(error: unknown): boolean;
}>;

export function takeStartupOwner(state: NativeClosureState): StartupOwner | undefined {
  const owner = state.startupOwner;
  state.startupOwner = undefined;
  return owner;
}

export function failNativeClosure(connection: Pick<NativeClosure, "database" | "admission" | "isOwnerLost">, errors: readonly unknown[]): never {
  const admission = connection.admission();
  const failure = retainAuthoritySourceClosure(errors, { database: connection.database(), admission });
  admission.retainSourceClosure(failure);
  if (connection.isOwnerLost(errors[0])) throw errors[0];
  throw failure;
}

function plannerOwnershipAdmitted(connection: Pick<NativeClosure, "path" | "admitMutation" | "fileIdentity">): boolean | undefined {
  try {
    connection.admitMutation();
    const file = fileStatus(connection.path(), true);
    const identity = connection.fileIdentity();
    return file !== undefined && identity !== undefined && sameDirectory(identity, { device: file.dev, inode: file.ino });
  } catch { return; }
}

function optimizeClosingPlanner(connection: NativeClosure, database: DatabaseSync): { error: unknown } | undefined {
  if (!connection.state.optimizeOnClose || database.isTransaction || !plannerOwnershipAdmitted(connection)) return undefined;
  try { optimizeAuthorityPlanner(database); }
  catch (error) {
    if (!(error instanceof Error && "errcode" in error && error.errcode === 5)) return { error };
  }
  return undefined;
}

export function closeNativeAuthority(connection: NativeClosure): void {
  if (connection.state.closed) return;
  connection.closeHistoryReader();
  if (connection.historyReadersOpen()) throw new Error("dashboard-background-reader-open");
  if (connection.transactionDepth() !== 0) throw new Error("cannot close authority database during a transaction");
  const database = connection.database();
  const plannerFailure = optimizeClosingPlanner(connection, database);
  const owner = takeStartupOwner(connection.state);
  const checkpoint = owner === undefined ? undefined : captureClosingCheckpoint(database, owner, connection.path(), connection.changeReader());
  try { database.close(); }
  catch (error) { failNativeClosure(connection, plannerFailure === undefined ? [error] : [plannerFailure.error, error]); }
  connection.state.closed = true;
  connection.clearNativeCaches();
  if (owner !== undefined && checkpoint !== undefined) publishClosingCheckpoint(owner, checkpoint, connection.path());
  if (plannerFailure !== undefined) throw plannerFailure.error;
}

export function assertNativeAdmissionLive(connection: Pick<NativeClosure, "state" | "database" | "admission">): void {
  if (connection.state.closed || !connection.database().isOpen) throw new Error("authority database is closed");
  connection.admission().assertLive();
}

function getSourceDatabaseIdentity(connection: Pick<NativeClosure, "assertOpen" | "admission">): string {
  connection.assertOpen();
  return authoritySourceDatabaseIdentity(connection.admission().upgrade.authorityBackupExpectedSource());
}

const ownerImagePrelude = `
const { DatabaseSync, backup } = require("node:sqlite");
const { closeSync, fstatSync, openSync, readdirSync, statSync } = require("node:fs");
const [sourcePath, destinationPath, device, inode, expectedCompanions] = process.argv.slice(1);
function requireOwnerFile(status) {
  if (status === undefined || String(status.dev) !== device || String(status.ino) !== inode) throw new Error("owner-image-source-mismatch");
}
`;

const posixFileDescriptors = `
function regularFileDescriptors() {
  const descriptors = new Map();
  const directory = process.platform === "darwin" ? "/dev/fd" : "/proc/self/fd";
  for (const name of readdirSync(directory)) {
    if (!/^[0-9]+$/.test(name)) continue;
    const descriptor = Number(name);
    try {
      const status = fstatSync(descriptor, { bigint: true });
      if (status.isFile()) descriptors.set(descriptor, status);
    } catch (error) {
      if (error.code !== "EBADF") throw error;
    }
  }
  return descriptors;
}
`;

const ownerImageScript = `
function pinSourceCookie(source) {
  source.exec("BEGIN");
  return source.prepare("PRAGMA schema_version").get().schema_version;
}
function requirePinnedFiles(before, main) {
  const descriptors = regularFileDescriptors();
  requireOwnerFile(descriptors.get(main));
  const companions = [...descriptors].filter(([fd]) => fd !== main && !before.has(fd))
    .map(([, status]) => [status.dev, status.ino].join(":")).sort();
  if (JSON.stringify(companions) !== expectedCompanions) throw new Error("owner-image-companion-mismatch");
}
async function copyOwnerImage() {
  requireOwnerFile(statSync(sourcePath, { bigint: true }));
  process.umask(0o077);
  const before = regularFileDescriptors();
  const source = new DatabaseSync(sourcePath, { readOnly: true, timeout: 2000 });
  const opened = [...regularFileDescriptors()].filter(([descriptor]) => !before.has(descriptor));
  if (opened.length !== 1) throw new Error("owner-image-source-handle-unproved");
  const [main, status] = opened[0];
  requireOwnerFile(status);
  const cookie = pinSourceCookie(source);
  requirePinnedFiles(before, main);
  requireOwnerFile(statSync(sourcePath, { bigint: true }));
  closeSync(openSync(destinationPath, "wx", 0o600));
  const pages = await backup(source, destinationPath, { rate: 2147483647 });
  source.exec("COMMIT");
  source.close();
  const image = new DatabaseSync(destinationPath, { defensive: false });
  image.exec("PRAGMA schema_version=" + String(cookie));
  const written = image.prepare("PRAGMA schema_version").get().schema_version;
  image.close();
  if (written !== cookie) throw new Error("owner-image-schema-cookie-mismatch");
  return pages;
}
copyOwnerImage().then(pages => { process.stdout.write(String(pages)); }, error => {
  process.stdout.write(JSON.stringify({ message: error.message }));
  process.exitCode = 1;
});
`;

const OWNER_IMAGE_TIMEOUT_MS = 5_000;
type OwnerImageChild = Readonly<{ script: string; args: readonly string[] }>;

function ownerImageChild(): OwnerImageChild | undefined {
  const host = platform();
  if (host === "darwin" || host === "linux") return { script: posixFileDescriptors, args: [] };
  if (host === "win32" && (arch() === "x64" || arch() === "arm64")) return windowsOwnerHandleListing();
  return undefined;
}

type OwnerImageRequest = Readonly<{ child: OwnerImageChild; sourcePath: string; destination: string; owner: DirectoryIdentity; companions: readonly BigIntStats[] }>;

function backupOwnerImage({ child, sourcePath, destination, owner, companions }: OwnerImageRequest): void {
  const expectedCompanions = companions.map(({ dev, ino }) => `${dev}:${ino}`).sort();
  if (new Set(expectedCompanions).size !== expectedCompanions.length) throw new Error("owner-image-companion-mismatch");
  const args = ["--input-type=commonjs", "-e", ownerImagePrelude + child.script + ownerImageScript,
    sourcePath, destination, String(owner.device), String(owner.inode), JSON.stringify(expectedCompanions), ...child.args];
  const copy = spawnSync(process.execPath, args,
    { encoding: "utf8", maxBuffer: 64 * 1024, env: workerBootstrapEnvironment(), timeout: OWNER_IMAGE_TIMEOUT_MS, killSignal: "SIGKILL" });
  if (copy.error !== undefined || copy.status !== 0 || !/^\d+$/u.test(copy.stdout)) {
    throw new Error("authority-image-backup-failed", { cause: copy.error ?? { status: copy.status, signal: copy.signal, output: copy.stdout } });
  }
}

function writeCommittedImage(connection: Pick<NativeClosure, "assertOpen" | "database" | "fileIdentity" | "path" | "state">,
  destination: string, companions?: readonly BigIntStats[]): ReturnType<AuthorityImageOwner["writeCommittedImage"]> {
  connection.assertOpen();
  const database = connection.database();
  if (database.isTransaction) throw new Error("authority-image-inside-transaction");
  const child = ownerImageChild();
  if (child === undefined) return undefined;
  const identity = connection.fileIdentity();
  if (identity === undefined) return undefined;
  const proved = connection.state.startupOwner;
  const startupProof = proved?.inspection === undefined ? undefined : { digest: proved.digest, inspection: structuredClone(proved.inspection) };
  const sourcePath = connection.path(), current = fileStatus(sourcePath, true);
  if (current === undefined || !sameDirectory(identity, { device: current.dev, inode: current.ino })) return undefined;
  const admittedCompanions = companions ?? ["-wal", "-shm"].map(suffix => lstatSync(sourcePath + suffix, { bigint: true, throwIfNoEntry: false }))
    .filter(status => status !== undefined);
  backupOwnerImage({ child, sourcePath, destination, owner: identity, companions: admittedCompanions });
  return Object.freeze({ identity, startupProof, startupRows: proved?.readinessRows });
}

async function onlineBackupTo(connection: Pick<NativeClosure, "assertOpen" | "database">, destinationPath: string): Promise<number> {
  connection.assertOpen();
  assertMaintenanceCustodyAvailable("backup");
  const destination = z.string().min(1).parse(destinationPath);
  return sqliteBackup(connection.database(), destination, { rate: 100 });
}

export function bindNativeClosure(session: SessionReader<"admission" | "admitMutation" | "assertOpen" | "changePosition" | "database" | "historyLanes" | "nativeClosureState" | "nativeRows" | "openedFileIdentity" | "path" | "runSummaryConnection" | "transactionState">): NativeClosure {
  return {
    database: () => session().database,
    admission: () => session().admission,
    path: () => session().path,
    fileIdentity: () => session().openedFileIdentity,
    get state() { return session().nativeClosureState; },
    assertOpen: () => session().assertOpen(),
    admitMutation: () => session().admitMutation(),
    closeHistoryReader: () => { session().historyLanes.reader?.close(); },
    historyReadersOpen: () => session().historyLanes.readSources.size > 0,
    transactionDepth: () => session().transactionState.depth,
    changeReader: () => session().changePosition.reader,
    clearNativeCaches: () => {
      session().nativeRows.clear();
      session().runSummaryConnection.state.summaries = undefined;
    },
    isOwnerLost: isWorkerExecutionLost,
  };
}

export function bindBackup(session: SessionReader<"database" | "getMeta" | "nativeClosure" | "withAuthorityReadSnapshot">) {
  return {
    getMeta: () => session().getMeta(),
    readUpgradePhases: () => session().withAuthorityReadSnapshot(() => readUpgradePhases(session().database)),
    getSourceDatabaseIdentity: (): string => getSourceDatabaseIdentity(session().nativeClosure),
    writeCommittedImage: (destination: string, companions?: readonly BigIntStats[]) => writeCommittedImage(session().nativeClosure, destination, companions),
    onlineBackupTo: async (destinationPath: string): Promise<number> => onlineBackupTo(session().nativeClosure, destinationPath),
  } as const;
}
