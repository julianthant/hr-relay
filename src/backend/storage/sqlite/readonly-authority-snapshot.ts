import { isUint8Array } from "node:util/types";
import { createPrivateDirectory, privatePathRejects } from "../private-path.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure, isRetainedSnapshot, retainAuthoritySourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { DatabaseSync, backup as sqliteBackup } from "node:sqlite";
import type { RuntimeAdmission } from "../admission/admission.js";
import { requireRuntimeAdmission } from "../admission/admission-identity.js";
import { requireDatabaseSourcePath } from "./recovery-admission.js";
import { outermostOperationProof, withOperationProof } from "../configuration/credential-safe-file.js";
import { existsSync, statSync, lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync, type BigIntStats } from "node:fs";
import { copyOwnerImage, copyOwnerImageInBackground, disposeFailedCopy } from "./readonly-authority-owner-image.js";
import { copyAuthorityFiles, copyAuthorityFilesSync, type AuthorityFileCopyResult } from "./readonly-authority-copy.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileStatus, sameDirectory, type DirectoryIdentity } from "../file-identity.js";
import type { StartupInspectionProof } from "./authority-inspection.js";
import type { ReadinessRows } from "./authority-readiness-rows.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AuthoritySourceChangedError, readinessOwnedImage, readonlyAuthorityCopyPrefix } from "./authority-readiness-image.js";
export { AuthoritySourceChangedError, readonlyAuthorityCopyPrefix } from "./authority-readiness-image.js";

export function isAuthoritySourceChanged(error: unknown): boolean {
  return error instanceof AuthoritySourceChangedError || error instanceof Error && error.cause !== undefined && isAuthoritySourceChanged(error.cause);
}

function identity(stats: BigIntStats | undefined, includeTimes = true): string {
  return stats === undefined ? "absent" : [stats.dev, stats.ino, stats.mode, stats.size, ...(includeTimes ? [stats.mtimeNs, stats.ctimeNs] : [])].join(":");
}
function inspect(path: string): BigIntStats | undefined {
  try {
    const stats = lstatSync(path, { bigint: true });
    if (!stats.isFile() || stats.nlink !== 1n || privatePathRejects(path, stats, "group-write")) throw new Error("authority-readonly-source-unsafe");
    return stats;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export interface AuthorityImageOwner {
  writeCommittedImage(destination: string, companions?: readonly BigIntStats[], background?: Readonly<{ signal: AbortSignal | undefined }>):
    Readonly<{ identity: DirectoryIdentity; startupProof?: StartupInspectionProof; startupRows?: ReadinessRows; copied?: Promise<void> }> | undefined;
}
type SnapshotMarkers = Readonly<{ files: string; authority: string; copiedBytes: bigint }>;
type ReadonlySnapshot = Readonly<{ path: string; assertUnchanged: () => void; dispose: () => void; pointInTime?: true; markers?: SnapshotMarkers; startupProof?: StartupInspectionProof; startupRows?: ReadinessRows }>;
type ReadonlyAuthorityImage = Readonly<{ path: string; marker: string; copy: SnapshotMarkers }>;
const readerImages = new WeakMap<DatabaseSync, ReadonlyAuthorityImage>();
export function readonlyAuthorityImage(database: DatabaseSync): ReadonlyAuthorityImage | undefined {
  return readerImages.get(database);
}

type ActiveObservation = { readonly statePath: string; owner: AuthorityImageOwner | undefined; snapshot?: ReadonlySnapshot; view?: ReadonlySnapshot };
const activeObservation = new AsyncLocalStorage<ActiveObservation>();

type ReusableSnapshot = {
  readonly marker: string;
  readonly snapshot: ReadonlySnapshot;
  readonly bytes: bigint;
  readers: number;
  retired: boolean;
};
const reusableSnapshots = new AsyncLocalStorage<"reader" | { active: boolean; bytes: bigint; copies: Map<string, ReusableSnapshot> }>();
const maxReusableSnapshotBytes = 256n * 1024n * 1024n;

export async function withReusableReadonlyAuthoritySnapshots<T>(body: () => Promise<T>, lifetime: "operation" | "reader" = "operation"): Promise<T> {
  const prior = reusableSnapshots.getStore();
  if (prior === "reader") return body();
  if (lifetime === "reader") return reusableSnapshots.run("reader", body);
  if (prior?.active) return body();
  const copies = new Map<string, ReusableSnapshot>();
  const scope = { active: true, bytes: 0n, copies };
  let primary: { error: unknown } | undefined;
  let result: { value: T } | undefined;
  try { result = { value: await reusableSnapshots.run(scope, body) }; }
  catch (error) { primary = { error }; }
  scope.active = false;
  const failures: unknown[] = [];
  for (const copy of copies.values()) {
    try { retireSnapshot(copy); } catch (error) { failures.push(error); }
  }
  copies.clear();
  if (failures.length !== 0) throw retainAuthoritySourceClosure(primary === undefined ? failures : [primary.error, ...failures], {});
  if (primary !== undefined) throw primary.error;
  if (result === undefined) throw new Error("authority-readonly-snapshot-reuse-result-missing");
  return result.value;
}
function retireSnapshot(copy: ReusableSnapshot): void {
  copy.retired = true;
  if (copy.readers === 0) copy.snapshot.dispose();
}
function borrowSnapshot(copy: ReusableSnapshot): ReadonlySnapshot {
  copy.readers++;
  let released = false;
  return Object.freeze({
    ...copy.snapshot,
    assertUnchanged() {
      if (released) throw new Error("authority-readonly-snapshot-closed");
      copy.snapshot.assertUnchanged();
    },
    dispose() {
      if (!released) { released = true; copy.readers--; }
      if (copy.retired && copy.readers === 0) copy.snapshot.dispose();
    },
  });
}

export async function withActiveAuthorityObservation<T>(statePath: string, owner: AuthorityImageOwner | undefined, body: () => Promise<T>): Promise<T> {
  const scope: ActiveObservation = { statePath: existsSync(statePath) ? realpathSync(statePath) : resolve(statePath), owner };
  let result: T;
  try { result = await activeObservation.run(scope, body); }
  catch (error) {
    if (scope.snapshot !== undefined && hasUnprovedSourceClosure(error)) retainUnprovedSourceOwners(error, { snapshot: scope.snapshot });
    try { releaseObservation(scope); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "authority-observation-failed", { cause: cleanup }); }
    throw error;
  }
  releaseObservation(scope);
  return result;
}
function releaseObservation({ view, snapshot }: ActiveObservation): void {
  if (snapshot !== undefined && !isRetainedSnapshot(snapshot) && (view === undefined || !isRetainedSnapshot(view))) snapshot.dispose();
}

function snapshotMarker(sourcePath: string): string {
  return ["", "-wal", "-shm", "-journal"].map(suffix => identity(inspect(`${sourcePath}${suffix}`))).join("|");
}

function ownedObservation(sourcePath: string): ActiveObservation | undefined {
  const scope = activeObservation.getStore();
  return scope?.owner !== undefined && existsSync(sourcePath) && realpathSync(sourcePath) === scope.statePath ? scope : undefined;
}

export async function captureActiveAuthoritySnapshot(sourcePath: string, signal: AbortSignal | undefined): Promise<ReadonlySnapshot> {
  const scope = ownedObservation(sourcePath);
  if (scope?.owner !== undefined && scope.snapshot === undefined) {
    const { owner } = scope;
    scope.owner = undefined;
    scope.snapshot = await copyOwnerImageInBackground(prepareSnapshot(sourcePath), owner, signal);
    if (scope.snapshot !== undefined) scope.owner = owner;
  }
  return createReadonlyAuthoritySnapshot(sourcePath);
}

export function createReadonlyAuthoritySnapshot(sourcePath: string): ReadonlySnapshot {
  const owned = readinessOwnedImage(sourcePath);
  if (owned !== undefined) return owned;
  const scope = ownedObservation(sourcePath);
  if (scope?.owner !== undefined) {
    const { owner } = scope;
    scope.owner = undefined;
    scope.snapshot ??= copyOwnerImage(prepareSnapshot(sourcePath), owner);
    if (scope.snapshot !== undefined) {
      scope.owner = owner; scope.snapshot.assertUnchanged();
      return scope.view ??= Object.freeze({ path: scope.snapshot.path, assertUnchanged: scope.snapshot.assertUnchanged, dispose() {}, pointInTime: true, startupProof: scope.snapshot.startupProof, startupRows: scope.snapshot.startupRows });
    }
  }
  const reuse = reusableSnapshots.getStore();
  if (reuse === "reader") return copyReadonlyAuthoritySnapshot(sourcePath);
  const marker = snapshotMarker(sourcePath);
  if (reuse?.active) {
    const { copies } = reuse;
    const cached = copies.get(sourcePath);
    if (cached?.marker === marker) {
      cached.snapshot.assertUnchanged();
      return borrowSnapshot(cached);
    }
    if (cached !== undefined) {
      copies.delete(sourcePath);
      reuse.bytes -= cached.bytes;
      retireSnapshot(cached);
    }
    const snapshot = copyReadonlyAuthoritySnapshot(sourcePath);
    const bytes = snapshot.markers.copiedBytes;
    if (bytes > maxReusableSnapshotBytes) return snapshot;
    const copy = { marker: snapshot.markers.files, snapshot, bytes, readers: 0, retired: false };
    copies.set(sourcePath, copy);
    reuse.bytes += bytes;
    for (const [path, prior] of copies) {
      if (reuse.bytes <= maxReusableSnapshotBytes) break;
      copies.delete(path);
      reuse.bytes -= prior.bytes;
      retireSnapshot(prior);
    }
    return borrowSnapshot(copy);
  }
  const proof = outermostOperationProof();
  const key = `readonly-snapshot:${sourcePath}`;
  const cached = proof?.slots.get(key) as { marker: string; snapshot: ReadonlySnapshot } | undefined;
  if (cached?.marker === marker) {
    cached.snapshot.assertUnchanged();
    return Object.freeze({ ...cached.snapshot, dispose() { if (!proof?.active) cached.snapshot.dispose(); } });
  }
  const snapshot = copyReadonlyAuthoritySnapshot(sourcePath);
  if (proof === undefined) return snapshot;
  proof.slots.set(key, { marker, snapshot });
  proof.release.push(() => { snapshot.dispose(); });
  return Object.freeze({ ...snapshot, dispose() { if (!proof.active) snapshot.dispose(); } });
}

export function sweepLeakedReadonlyAuthorityCopies(root = realpathSync(tmpdir())): void {
  for (const name of readdirSync(root)) {
    if (!name.startsWith(readonlyAuthorityCopyPrefix)) continue;
    const pid = Number(/^(\d+)-/u.exec(name.slice(readonlyAuthorityCopyPrefix.length))?.[1]);
    if (!Number.isInteger(pid) || pid === process.pid || pidAlive(pid)) continue;
    try { rmSync(join(root, name), { recursive: true }); }
    catch { continue; }
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function snapshotSources(sourcePath: string) {
  const sources: Array<{ path: string; suffix: string; stats: BigIntStats | undefined }> = [];
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    const path = `${sourcePath}${suffix}`, stats = inspect(path);
    sources.push({ path, suffix, stats });
    if (suffix === "" && stats === undefined) throw new Error("authority-readonly-source-missing");
    if (suffix === "-journal" && stats !== undefined && stats.size > 0n) {
      throw new Error("authority-readonly-source-journal-unsettled");
    }
  }
  return sources;
}

function ownerSourceChanged(suffix: string, initial: BigIntStats | undefined, current: BigIntStats | undefined): boolean {
  return suffix === "-journal" ? (current?.size ?? 0n) > 0n : current?.dev !== initial?.dev || current?.ino !== initial?.ino;
}

function prepareSnapshot(sourcePath: string) {
  let sources: ReturnType<typeof snapshotSources>;
  const directory = process.platform === "win32"
    ? join(realpathSync(tmpdir()), `${readonlyAuthorityCopyPrefix}${process.pid}-${randomUUID()}`)
    : mkdtempSync(join(realpathSync(tmpdir()), `${readonlyAuthorityCopyPrefix}${process.pid}-`));
  if (process.platform === "win32") createPrivateDirectory(directory, { mode: 0o700 });
  const path = join(directory, "authority.sqlite");
  let disposed = false;
  let disposalFailure: AuthoritySourceClosureUnprovedError | undefined;
  let ownerImage: DirectoryIdentity | undefined;
  const fileIdentity = () => { const file = fileStatus(sourcePath); return { device: file.dev, inode: file.ino }; };
  const dispose = () => {
    if (disposalFailure !== undefined) throw disposalFailure;
    if (disposed) return;
    try { rmSync(directory, { recursive: true }); }
    catch (error) { disposalFailure = retainAuthoritySourceClosure([error], { snapshot }); throw disposalFailure; }
    disposed = true;
  };
  const assertUnchanged = () => {
    if (disposalFailure !== undefined) throw disposalFailure;
    if (disposed) throw new Error("authority-readonly-snapshot-closed");
    if (ownerImage !== undefined) {
      if (!existsSync(sourcePath) || !sameDirectory(fileIdentity(), ownerImage)) throw new AuthoritySourceChangedError();
      for (const { path, suffix, stats } of sources) {
        if (ownerSourceChanged(suffix, stats, inspect(path))) throw new AuthoritySourceChangedError();
      }
      return;
    }
    for (const { path, stats } of sources) {
      if (identity(inspect(path)) !== identity(stats)) throw new AuthoritySourceChangedError();
    }
  };
  const snapshot = Object.freeze({ path, assertUnchanged, dispose });
  try { sources = snapshotSources(sourcePath); }
  catch (error) { return disposeFailedCopy(snapshot, error); }
  return { snapshot, sources, fileIdentity, holdOwnerImage: (identity: DirectoryIdentity) => { ownerImage = identity; } };
}

function finishFileCopy({ snapshot, sources }: ReturnType<typeof prepareSnapshot>, copy: AuthorityFileCopyResult) {
  const copyFailed = () => new Error("authority-readonly-snapshot-copy-failed", {
    cause: copy.error ?? { status: copy.status, signal: copy.signal },
  });
  if (copy.error !== undefined || copy.signal !== null) throw copyFailed();
  if (copy.status !== 0) {
    let failure: { message: string; code?: string };
    try {
      failure = z.object({ message: z.string(), code: z.string().optional() }).strict().parse(JSON.parse(copy.stdout));
    } catch { throw copyFailed(); }
    if (failure.message === "authority-readonly-source-changed") throw new AuthoritySourceChangedError();
    throw Object.assign(new Error(failure.message), failure.code === undefined ? {} : { code: failure.code });
  }
  if (copy.stdout !== "copied") throw copyFailed();
  snapshot.assertUnchanged();
  const markers = Object.freeze({
    files: sources.map(source => source.stats === undefined ? "absent" : identity(source.stats)).join("|"),
    authority: sources.map(source => source.stats === undefined ? "absent" : identity(source.stats, source.suffix !== "-shm")).join("|"),
    copiedBytes: sources.reduce((total, source) => source.suffix === "" || source.suffix === "-wal"
      ? total + (source.stats?.size ?? 0n) : total, 0n),
  });
  return Object.freeze({ ...snapshot, markers });
}

const copyRequest = ({ snapshot, sources }: ReturnType<typeof prepareSnapshot>) => ({
  path: snapshot.path,
  sources: sources.map(source => ({ path: source.path, suffix: source.suffix, expected: source.stats === undefined ? null : identity(source.stats) })),
});

function copyReadonlyAuthoritySnapshot(sourcePath: string): ReadonlySnapshot & { readonly markers: SnapshotMarkers } {
  const draft = prepareSnapshot(sourcePath);
  try { return finishFileCopy(draft, copyAuthorityFilesSync(copyRequest(draft))); }
  catch (error) { return disposeFailedCopy(draft.snapshot, error); }
}

export async function capturePreservedAuthoritySnapshot(sourcePath: string, signal?: AbortSignal): Promise<ReadonlySnapshot> {
  const proof = outermostOperationProof();
  if (proof === undefined) throw new Error("authority-readonly-source-proof-missing");
  const draft = prepareSnapshot(sourcePath);
  try {
    const copied = finishFileCopy(draft, await copyAuthorityFiles(copyRequest(draft), signal));
    proof.release.push(copied.dispose);
    return copied;
  } catch (error) {
    return disposeFailedCopy(draft.snapshot, error);
  }
}

export async function backupReadOnlyDatabase(sourcePath: string, destinationPath: string, busyTimeoutMs: number): Promise<void> {
  const database = openReadOnlyDatabase(sourcePath, busyTimeoutMs);
  try { await sqliteBackup(database, z.string().min(1).parse(destinationPath), { rate: 2 ** 31 - 1 }); }
  finally { database.close(); }
}

export function openReadOnlyDatabase(path: string, busyTimeoutMs: number): DatabaseSync {
  return new DatabaseSync(path, {
    readOnly: true,
    enableForeignKeyConstraints: true,
    enableDoubleQuotedStringLiterals: false,
    allowExtension: false,
    timeout: z.number().int().positive().parse(busyTimeoutMs),
    readBigInts: false,
    returnArrays: false,
    allowBareNamedParameters: false,
    allowUnknownNamedParameters: false,
    defensive: true,
  });
}

export function withAuthorityDatabaseReadOnly<Result>(admission:RuntimeAdmission,pathInput:string,read:(database:DatabaseSync)=>Result,busyTimeoutMs=250):Result {
 return withOperationProof(() => {
   const path=resolve(pathInput);
   const owner = requireRuntimeAdmission(admission);
   owner.checks.assertReadOnlyAuthorityDatabase(path);
   try { return withReadonlyAuthoritySnapshot(path, read, busyTimeoutMs); }
   catch (error) {
     if (hasUnprovedSourceClosure(error)) { owner.retainSourceClosure(error); retainUnprovedSourceOwners(error, { admission: owner }); }
     throw error;
   }
 });
}

export function withReadonlyAuthoritySnapshot<Result>(pathInput: string, read: (database: DatabaseSync) => Result,
  busyTimeoutMs = 250, lifetime: "operation" | "reader" = "operation"): Result {
 const path = resolve(pathInput);
 requireDatabaseSourcePath(path);
 if(!existsSync(path)||statSync(path).size===0)throw new Error("authority-backup-source-missing");
 const snapshot = lifetime === "reader" ? copyReadonlyAuthoritySnapshot(path) : createReadonlyAuthoritySnapshot(path);
 let database: DatabaseSync | undefined;
 let result: { value: Result } | undefined;
 const failures: unknown[] = [];
 let transactionOpen = false;
 try {
   database = openReadOnlyDatabase(snapshot.path, busyTimeoutMs);
   database.exec("PRAGMA query_only=ON; BEGIN"); transactionOpen = true;
   if (snapshot.markers !== undefined) readerImages.set(database, Object.freeze({ path, marker: snapshot.markers.authority, copy: snapshot.markers }));
   try { result = { value: read(database) }; }
   finally { readerImages.delete(database); }
   database.exec("COMMIT"); transactionOpen = false;
 } catch (error) { failures.push(error); }
 if (database !== undefined) {
   if (transactionOpen) {
     try { database.exec("ROLLBACK"); } catch (error) { failures.push(error); }
   }
   try { database.close(); }
   catch (error) { throw retainAuthoritySourceClosure([...failures, error], { snapshot, database }); }
 }
 try { snapshot.assertUnchanged(); } catch (error) { failures.push(error); }
 try { snapshot.dispose(); }
 catch (cleanup) {
   const error = failures.length === 0 ? cleanup
     : new AggregateError([...failures, cleanup], "authority-read-and-snapshot-disposal-failed", { cause: cleanup });
   throw retainAuthoritySourceClosure([error], { snapshot });
 }
 if (failures.length === 1) throw failures[0];
 if (failures.some(error => error instanceof AuthoritySourceClosureUnprovedError)) throw retainAuthoritySourceClosure(failures, {});
 if (failures.length > 1) throw new AggregateError(failures, "authority-read-only-failed", { cause: failures[0] });
 if (result === undefined) throw new Error("authority-read-only-result-missing");
 return result.value;
}

const RestoreFenceIndexRow = z.strictObject({ row_key: z.union([z.string(), z.number()]), canonical: z.custom<Uint8Array>(isUint8Array) });

export function createRestoreFenceIndex() {
  const prefix = join(realpathSync(tmpdir()), `${readonlyAuthorityCopyPrefix}${process.pid}-fences-`);
  const path = process.platform === "win32" ? `${prefix}${randomUUID()}` : mkdtempSync(prefix);
  if (process.platform === "win32") createPrivateDirectory(path, { mode: 0o700 });
  const directory = { path };
  let database: DatabaseSync | undefined;
  const dispose = () => {
    if (database !== undefined) {
      try { database.close(); }
      catch (error) { throw retainAuthoritySourceClosure([error], { database, directory }); }
    }
    try { rmSync(path, { recursive: true }); }
    catch (error) { throw retainAuthoritySourceClosure([error], { directory }); }
  };
  try {
    const index = new DatabaseSync(join(path, "fences.sqlite"));
    database = index;
    index.exec(`
      PRAGMA journal_mode=OFF;
      PRAGMA cache_size=-2048;
      PRAGMA cache_spill=ON;
      PRAGMA temp_store=MEMORY;
      CREATE TABLE evidence (table_id INTEGER NOT NULL, canonical BLOB NOT NULL, row_key ANY NOT NULL,
        PRIMARY KEY(table_id,canonical)) STRICT, WITHOUT ROWID;
      BEGIN;
    `);
    const insert = index.prepare("INSERT INTO evidence (table_id,canonical,row_key) VALUES (?,?,?)");
    const rows = index.prepare("SELECT row_key, canonical FROM evidence WHERE table_id=? ORDER BY canonical");
    const read = index.prepare("SELECT row_key FROM evidence WHERE table_id=-1 AND canonical=?");
    const write = index.prepare("INSERT OR REPLACE INTO evidence(table_id,canonical,row_key) VALUES(-1,?,?)");
    const remove = index.prepare("DELETE FROM evidence WHERE table_id=-1 AND canonical=?");
    let sealed = false;
    return Object.freeze({
      readPath(prefix: string) { return read.get(Buffer.from(prefix))?.row_key; },
      writePath(prefix: string, value: string) { write.run(Buffer.from(prefix), value); },
      deletePath(prefix: string) { remove.run(Buffer.from(prefix)); },
      append(tableId: number, rowKey: string | number, canonical: string) {
        insert.run(tableId, Buffer.from(canonical, "utf16le").swap16(), rowKey);
      },
      seal() {
        index.exec("COMMIT; PRAGMA query_only=ON");
        sealed = true;
      },
      *orderedRows(tableId: number) {
        if (!sealed) throw new Error("restore-fence-index-unsealed");
        for (const raw of rows.iterate(tableId)) {
          const { row_key, canonical } = RestoreFenceIndexRow.parse(raw);
          yield { key: row_key, canonical: Buffer.from(canonical).swap16().toString("utf16le") };
        }
      },
      dispose,
    });
  } catch (error) {
    try { dispose(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], "restore-fence-index-setup-failed", { cause: cleanup }); }
    throw error;
  }
}
