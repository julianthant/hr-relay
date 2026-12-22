import { BenchResultError } from "./bench-result.js";
import { benchSnapshot, inBenchWorkspace, runSeededClone } from "./bench-workspace.js";
import { benchDirectory, launchReadBench } from "./profile-launch.js";
import { SEEDED_STORE_PREFIX } from "./seeded-store-binding.js";
import { closeSync, constants, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import type { HostConfigFacts } from "../../src/models/config/host-display.js";
import { runtimeProfiles, type RuntimeProfile } from "../../src/models/config/define-runtime-isolation.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { acquireRuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV } from "../../src/models/config/secrets.js";
import { hasUnprovedSourceClosure } from "../../src/backend/storage/source-closure.js";

type BenchSource = Exclude<RuntimeProfile, "production">;

export function assertBenchRunsParked(database: Pick<DatabaseSync, "prepare">): void {
  const runnable = database.prepare(`SELECT 1 FROM runs
    WHERE state IS NOT 'terminal' AND (dry_run IS NOT 1
      OR (state NOT IN ('parked-gate', 'parked-write')
        AND (state IS NOT 'queued' OR pause_state IS NOT 'paused')))
    LIMIT 1`).get();
  if (runnable !== undefined) throw new Error("bench-clone-runnable-or-live-run");
}

const tmpRoot = () => realpathSync(tmpdir());
const RunCopyPrefix = "relay-bench-run-";
const SnapshotCopyPrefix = "relay-bench-snapshot-";
const isSnapshot = (workspace: string) => dirname(workspace) === tmpRoot() && basename(workspace).startsWith(SnapshotCopyPrefix);
const BenchOwnerSchema = z.strictObject({ pid: z.int().min(1).max(2_147_483_647) });

const ownerPath = (workspace: string) => `${workspace}.owner.json`;
const retainedOwnerPath = (workspace: string) => `${workspace}.retained.json`;

function makeBenchCopy(prefix: string): string {
  const root = tmpRoot();
  reapDeadBenchRuns(root);
  const workspace = mkdtempSync(join(root, prefix));
  try {
    writeFileSync(ownerPath(workspace), JSON.stringify({ pid: process.pid }), { flag: "wx", mode: 0o600 });
    return workspace;
  } catch (error) {
    rmSync(workspace, { recursive: true, force: true });
    throw error;
  }
}

function removeBenchCopy(workspace: string, record: string): void {
  rmSync(workspace, { recursive: true, force: true });
  rmSync(record, { force: true });
}

function isOwnedDirectory(workspace: string): boolean {
  const stat = lstatSync(workspace, { throwIfNoEntry: false });
  return stat?.isDirectory() === true && (process.getuid === undefined || stat.uid === process.getuid());
}

function readBenchOwner(record: string): number {
  const fd = openSync(record, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 32 || (process.getuid !== undefined && stat.uid !== process.getuid())) {
      throw new Error("bench-copy-owner-record-refused");
    }
    return BenchOwnerSchema.parse(JSON.parse(readFileSync(fd, "utf8"))).pid;
  } finally { closeSync(fd); }
}

function benchOwnerIsDead(pid: number): boolean {
  try { process.kill(pid, 0); return false; }
  catch (error) {
    if (error instanceof Error && "code" in error) {
      if (error.code === "ESRCH") return true;
      if (error.code === "EPERM") return false;
    }
    throw error;
  }
}

function reapDeadBenchRuns(root: string): void {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(RunCopyPrefix)) continue;
    const workspace = join(root, entry.name);
    const retained = retainedOwnerPath(workspace);
    if (!isOwnedDirectory(workspace) || lstatSync(retained, { throwIfNoEntry: false }) !== undefined) continue;
    const record = ownerPath(workspace);
    let dead: boolean;
    try { dead = benchOwnerIsDead(readBenchOwner(record)); }
    catch {
      if (isOwnedDirectory(workspace) && lstatSync(retained, { throwIfNoEntry: false }) === undefined) {
        process.stderr.write(`Benchmark clone owner unproved at ${workspace}\n`);
      }
      continue;
    }
    if (dead && lstatSync(retained, { throwIfNoEntry: false }) === undefined) removeBenchCopy(workspace, record);
  }
}

function releaseBenchCopy(workspace: string): void {
  const name = basename(workspace);
  const snapshot = name.startsWith(SnapshotCopyPrefix);
  if (workspace !== join(tmpRoot(), name) || (!snapshot && !name.startsWith(RunCopyPrefix)) || !isOwnedDirectory(workspace)) {
    throw new Error(`bench-copy-release-path-refused: ${workspace}`);
  }
  if (snapshot) {
    removeBenchCopy(workspace, ownerPath(workspace));
    return;
  }
  const retained = retainedOwnerPath(workspace);
  if (lstatSync(retained, { throwIfNoEntry: false }) === undefined) {
    if (!benchOwnerIsDead(readBenchOwner(ownerPath(workspace)))) throw new Error(`bench-copy-owner-live: ${workspace}`);
    throw new Error(`bench-copy-release-run-not-retained: ${workspace}`);
  }
  if (!benchOwnerIsDead(readBenchOwner(retained))) throw new Error(`bench-copy-owner-live: ${workspace}`);
  removeBenchCopy(workspace, retained);
}

async function copyBenchProfile(profile: BenchSource, target: string): Promise<void> {
  const [{ applicationDataWorkspace, disposableProfileWorkspace }, { copyDisposableProfile, rebindControlWorkspace }] = await Promise.all([
    import("../../src/backend/app/config/runtime-isolation.js"), import("../verify/prelogin-rehearsal.js"),
  ]);
  if (disposableProfileWorkspace !== undefined) throw new Error("bench-clone-source-refused");
  const snapshot = isSnapshot(target);
  const source = snapshot ? applicationDataWorkspace(undefined, profile) : benchSnapshot();
  if (!snapshot) readBenchOwner(ownerPath(source));
  if (realpathSync(source) !== source) throw new Error("bench-clone-source-refused");
  const lock = await acquireRuntimeLifetimeLock(snapshot ? runtimeProfiles[profile].lockPort : 0);
  try {
    copyDisposableProfile(source, target, "tracker");
    rebindControlWorkspace(target, target);
  } finally { await lock.close(); }
}

type PreparedProfile = Awaited<ReturnType<typeof prepareBenchProfile>>;
type CloneRun<T> = (workspace: string, retain: () => void) => Promise<T>;
type PreparedRun<T> = (workspace: string, retain: () => void, prepared: PreparedProfile) => Promise<T>;
export function withBenchClone<T>(source: BenchSource, run: PreparedRun<T>, observe?: UpgradeObserver): Promise<T>;
export function withBenchClone<T>(input: { source: "seed" | BenchSource; run: CloneRun<T> }): Promise<T>;
export function withBenchClone<T>(...args: [BenchSource, PreparedRun<T>, UpgradeObserver?] | [{ source: "seed" | BenchSource; run: CloneRun<T> }]): Promise<T> {
  delete process.env[DISPOSABLE_PROFILE_WORKSPACE_ENV];
  if (args.length === 1) {
    const { source, run } = args[0];
    return source === "seed" ? runSeededClone(benchDirectory(SEEDED_STORE_PREFIX), run) : withBenchCopy(source, run);
  }
  const [source, run, observe] = args;
  return withBenchCopy(source, async (workspace, retain) => run(workspace, retain, await prepareBenchProfile(workspace, observe)));
}

async function withBenchCopy<T>(profile: BenchSource, run: (workspace: string, retainClone: () => void) => Promise<T>): Promise<T> {
  const workspace = makeBenchCopy(RunCopyPrefix);
  let retain = false;
  const retainClone = () => {
    if (retain) return;
    retain = true;
    renameSync(ownerPath(workspace), retainedOwnerPath(workspace));
  };
  try {
    await copyBenchProfile(profile, workspace);
    await refuseBenchKeychainWrites();
    return await inBenchWorkspace(workspace, () => run(workspace, retainClone));
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) retainClone();
    throw error;
  } finally {
    if (retain) {
      const quotedPath = workspace.replaceAll("'", "'\\''");
      process.stderr.write(`Benchmark clone retained for closure verification. Release after verification with: node --import tsx scripts/bench/profile-clone.ts --release '${quotedPath}'\n`);
    } else removeBenchCopy(workspace, ownerPath(workspace));
  }
}

const ReadBenchClosedSchema = z.strictObject({ kind: z.literal("read-bench-closed"), code: z.union([z.literal(0), z.literal(1)]) });
type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

export function readBenchChildExit(exit: ChildExit, receipt: 0 | 1 | undefined, retainClone: () => void): number {
  const { code, signal } = exit;
  if (signal !== null || code !== receipt) retainClone();
  if (signal !== null || code === null) throw new Error("bench-clone-child-interrupted");
  if (code === 0 && receipt !== 0) throw new Error("bench-clone-closure-unproved");
  return code;
}

async function reportReadBenchClosure(code: 0 | 1): Promise<void> {
  const send = process.send?.bind(process);
  if (send === undefined) throw new Error("bench-clone-closure-channel-required");
  await new Promise<void>((resolve, reject) => {
    send({ kind: "read-bench-closed", code }, error => error === null ? resolve() : reject(error));
  });
}

export async function runReadBenchOnClone(
  profile: BenchSource, entry: string, run: (workspace: string) => Promise<void | boolean>,
): Promise<void> {
  const { applicationDataWorkspace, disposableProfileWorkspace } = await import("../../src/backend/app/config/runtime-isolation.js");
  if (disposableProfileWorkspace !== undefined && !isSnapshot(disposableProfileWorkspace)) {
    if (!basename(disposableProfileWorkspace).startsWith(RunCopyPrefix) || applicationDataWorkspace(undefined, profile) !== disposableProfileWorkspace) throw new Error("bench-clone-binding-unproved");
    if (!process.send) throw new Error("bench-clone-closure-channel-required");
    const passed = await inBenchWorkspace(disposableProfileWorkspace, async () => {
      await prepareBenchProfile(disposableProfileWorkspace);
      try { return await run(disposableProfileWorkspace); }
      catch (error) {
        if (!(error instanceof BenchResultError)) throw error;
        process.stderr.write(`${error.message}\n`);
        return false;
      }
    });
    const code = passed === false ? 1 : 0;
    await reportReadBenchClosure(code);
    process.exitCode = code;
    return;
  }
  await withBenchClone({ source: profile, run: async (workspace, retainClone) => {
    const child = launchReadBench(entry, workspace, profile);
    let receipt: 0 | 1 | undefined;
    child.on("message", (message: unknown) => {
      const parsed = ReadBenchClosedSchema.safeParse(message);
      if (parsed.success) receipt = parsed.data.code;
    });
    const stop = () => { child.kill("SIGTERM"); };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    try {
      const result = await new Promise<ChildExit>((resolve, reject) => {
        child.once("error", error => {
          if (child.pid !== undefined) retainClone();
          reject(error);
        });
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      process.exitCode = readBenchChildExit(result, receipt, retainClone);
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  } });
}

export async function refuseBenchKeychainWrites(): Promise<void> {
  const { Entry } = await import("@napi-rs/keyring");
  const refuse = (): never => { throw new Error("bench-clone-keychain-write-refused"); };
  Entry.prototype.setPassword = refuse;
  Entry.prototype.deletePassword = refuse;
}

export type UpgradeObserver = (workspace: string, lock: Awaited<ReturnType<typeof acquireRuntimeLifetimeLock>>) => Promise<() => void>;

async function prepareBenchProfile(workspace: string, observe?: UpgradeObserver) {
  const [{ upgradeRegisteredPersonStores }, { hostConfigFacts }, { probePrimaryDisplay },
    { hostAwareResolutionEnvironment }, { acquireEntrypointAdmission }] = await Promise.all([
    import("../../src/backend/app/composition/startup-person-stores.js"), import("../../src/models/config/host-display.js"),
    import("../../src/backend/app/host/primary-display.js"), import("../../src/models/config/secrets.js"),
    import("../../src/backend/storage/admission/bootstrap-admission.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const host = hostConfigFacts(hostAwareResolutionEnvironment(probePrimaryDisplay));
    const upgraded = await observe?.(workspace, lock);
    await upgradeRegisteredPersonStores(workspace, lock, host);
    upgraded?.();
    const machine = acquireEntrypointAdmission(workspace, "exclusive", lock);
    try { return await inspectBenchProfile(machine, workspace, host); }
    finally { machine.release(); }
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) lock.retainSourceClosure(error);
    throw error;
  } finally { await lock.close(); }
}

async function inspectBenchProfile(machine: RuntimeAdmission, workspace: string, host: HostConfigFacts) {
  const { openReadOnlyDatabase } = await import("../../src/backend/storage/sqlite/readonly-authority-snapshot.js");
  const { rebaseCloneSettings } = await import("../verify/disposable-clone-settings.js");
  const { activeProfileId, installationId } = machine.readProfileRegistry();
  if (activeProfileId === null) throw new Error("bench-clone-copy-workspace-required");
  const person = machine.profiles.admitProfile(activeProfileId);
  try {
    const database = openReadOnlyDatabase(join(person.stateRoot, "state.db"), 250);
    try { assertBenchRunsParked(database); } finally { database.close(); }
    const outside = rebaseCloneSettings({ person, workspace, host, owner: "bench-clone" });
    return { stateRoot: person.stateRoot, activeProfileId, installationId, outside };
  } finally { person.release(); }
}

const entry = process.argv[1];
if (entry !== undefined && pathToFileURL(entry).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args[0] === "--release") {
    const [, workspace] = z.tuple([z.literal("--release"), z.string().min(1)]).parse(args);
    releaseBenchCopy(workspace);
  } else {
    const [profile] = z.tuple([z.enum(["development", "staging"]), z.literal("--snapshot")]).parse(args);
    process.env[RUNTIME_PROFILE_ENV] = profile;
    const snapshot = makeBenchCopy(SnapshotCopyPrefix);
    try { await copyBenchProfile(profile, snapshot); }
    catch (error) { removeBenchCopy(snapshot, ownerPath(snapshot)); throw error; }
    process.stdout.write(`${snapshot}\n`);
  }
}
