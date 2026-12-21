import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ProfileDatabaseBinding } from "../../../../models/profiles/profile.js";
import { rebuildRuntimeIsolation } from "../../../app/config/runtime-isolation.js";
import { fileStatus } from "../../file-identity.js";
import { requireFixedLayoutProfileClaim, type FixedLayoutProfileClaim } from "../../maintenance/fixed-layout.js";
import { privatePathRejects } from "../../private-path.js";
import { AuthoritySourceClosureUnprovedError, hasUnprovedSourceClosure, retainAuthoritySourceClosure } from "../../source-closure.js";
import type { RuntimeAdmission, StartupPredecessorRepair } from "../admission.js";
import { acquireInstallation, assertInstallationLease, assertStoppedMachineMaintenance, requireStoppedControlProfileInventory, type AuthorityRestoreInput,
  type ExistingAuthorityEvidence, type FreshInitializationWitness, type InstallationLease, type RuntimePair, type StoppedControlProfileInventory } from "../installation.js";
import { LoginAuthorityBackupRequiredError } from "../stopped-login-plan.js";
import { RuntimeLifetimeLock, WorkerRuntimeLifetimeLock, type OfflineMaintenanceOperation } from "../lifetime-lock.js";
import { recordOf, type AdmissionAuthority, type IssueAdmission } from "./admission-record.js";
import { stoppedMaintenanceRestores } from "./machine-lease.js";
import { assertSyntheticDirectory } from "./path-checks.js";

type VerifyExisting = (pair: RuntimePair, inspection: RuntimeAdmission) => ExistingAuthorityEvidence;
type InitializeFresh = (pair: RuntimePair, initialization: RuntimeAdmission) => void;
type ReadLaneInput = Readonly<{ stateRoot: string; path: string; binding: ProfileDatabaseBinding; assertSource: () => void; checkpoint: boolean }>;
type InspectStoppedControl = Readonly<{ inspectOnly: true }>;
type ConvertStoppedControl = Readonly<{ convertPredecessor: true; repairAtStartup?: StartupPredecessorRepair }>;

export interface AdmissionIssuers {
  fromInstallationLease: (lease: InstallationLease) => RuntimeAdmission;
  forReadLane: (input: ReadLaneInput) => RuntimeAdmission;
  forFixedLayoutProfile: (machine: RuntimeAdmission, claim: FixedLayoutProfileClaim) => RuntimeAdmission;
  forStoppedControlInventory: (value: StoppedControlProfileInventory) => RuntimeAdmission;
  acquireStoppedMachineControlMaintenance(workspace: string, lifetime: RuntimeLifetimeLock, options?: InspectStoppedControl): RuntimeAdmission;
  acquireStoppedMachineControlMaintenance(workspace: string, lifetime: RuntimeLifetimeLock, options: ConvertStoppedControl): Promise<RuntimeAdmission>;
  acquireDashboard: (workspace: string, mode: "shared" | "exclusive", lifetime: RuntimeLifetimeLock) => RuntimeAdmission;
  acquireWorker: (workspace: string, lifetime: WorkerRuntimeLifetimeLock) => RuntimeAdmission;
  acquireMachine: (workspace: string, mode: "shared" | "exclusive", lifetime: RuntimeLifetimeLock) => RuntimeAdmission;
  acquireInitial: (workspace: string, lifetime: RuntimeLifetimeLock, verifyExisting: VerifyExisting, initializeFresh: InitializeFresh) => RuntimeAdmission;
  syntheticFixture: (databasePath: string) => RuntimeAdmission;
  syntheticRoots: (stateRoot: string, artifactRoot: string) => RuntimeAdmission;
}

export function createIssuers(issue: IssueAdmission): AdmissionIssuers {
  const issuers: AdmissionIssuers = {
    fromInstallationLease: lease => fromInstallationLease(issue, lease),
    forReadLane: input => forReadLane(issue, input),
    forFixedLayoutProfile: (machine, claim) => forFixedLayoutProfile(issue, machine, claim),
    forStoppedControlInventory: value => forStoppedControlInventory(issue, value),
    acquireStoppedMachineControlMaintenance: stoppedMachineControlIssuer(issue),
    acquireDashboard: (workspace, mode, lifetime) => acquireDashboard(issuers, { workspace, mode, lifetime }),
    acquireWorker: (workspace, lifetime) => acquireWorker(issuers, workspace, lifetime),
    acquireMachine: (workspace, mode, lifetime) => acquireMachine(issuers, { workspace, mode, lifetime }),
    acquireInitial: (workspace, lifetime, verifyExisting, initializeFresh) => acquireInitial(issue, issuers, { workspace, lifetime, verifyExisting, initializeFresh }),
    syntheticFixture: databasePath => syntheticFixture(issue, databasePath),
    syntheticRoots: (stateRoot, artifactRoot) => syntheticRoots(issue, stateRoot, artifactRoot),
  };
  return issuers;
}

function fromInstallationLease(issue: IssueAdmission, lease: InstallationLease): RuntimeAdmission {
  assertInstallationLease(lease);
  const { stateRoot, artifactRoot } = lease.locator;
  return issue({ authority: lease, stateRoot, artifactRoot, authorityDatabasePaths: [join(stateRoot, "state.db")], scope: "installation", mode: lease.mode, locator: lease.locator });
}

function forReadLane(issue: IssueAdmission, input: ReadLaneInput): RuntimeAdmission {
  if (!isAbsolute(input.stateRoot) || resolve(input.path) !== join(resolve(input.stateRoot), "state.db")) throw new Error("read-lane-path-refused");
  const authority: AdmissionAuthority = { assertHeld: input.assertSource, assertProfileRuntime: input.assertSource, release() {} };
  const admission = issue({ authority, stateRoot: input.stateRoot, artifactRoot: input.stateRoot, authorityDatabasePaths: [resolve(input.path)],
    scope: "read-lane", mode: "shared", binding: input.binding });
  recordOf(admission).readLaneCheckpoint = input.checkpoint;
  return admission;
}

function forFixedLayoutProfile(issue: IssueAdmission, machine: RuntimeAdmission, claim: FixedLayoutProfileClaim): RuntimeAdmission {
  const source = requireFixedLayoutProfileClaim(claim, machine);
  const admission = issue({ authority: { assertHeld: source.assertHeld, readInstallationContext: () => machine.readInstallationContext(), release() {} },
    stateRoot: source.stateRoot, artifactRoot: source.artifactRoot, authorityDatabasePaths: [join(source.stateRoot, "state.db")], scope: "profile-layout",
    mode: "exclusive", locator: machine.locator, binding: source.binding, profileParent: machine });
  recordOf(admission).layoutClaim = claim;
  return admission;
}

function forStoppedControlInventory(issue: IssueAdmission, value: StoppedControlProfileInventory): RuntimeAdmission {
  const issued = requireStoppedControlProfileInventory(value);
  const admission = issue({ authority: { assertHeld: issued.assertHeld, readInstallationContext: issued.readInstallationContext,
    retainSourceClosure: issued.retainSourceClosure, release() {} }, stateRoot: issued.stateRoot, artifactRoot: issued.artifactRoot,
  authorityDatabasePaths: [join(issued.stateRoot, "state.db")], scope: "stopped-control-inventory", mode: "exclusive", locator: issued.locator, binding: issued.binding });
  recordOf(admission).stoppedControlInventory = { claim: value, source: issued };
  return admission;
}

function heldCanonical(lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock, workspace: string, kind: typeof RuntimeLifetimeLock | typeof WorkerRuntimeLifetimeLock): string {
  if (!(lifetime instanceof kind)) throw new Error("runtime-lifetime-required");
  lifetime.assertHeld();
  return realpathSync(workspace);
}

function stoppedMachineControlIssuer(issue: IssueAdmission): AdmissionIssuers["acquireStoppedMachineControlMaintenance"] {
  function acquire(workspace: string, lifetime: RuntimeLifetimeLock, options?: InspectStoppedControl): RuntimeAdmission;
  function acquire(workspace: string, lifetime: RuntimeLifetimeLock, options: ConvertStoppedControl): Promise<RuntimeAdmission>;
  function acquire(workspace: string, lifetime: RuntimeLifetimeLock, options?: ConvertStoppedControl | InspectStoppedControl) {
    if (options && "inspectOnly" in options && "convertPredecessor" in options) throw new Error("profile-control-inspection-read-only");
    return options !== undefined && "convertPredecessor" in options
      ? acquireStoppedMachineControlMaintenanceAsync(issue, { workspace, lifetime }, options.repairAtStartup)
      : acquireStoppedMachineControlMaintenance(issue, workspace, lifetime, options);
  }
  return acquire;
}

function beginStoppedMachineControl(workspace: string, lifetime: RuntimeLifetimeLock) {
  const canonical = heldCanonical(lifetime, workspace, RuntimeLifetimeLock);
  lifetime.assertExclusiveWorkspaceTarget(canonical);
  return { workspace: canonical, lifetime, restore: lifetime.beginOfflineMaintenance(canonical) };
}

type StoppedMachine = ReturnType<typeof beginStoppedMachineControl>;
function stoppedMachineLease({ workspace, lifetime, restore }: StoppedMachine) {
  return acquireInstallation(workspace, "exclusive", lifetime, { stoppedControlForward: true, offlineOperation: restore });
}

function stoppedMachineAdmission(issue: IssueAdmission, lease: InstallationLease, restore: OfflineMaintenanceOperation): RuntimeAdmission {
  assertStoppedMachineMaintenance(lease, restore);
  stoppedMaintenanceRestores.set(lease, restore);
  return fromInstallationLease(issue, lease);
}

function failStoppedMachineControl(stopped: StoppedMachine, lease: InstallationLease | undefined, error: unknown): never {
  const { restore, lifetime } = stopped;
  if (hasUnprovedSourceClosure(error)) {
    lifetime.retainSourceClosure(error);
    throw retainAuthoritySourceClosure([error], { restore, admission: lease });
  }
  try {
    restore.release();
    lease?.release();
  }
  catch (cleanup) {
    const failure = retainAuthoritySourceClosure([error, cleanup], { restore, admission: lease });
    lifetime.retainSourceClosure(failure);
    throw failure;
  }
  throw error;
}

function acquireStoppedMachineControlMaintenance(issue: IssueAdmission, workspace: string, lifetime: RuntimeLifetimeLock, inspection?: InspectStoppedControl): RuntimeAdmission {
  if (inspection?.inspectOnly) {
    const inspected = acquireInstallation(heldCanonical(lifetime, workspace, RuntimeLifetimeLock), "inspection", lifetime);
    const { locator } = inspected;
    try {
      return issue({ authority: inspected, inspection: inspected, locator, stateRoot: locator.stateRoot, artifactRoot: locator.artifactRoot,
        authorityDatabasePaths: [], scope: "stopped-control-inspection", mode: "exclusive" });
    } catch (error) { return failStoppedMachineControl({ workspace, lifetime, restore: inspected.operation }, undefined, error); }
  }
  const stopped = beginStoppedMachineControl(workspace, lifetime);
  let lease: InstallationLease | undefined;
  try {
    lease = stoppedMachineLease(stopped);
    return stoppedMachineAdmission(issue, lease, stopped.restore);
  } catch (error) { return failStoppedMachineControl(stopped, lease, error); }
}

function inspectStoppedMachineLease(stopped: StoppedMachine) {
  try { return { lease: stoppedMachineLease(stopped) } as const; }
  catch (error) {
    if (!(error instanceof LoginAuthorityBackupRequiredError)) throw error;
    return { plan: error.prepare() } as const;
  }
}

async function acquireStoppedMachineControlMaintenanceAsync(issue: IssueAdmission,
  { workspace, lifetime }: Readonly<{ workspace: string; lifetime: RuntimeLifetimeLock }>, repairAtStartup?: StartupPredecessorRepair): Promise<RuntimeAdmission> {
  let stopped = beginStoppedMachineControl(workspace, lifetime);
  let lease: InstallationLease | undefined;
  try {
    while (lease === undefined) {
      const attempt = inspectStoppedMachineLease(stopped);
      if (attempt.lease !== undefined) {
        lease = attempt.lease;
        break;
      }
      const { repairOrConvertPredecessor } = await import("./predecessor-repair.js");
      const successor = await repairOrConvertPredecessor(issue, { ...stopped, plan: attempt.plan }, repairAtStartup);
      if (successor !== undefined) stopped = { ...stopped, restore: successor };
      else lease = stoppedMachineLease(stopped);
    }
    return stoppedMachineAdmission(issue, lease, stopped.restore);
  } catch (error) { return failStoppedMachineControl(stopped, lease, error); }
}

type AcquireInput = Readonly<{ workspace: string; mode: "shared" | "exclusive"; lifetime: RuntimeLifetimeLock }>;
function acquireDashboard(issuers: AdmissionIssuers, input: AcquireInput): RuntimeAdmission {
  const { mode, lifetime } = input;
  const canonical = heldCanonical(lifetime, input.workspace, RuntimeLifetimeLock);
  if (!existsSync(join(canonical, ".tracker", "control", "installation.json"))) return issuers.acquireMachine(canonical, mode, lifetime);
  const lease = mode === "exclusive" ? acquireInstallation(canonical, "exclusive", lifetime) : acquireInstallation(canonical, "shared", lifetime);
  try { lease.requiresFlatStoreMigration(); return issuers.fromInstallationLease(lease); }
  catch (error) {
    if (error instanceof AuthoritySourceClosureUnprovedError) throw retainAuthoritySourceClosure([error], { admission: lease });
    try { lease.release(); }
    catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission: lease }); }
    throw error;
  }
}

function acquireWorker(issuers: AdmissionIssuers, workspace: string, lifetime: WorkerRuntimeLifetimeLock): RuntimeAdmission {
  const canonical = heldCanonical(lifetime, workspace, WorkerRuntimeLifetimeLock);
  return issuers.fromInstallationLease(acquireInstallation(canonical, "shared", lifetime, { machine: true, readonlyControl: true }));
}

function acquireMachine(issuers: AdmissionIssuers, input: AcquireInput): RuntimeAdmission {
  const { mode, lifetime } = input;
  const canonical = heldCanonical(lifetime, input.workspace, RuntimeLifetimeLock);
  const control = join(canonical, ".tracker/control/installation.json");
  if (fileStatus(control, true) === undefined) {
    const lease = acquireInstallation(canonical, "exclusive", lifetime, { machine: true, defaultPair: {
      stateRoot: resolve(canonical, rebuildRuntimeIsolation.stateRoot), artifactRoot: resolve(canonical, rebuildRuntimeIsolation.artifactRoot),
    } });
    if (mode === "exclusive") return issuers.fromInstallationLease(lease);
    lease.release();
  }
  const lease = mode === "exclusive" ? acquireInstallation(canonical, "exclusive", lifetime, { machine: true })
    : acquireInstallation(canonical, "shared", lifetime, { machine: true });
  return issuers.fromInstallationLease(lease);
}

type InitialInput = Readonly<{ workspace: string; lifetime: RuntimeLifetimeLock; verifyExisting: VerifyExisting; initializeFresh: InitializeFresh }>;

function acquireInitial(issue: IssueAdmission, issuers: AdmissionIssuers, input: InitialInput): RuntimeAdmission {
  const { lifetime, verifyExisting, initializeFresh } = input;
  const canonical = heldCanonical(lifetime, input.workspace, RuntimeLifetimeLock);
  const defaults = Object.freeze({
    stateRoot: resolve(canonical, rebuildRuntimeIsolation.stateRoot),
    artifactRoot: resolve(canonical, rebuildRuntimeIsolation.artifactRoot),
  });
  const lease = acquireInstallation(canonical, "exclusive", lifetime, {
    defaultPair: defaults,
    verifyExisting: pair => {
      const inspection = issue({ authority: { assertHeld: () => lifetime.assertWorkspace(canonical), release() {} }, stateRoot: pair.stateRoot,
        artifactRoot: pair.artifactRoot, authorityDatabasePaths: [join(pair.stateRoot, "state.db")], scope: "adoption-inspection", mode: "exclusive" });
      try { return verifyExisting(pair, inspection); }
      finally { inspection.release(); }
    },
    initializeFresh: (witness: FreshInitializationWitness) => { initializeFreshPair(issue, witness, initializeFresh); },
  });
  return issuers.fromInstallationLease(lease);
}

function initializeFreshPair(issue: IssueAdmission, witness: FreshInitializationWitness, initializeFresh: InitializeFresh): void {
  const initialization = issue({ authority: { assertHeld: () => witness.assertHeld(), release() {} }, stateRoot: witness.pair.stateRoot,
    artifactRoot: witness.pair.artifactRoot, authorityDatabasePaths: [join(witness.pair.stateRoot, "state.db")], scope: "adoption-initialization", mode: "exclusive" });
  try {
    const completed: unknown = initializeFresh(witness.pair, initialization);
    if (completed !== undefined) throw new Error("runtime-admission: fresh initialization must complete synchronously");
  }
  finally { initialization.release(); }
}

function assertSyntheticFixtureDatabase(databasePath: string): void {
  assertSyntheticDirectory(dirname(databasePath));
  const file = fileStatus(databasePath, true);
  if (file !== undefined && (!file.isFile() || file.isSymbolicLink() || (file.nlink !== 1 && file.nlink !== 1n)
    || privatePathRejects(databasePath, file, "group-write"))) {
    throw new Error("runtime-admission: unsafe synthetic fixture database");
  }
  const components = databasePath.split(/[\\/]/u);
  if (components.some((part, index) => part === ".tracker" && components[index + 1] === "control")) {
    throw new Error("runtime-admission: fixture overlaps installation control");
  }
  for (const forbidden of [".runtime-owner.json", ".runtime-source-fence.json"]) {
    if (components.includes(forbidden)) throw new Error("runtime-admission: fixture overlaps installation control");
  }
}

function syntheticFixture(issue: IssueAdmission, databasePath: string): RuntimeAdmission {
  if (databasePath !== ":memory:") assertSyntheticFixtureDatabase(databasePath);
  const stateRoot = databasePath === ":memory:" ? ":memory:" : dirname(databasePath);
  const artifactRoot = databasePath === ":memory:" ? ":memory:" : join(stateRoot, "artifacts");
  return issue({ authority: { assertHeld() {}, release() {} }, stateRoot, artifactRoot, authorityDatabasePaths: [databasePath], scope: "synthetic", mode: "synthetic" });
}

function syntheticRoots(issue: IssueAdmission, stateRoot: string, artifactRoot: string): RuntimeAdmission {
  assertSyntheticDirectory(stateRoot);
  assertSyntheticDirectory(artifactRoot);
  return issue({ authority: { assertHeld() {}, release() {} }, stateRoot, artifactRoot, authorityDatabasePaths: [join(stateRoot, "state.db")], scope: "synthetic", mode: "synthetic" });
}

export type RecoveryRestoreInput = Readonly<{ workspace: string; lifetime: RuntimeLifetimeLock; operationId: string; restore: OfflineMaintenanceOperation }>;

export function acquireRecoveryRestore(issuers: AdmissionIssuers, input: RecoveryRestoreInput): Readonly<{ admission: RuntimeAdmission; input: AuthorityRestoreInput }> {
  const { operationId, restore } = input;
  const lease = acquireInstallation(input.workspace, "exclusive", input.lifetime, { offlineOperation: restore, recoverAuthorityRestore: { operationId, restoreAdmission: restore } });
  try {
    const admission = issuers.fromInstallationLease(lease);
    return Object.freeze({ admission: admission.restore.resumeProfileAuthorityRestore(operationId, restore), input: lease.readAuthorityRestore(operationId) });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) throw retainAuthoritySourceClosure([error], { admission: lease, restore });
    try { restore.release(); lease.release(); }
    catch (cleanup) { throw retainAuthoritySourceClosure([error, cleanup], { admission: lease, restore }); }
    throw error;
  }
}
