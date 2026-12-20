import { assertMaintenanceCustodyAvailable } from "../../maintenance/custody-availability.js";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { outermostOperationProof, withPrivateFileLock, type PrivateFileLock } from "../../configuration/credential-safe-file.js";
import { assertSourceClosuresProved, hasUnprovedSourceClosure, rememberUnprovedSourceClosure } from "../../source-closure.js";
import {
  assertOfflineMaintenanceOperation, isOfflineMaintenanceOperationActive, OfflineMaintenanceOperationUnavailableError,
  RuntimeLifetimeLock, type OfflineMaintenanceOperation, type WorkerRuntimeLifetimeLock,
} from "../lifetime-lock.js";
import { assertNoOldBuildRuntimeArtifacts, assertNoSymlinkComponents } from "../process-root.js";
import { fail, privateDirectory } from "./control-files.js";
import type { InstallationLease, InstallationLeaseIdentity, InstallationMode } from "./installation-types.js";
import { readInstallation, type InstallationLocator } from "./locator-records.js";
import { CONTROL, fixedLockRoot } from "./root-ownership.js";

type LocalAdmission = Readonly<{ mode: InstallationMode }>;
const installationAdmissions = new Map<string, Set<LocalAdmission>>();
const issuedLeases = new WeakSet<object>();

type LeaseConditions = Readonly<{
  control: string;
  workspace: string;
  mode: InstallationMode;
  lifetime: RuntimeLifetimeLock | WorkerRuntimeLifetimeLock;
  options: Readonly<{ offlineOperation?: OfflineMaintenanceOperation; readonlyControl?: true }> | undefined;
}>;

type LeaseMembership = Readonly<{
  localAdmission: LocalAdmission;
  admissions: Set<LocalAdmission>;
  releaseExclusive: (() => void) | undefined;
}>;

type ProofInvalidation = Readonly<{ before(): void; after(): void }>;

export function hasLocalAdmission(control: string): boolean {
  return (installationAdmissions.get(control)?.size ?? 0) !== 0;
}

export function assertLoginUpgradeCustody(control: string, owner?: { lease: InstallationLease; restore: OfflineMaintenanceOperation }) {
  if (owner) {
    const { lease, restore } = owner;
    assertIssuedInstallationLease(lease);
    lease.assertOfflineMaintenance(restore);
    if (lease.mode !== "exclusive" || resolve(lease.readInstallationContext().workspace, CONTROL) !== control
      || installationAdmissions.get(control)?.size !== 1) fail("profile-login-upgrade-admission-busy");
  } else if (hasLocalAdmission(control)) fail("profile-login-upgrade-admission-busy");
  assertMaintenanceCustodyAvailable("schema-upgrade");
}

export function withInstallationControl<T>(control: string, callback: (held: PrivateFileLock) => T): T {
  privateDirectory(control);
  return withPrivateFileLock(control, ".installation-mutation.lock", callback);
}

export function assertRestoreHeld(workspace: string, operation: OfflineMaintenanceOperation | undefined): void {
  if (operation === undefined) fail("offline-maintenance-unissued");
  assertOfflineMaintenanceOperation(operation, workspace);
  assertNoOldBuildRuntimeArtifacts(workspace);
}

export function issueInstallationLease<T extends InstallationLeaseIdentity>(value: T): T {
  issuedLeases.add(value);
  return value;
}

export function assertIssuedInstallationLease(value: InstallationLeaseIdentity): void {
  if (!issuedLeases.has(value)) fail("unissued installation lease");
  value.assertHeld();
}

class InstallationCustody {
  readonly resolvedLocator: InstallationLocator;
  readonly publicLocator: InstallationLocator;
  readonly #conditions: LeaseConditions;
  readonly #membership: LeaseMembership;
  readonly #sourceFailures = new Set<unknown>();
  #offlineOperation: OfflineMaintenanceOperation | undefined;
  #released = false;

  constructor(conditions: LeaseConditions, membership: LeaseMembership, resolvedLocator: InstallationLocator) {
    this.#conditions = conditions;
    this.#membership = membership;
    this.#offlineOperation = conditions.options?.offlineOperation;
    this.resolvedLocator = Object.freeze({ ...resolvedLocator });
    this.publicLocator = Object.freeze({ ...this.resolvedLocator });
  }

  retainSourceClosure = (error: unknown): void => {
    if (rememberUnprovedSourceClosure(this.#sourceFailures, error)) this.#conditions.lifetime.retainSourceClosure(error);
  };

  assertHeld = (): void => {
    const { lifetime, workspace, mode } = this.#conditions;
    lifetime.assertWorkspace(workspace);
    if (mode === "exclusive") {
      if (!(lifetime instanceof RuntimeLifetimeLock)) fail("exclusive-root-lifetime-required");
      lifetime.assertExclusiveWorkspace(workspace);
    }
    if (this.#released) fail("installation lease released");
    const { admissions, localAdmission } = this.#membership;
    if (!admissions.has(localAdmission)) fail("installation admission released");
  };

  assertLocalRestoreHeld = (operation: OfflineMaintenanceOperation | undefined): void => {
    const { lifetime, workspace } = this.#conditions;
    assertRestoreHeld(workspace, operation);
    if (!(lifetime instanceof RuntimeLifetimeLock) || operation === undefined) fail("offline-maintenance-exclusive-root-required");
    lifetime.assertOfflineMaintenance(operation, workspace);
  };

  beginOfflineMaintenance = (): OfflineMaintenanceOperation => {
    this.assertHeld();
    const { mode, lifetime, workspace } = this.#conditions;
    if (mode !== "exclusive" || !(lifetime instanceof RuntimeLifetimeLock)) fail("offline-maintenance-exclusive-root-required");
    if (this.#offlineOperation !== undefined && isOfflineMaintenanceOperationActive(this.#offlineOperation)) {
      throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-busy");
    }
    this.#offlineOperation = lifetime.beginOfflineMaintenance(workspace);
    return this.#offlineOperation;
  };

  offlineMaintenanceOperation = (): OfflineMaintenanceOperation => {
    this.assertHeld();
    if (this.#offlineOperation === undefined) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
    assertOfflineMaintenanceOperation(this.#offlineOperation, this.#conditions.workspace);
    return this.#offlineOperation;
  };

  assertOfflineMaintenance = (operation: OfflineMaintenanceOperation): void => {
    this.assertHeld();
    if (this.#offlineOperation !== operation) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
    assertOfflineMaintenanceOperation(operation, this.#conditions.workspace);
  };

  assertFixedProcessLockRoot = (workspaceRoot: string, processLockRoot: string): void => {
    this.assertHeld();
    const { control, workspace } = this.#conditions;
    if (resolve(workspaceRoot) !== workspace || realpathSync(workspaceRoot) !== workspace
      || processLockRoot !== fixedLockRoot(workspace)) fail("fixed process lock root does not match installation");
    assertNoSymlinkComponents(processLockRoot);
    privateDirectory(processLockRoot);
    if (readInstallation(control, workspace).installationId !== this.resolvedLocator.installationId) {
      fail("fixed process lock installation changed");
    }
  };

  readInstallationContext = (): Readonly<{ workspace: string; locator: InstallationLocator }> => {
    this.assertHeld();
    return Object.freeze({ workspace: this.#conditions.workspace, locator: this.publicLocator });
  };

  mutate<T>(callback: (held: PrivateFileLock) => T, proof: ProofInvalidation): T {
    this.assertHeld();
    const { control, options } = this.#conditions;
    if (options?.readonlyControl === true) fail("worker-machine-control-read-only");
    outermostOperationProof()?.slots.delete("symlink-free");
    proof.before();
    try { return withInstallationControl(control, callback); }
    catch (error) { this.retainSourceClosure(error); throw error; }
    finally { proof.after(); }
  }

  release = (): void => {
    assertSourceClosuresProved(this.#sourceFailures);
    if (this.#released) return;
    this.assertHeld();
    if (this.#offlineOperation !== undefined && isOfflineMaintenanceOperationActive(this.#offlineOperation)) {
      throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-busy");
    }
    const { admissions, localAdmission, releaseExclusive } = this.#membership;
    admissions.delete(localAdmission);
    if (admissions.size === 0) installationAdmissions.delete(this.#conditions.control);
    releaseExclusive?.();
    this.#released = true;
  };
}

export function openLeaseCustody(conditions: LeaseConditions, resolveLocator: () => InstallationLocator): InstallationCustody {
  const { control, mode, lifetime, workspace, options } = conditions;
  const offlineOperation = options?.offlineOperation;
  const localAdmission: LocalAdmission = Object.freeze({ mode });
  const releaseExclusive = mode === "exclusive" && lifetime instanceof RuntimeLifetimeLock
    ? lifetime.retainExclusiveAdmission(workspace, offlineOperation) : undefined;
  let locator: InstallationLocator;
  try {
    locator = withInstallationControl(control, () => {
      const peers = [...(installationAdmissions.get(control) ?? [])];
      if (peers.some(peer => mode === "exclusive" || peer.mode === "exclusive")) fail("installation lease busy");
      return resolveLocator();
    });
  } catch (error) {
    if (hasUnprovedSourceClosure(error)) lifetime.retainSourceClosure(error);
    else releaseExclusive?.();
    throw error;
  }
  const admissions = installationAdmissions.get(control) ?? new Set<LocalAdmission>();
  admissions.add(localAdmission);
  installationAdmissions.set(control, admissions);
  return new InstallationCustody(conditions, { localAdmission, admissions, releaseExclusive }, locator);
}
