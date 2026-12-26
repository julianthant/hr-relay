import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createServer, Server } from "node:net";
import { resolve as resolvePath } from "node:path";
import { z } from "zod";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { assertSourceClosuresProved } from "../source-closure.js";
import type { FixedLayoutPublication } from "./installation.js";
import { RuntimeLifetimeLockReleasedError } from "./worker-lifetime-lock.js";
import { LifetimeState, ListenerLifetime, OfflineMaintenanceOperationUnavailableError, type OfflineMaintenanceOperation } from "./listener-lifetime.js";

export { OfflineMaintenanceOperationUnavailableError, type OfflineMaintenanceOperation } from "./listener-lifetime.js";
export * from "./worker-lifetime-lock.js";

export class RuntimeAlreadyRunningError extends Error {
  readonly code = "RUNTIME_ALREADY_RUNNING";
  constructor(cause: unknown) {
    super(ERROR_CATALOG.RUNTIME_ALREADY_RUNNING.text, { cause });
    this.name = "RuntimeAlreadyRunningError";
  }
}

const maintenanceToken = Symbol("stopped-maintenance");

class StoppedMaintenance {
  readonly operationId = randomUUID();
  readonly #root: RuntimeLifetimeLock;
  readonly #workspace: string;
  readonly #release: () => void;
  #consumed = false;
  #expired = false;

  constructor(token: typeof maintenanceToken, root: RuntimeLifetimeLock, workspace: string, release: () => void) {
    if (token !== maintenanceToken) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
    this.#root = root;
    this.#workspace = workspace;
    this.#release = release;
    Object.freeze(this);
  }

  static active(operation: OfflineMaintenanceOperation): operation is StoppedMaintenance {
    return typeof operation === "object" && operation !== null && #root in operation && !operation.#expired;
  }

  static workspace(operation: OfflineMaintenanceOperation): string {
    if (!StoppedMaintenance.active(operation)) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
    operation.#root.assertOfflineMaintenance(operation, operation.#workspace);
    return operation.#workspace;
  }

  static ownedBy(operation: OfflineMaintenanceOperation, root: RuntimeLifetimeLock, workspace: string): boolean {
    return StoppedMaintenance.active(operation) && operation.#root === root && operation.#workspace === workspace;
  }

  readonly assertHeld = (): void => { StoppedMaintenance.workspace(this); };
  readonly assertAvailable = (): void => {
    this.assertHeld();
    if (this.#consumed) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-already-consumed");
  };
  readonly consume = (): void => { this.assertAvailable(); this.#consumed = true; };
  readonly release = (): void => {
    if (this.#expired) return;
    this.assertHeld();
    this.#release();
    this.#expired = true;
  };
}

type MaintenanceSlot = Readonly<{ changed: Promise<void>; finish: () => void }>;

function issueMaintenance(root: RuntimeLifetimeLock, state: LifetimeState, workspace: string, slot: MaintenanceSlot): OfflineMaintenanceOperation {
  const operation: OfflineMaintenanceOperation = new StoppedMaintenance(maintenanceToken, root, workspace, () => {
    root.assertOfflineMaintenance(operation, workspace);
    const handoff = state.exclusiveOperation?.handoff;
    if (handoff === undefined || state.closing !== undefined) {
      state.exclusiveOperation = undefined;
      slot.finish();
      return;
    }
    const successor = issueMaintenance(root, state, workspace, slot);
    state.exclusiveOperation = { operation: successor, changed: slot.changed, notifyChange: slot.finish };
    handoff(successor);
  });
  return operation;
}

export function isOfflineMaintenanceOperationActive(operation: OfflineMaintenanceOperation): boolean {
  return StoppedMaintenance.active(operation);
}

export function offlineMaintenanceWorkspace(operation: OfflineMaintenanceOperation): string {
  return StoppedMaintenance.workspace(operation);
}

export function assertOfflineMaintenanceOperation(operation: OfflineMaintenanceOperation, workspace: string): void {
  if (StoppedMaintenance.workspace(operation) !== workspace) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
}

function assertLayoutTransferAvailable(state: LifetimeState): void {
  if (state.closing !== undefined || state.children.size !== 0 || state.exclusiveAdmission
    || state.exclusiveOperation !== undefined || state.startup === "inspection") throw new Error("fixed-layout-resources-unclosed");
}

export class RuntimeLifetimeLock extends ListenerLifetime {
  readonly #runtime: LifetimeState;

  private constructor(server: Server, port: number) {
    const state = new LifetimeState();
    super(server, port, state);
    this.#runtime = state;
  }

  static async acquire(this: void, port: number): Promise<RuntimeLifetimeLock> {
    z.number().int().nonnegative().max(65535).parse(port);
    const server = createServer(socket => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      const failed = (error: Error): void => {
        server.removeListener("listening", ready);
        reject("code" in error && error.code === "EADDRINUSE" ? new RuntimeAlreadyRunningError(error) : error);
      };
      const ready = (): void => { server.removeListener("error", failed); resolve(); };
      server.once("error", failed);
      server.once("listening", ready);
      server.listen({ port, host: "127.0.0.1", exclusive: true });
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new RuntimeLifetimeLockReleasedError();
    return new RuntimeLifetimeLock(server, address.port);
  }

  bindWorkspace(workspace: string): void {
    this.assertHeld();
    if (resolvePath(workspace) !== workspace || realpathSync(workspace) !== workspace) throw new Error("runtime-lifetime-workspace-invalid");
    if (this.#runtime.workspace !== undefined && this.#runtime.workspace !== workspace) throw new Error("runtime-lifetime-workspace-unproved");
    this.#runtime.workspace = workspace;
  }

  async transferFixedLayout(proof: FixedLayoutPublication): Promise<void> {
    this.assertSourceCustody();
    assertLayoutTransferAvailable(this.#runtime);
    const { consumeFixedLayoutPublication } = await import("./layout-transfer.js");
    this.assertSourceCustody();
    assertLayoutTransferAvailable(this.#runtime);
    try { this.#runtime.workspace = consumeFixedLayoutPublication(proof, this); }
    catch (error) { this.retainSourceClosure(error); throw error; }
    this.#runtime.startup = undefined;
  }

  assertExclusiveWorkspaceTarget(workspace: string): void {
    if (this.#runtime.closing !== undefined) throw new Error("runtime-lifetime-closing");
    if (this.#runtime.startup === "inspection") throw new Error("profile-control-inspection-lifetime-read-only");
    this.bindWorkspace(workspace);
    if (this.#runtime.startup === "initializing" || this.#runtime.startup === "failed") throw new Error("runtime-lifetime-workspace-unproved");
    if (this.#runtime.children.size !== 0) throw new Error("runtime-lifetime-owned-children-unclosed");
  }

  initializeWorkspace(workspace: string, startup: () => void): void {
    if (this.#runtime.closing !== undefined) throw new Error("runtime-lifetime-closing");
    this.bindWorkspace(workspace);
    if (this.#runtime.startup !== undefined) { this.assertWorkspace(workspace); return; }
    this.#runtime.startup = "initializing";
    try {
      const completed: unknown = startup();
      if (completed !== undefined) throw new Error("runtime-lifetime-startup-must-be-synchronous");
      this.assertHeld();
      this.#runtime.startup = "ready";
    }
    catch (error) {
      this.retainSourceClosure(error);
      this.#runtime.startup = "failed";
      throw error;
    }
  }

  assertWorkspace(workspace: string): void {
    this.assertHeld();
    if (this.#runtime.startup !== "ready" || this.#runtime.workspace !== workspace) throw new Error("runtime-lifetime-workspace-unproved");
  }

  assertExclusiveWorkspace(workspace: string): void {
    this.assertWorkspace(workspace);
    if (this.#runtime.children.size !== 0) throw new Error("runtime-lifetime-owned-children-unclosed");
  }

  assertAdmissionOperation(operation: OfflineMaintenanceOperation | undefined, workspace: string): void {
    this.assertSourceCustody();
    if (this.#runtime.startup === "inspection") throw new Error("profile-control-inspection-lifetime-read-only");
    if (this.#runtime.closing !== undefined) throw new Error("runtime-lifetime-closing");
    if (this.#runtime.exclusiveOperation !== undefined) {
      if (operation === undefined || this.#runtime.exclusiveOperation.operation !== operation) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
      this.assertOfflineMaintenance(operation, workspace);
    } else if (operation !== undefined) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
  }

  retainExclusiveAdmission(workspace: string, operation?: OfflineMaintenanceOperation): () => void {
    this.assertExclusiveWorkspace(workspace);
    if (this.#runtime.exclusiveAdmission || this.#runtime.closing !== undefined) throw new Error("installation lease busy");
    if (this.#runtime.exclusiveOperation !== undefined) {
      if (operation === undefined || this.#runtime.exclusiveOperation.operation !== operation) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
      this.assertOfflineMaintenance(operation, workspace);
    } else if (operation !== undefined) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
    this.#runtime.exclusiveAdmission = true;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.#runtime.exclusiveAdmission = false;
    };
  }

  beginOfflineMaintenance(workspace: string): OfflineMaintenanceOperation {
    assertSourceClosuresProved(this.#runtime.sourceFailures);
    this.assertExclusiveWorkspaceTarget(workspace);
    if (this.#runtime.exclusiveOperation !== undefined) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-busy");
    let finish: () => void = () => { throw new Error("offline-maintenance-completion-unissued"); };
    const changed = new Promise<void>(resolve => { finish = resolve; });
    const operation = issueMaintenance(this, this.#runtime, workspace, { changed, finish });
    this.#runtime.exclusiveOperation = { operation, changed, notifyChange: finish };
    return operation;
  }

  handOffOfflineMaintenance(operation: OfflineMaintenanceOperation, workspace: string): Readonly<{ successor(): OfflineMaintenanceOperation; cancel(): void }> {
    this.assertOfflineMaintenance(operation, workspace);
    const slot = this.#runtime.exclusiveOperation;
    if (slot === undefined || slot.handoff !== undefined) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-busy");
    let issued: OfflineMaintenanceOperation | undefined;
    slot.handoff = successor => { issued = successor; };
    return Object.freeze({
      successor: () => {
        if (issued === undefined || StoppedMaintenance.active(operation)) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
        this.assertOfflineMaintenance(issued, workspace);
        issued.assertAvailable();
        return issued;
      },
      cancel: () => {
        if (issued !== undefined) issued.release();
        else if (this.#runtime.exclusiveOperation === slot) slot.handoff = undefined;
      },
    });
  }

  beginWorkspaceInspection(workspace: string): OfflineMaintenanceOperation {
    if (this.#runtime.exclusiveAdmission) throw new Error("installation lease busy");
    const { operationId, assertHeld, assertAvailable, consume, release } = this.beginOfflineMaintenance(workspace);
    this.#runtime.startup = "inspection";
    return Object.freeze({ operationId, assertHeld, assertAvailable, consume, release });
  }

  assertOfflineMaintenance(operation: OfflineMaintenanceOperation, workspace: string): void {
    this.assertHeld();
    assertSourceClosuresProved(this.#runtime.sourceFailures);
    if (this.#runtime.workspace !== workspace || this.#runtime.exclusiveOperation?.operation !== operation
      || !StoppedMaintenance.ownedBy(operation, this, workspace)) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-unissued");
    if (this.#runtime.children.size !== 0) throw new Error("runtime-lifetime-owned-children-unclosed");
  }

  assertStartupWorkspace(workspace: string): void {
    this.assertHeld();
    if (this.#runtime.startup !== "initializing" || this.#runtime.workspace !== workspace) throw new Error("runtime-lifetime-startup-unproved");
  }

}

export const acquireRuntimeLifetimeLock = RuntimeLifetimeLock.acquire;
