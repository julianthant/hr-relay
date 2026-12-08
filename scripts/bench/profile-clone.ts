import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import type { HostConfigFacts } from "../../src/models/config/host-display.js";
import { runtimeProfiles, type RuntimeProfile } from "../../src/models/config/define-runtime-isolation.js";
import type { RuntimeAdmission } from "../../src/backend/storage/admission/admission.js";
import { acquireRuntimeLifetimeLock } from "../../src/backend/storage/admission/lifetime-lock.js";
import { DISPOSABLE_PROFILE_WORKSPACE_ENV, RUNTIME_PROFILE_ENV, workerBootstrapEnvironment } from "../../src/models/config/secrets.js";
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
const isSnapshot = (workspace: string) => dirname(workspace) === tmpRoot() && basename(workspace).startsWith("relay-bench-snapshot-");

async function copyBenchProfile(profile: BenchSource, target: string): Promise<void> {
  const [{ applicationDataWorkspace, disposableProfileWorkspace }, { copyDisposableProfile, rebindControlWorkspace }] = await Promise.all([
    import("../../src/backend/app/config/runtime-isolation.js"), import("../verify/prelogin-rehearsal.js"),
  ]);
  if (disposableProfileWorkspace !== undefined && (!isSnapshot(disposableProfileWorkspace)
    || target.startsWith(join(tmpRoot(), "relay-bench-snapshot-")))) throw new Error("bench-clone-source-refused");
  const source = applicationDataWorkspace(undefined, profile);
  if (disposableProfileWorkspace !== undefined && source !== disposableProfileWorkspace) throw new Error("bench-clone-source-profile-mismatch");
  if (realpathSync(source) !== source) throw new Error("bench-clone-source-refused");
  const lock = await acquireRuntimeLifetimeLock(disposableProfileWorkspace === undefined ? runtimeProfiles[profile].lockPort : 0);
  try {
    copyDisposableProfile(source, target, "tracker");
    rebindControlWorkspace(target, target);
  } finally { await lock.close(); }
}

export async function withBenchProfileClone<T>(profile: BenchSource, run: (workspace: string, retainClone: () => void) => Promise<T>): Promise<T> {
  const workspace = mkdtempSync(join(tmpRoot(), "relay-bench-run-"));
  let retain = false;
  try {
    await copyBenchProfile(profile, workspace);
    await refuseBenchKeychainWrites();
    return await run(workspace, () => { retain = true; });
  } catch (error) {
    retain ||= hasUnprovedSourceClosure(error);
    throw error;
  } finally {
    if (retain) process.stderr.write(`Benchmark clone retained for closure verification at ${workspace}\n`);
    else rmSync(workspace, { recursive: true, force: true });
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
    if (!basename(disposableProfileWorkspace).startsWith("relay-bench-run-") || applicationDataWorkspace(undefined, profile) !== disposableProfileWorkspace) throw new Error("bench-clone-binding-unproved");
    await prepareBenchProfile(disposableProfileWorkspace);
    const passed = await run(disposableProfileWorkspace);
    const code = passed === false ? 1 : 0;
    await reportReadBenchClosure(code);
    process.exitCode = code;
    return;
  }
  const { spawn } = await import("node:child_process");
  await withBenchProfileClone(profile, async (workspace, retainClone) => {
    const child = spawn(process.execPath, ["--import", "tsx", entry, ...process.argv.slice(2)], {
      env: { ...workerBootstrapEnvironment(), [RUNTIME_PROFILE_ENV]: profile, [DISPOSABLE_PROFILE_WORKSPACE_ENV]: workspace },
      stdio: ["inherit", "inherit", "inherit", "ipc"],
    });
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
        child.once("error", reject);
        child.once("close", (code, signal) => resolve({ code, signal }));
      });
      process.exitCode = readBenchChildExit(result, receipt, retainClone);
    } finally {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
    }
  });
}

export async function refuseBenchKeychainWrites(): Promise<void> {
  const { Entry } = await import("@napi-rs/keyring");
  const refuse = (): never => { throw new Error("bench-clone-keychain-write-refused"); };
  Entry.prototype.setPassword = refuse;
  Entry.prototype.deletePassword = refuse;
}

export async function prepareBenchProfile(workspace: string) {
  const [{ upgradeRegisteredPersonStores }, { hostConfigFacts }, { probePrimaryDisplay },
    { hostAwareResolutionEnvironment }, { acquireEntrypointAdmission }] = await Promise.all([
    import("../../src/backend/app/composition/startup-person-stores.js"), import("../../src/models/config/host-display.js"),
    import("../../src/backend/app/host/primary-display.js"), import("../../src/models/config/secrets.js"),
    import("../../src/backend/storage/admission/bootstrap-admission.js"),
  ]);
  const lock = await acquireRuntimeLifetimeLock(0);
  try {
    const host = hostConfigFacts(hostAwareResolutionEnvironment(probePrimaryDisplay));
    await upgradeRegisteredPersonStores(workspace, lock, host);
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
  if (activeProfileId === null) throw new Error("bench-clone-copy-sign-in-required");
  const person = machine.profiles.admitProfile(activeProfileId);
  try {
    const database = openReadOnlyDatabase(join(person.stateRoot, "state.db"), 250);
    try { assertBenchRunsParked(database); } finally { database.close(); }
    rebaseCloneSettings({ person, workspace, host, owner: "bench-clone" });
    return { stateRoot: person.stateRoot, activeProfileId, installationId };
  } finally { person.release(); }
}

const entry = process.argv[1];
if (entry !== undefined && pathToFileURL(entry).href === import.meta.url) {
  const [profile] = z.tuple([z.enum(["development", "staging"]), z.literal("--snapshot")]).parse(process.argv.slice(2));
  process.env[RUNTIME_PROFILE_ENV] = profile;
  const snapshot = mkdtempSync(join(tmpRoot(), "relay-bench-snapshot-"));
  try { await copyBenchProfile(profile, snapshot); }
  catch (error) { rmSync(snapshot, { recursive: true, force: true }); throw error; }
  process.stdout.write(`${snapshot}\n`);
}
