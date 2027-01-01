import type { ChildProcess } from "node:child_process";
import { Server } from "node:net";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { assertSourceClosuresProved, rememberUnprovedSourceClosure } from "../source-closure.js";
import { RuntimeLifetimeLockReleasedError } from "./worker-lifetime-lock.js";

async function closeListener(server: Server, state: LifetimeState): Promise<void> {
  const beforeClose = state.beforeListenerClose;
  state.beforeListenerClose = undefined;
  beforeClose?.();
  await new Promise<void>((resolve, reject) => server.close(error => {
    if (error !== undefined) reject(error);
    else resolve();
  }));
}

export class OfflineMaintenanceOperationUnavailableError extends Error {
  readonly code = "RUNTIME_OFFLINE_OPERATION_UNAVAILABLE";
  constructor(readonly reason: "offline-maintenance-unissued" | "offline-maintenance-busy" | "offline-maintenance-already-consumed") {
    super(`${ERROR_CATALOG.RUNTIME_OFFLINE_OPERATION_UNAVAILABLE.text} (${reason})`);
    this.name = "OfflineMaintenanceOperationUnavailableError";
  }
}

export type OfflineMaintenanceOperation = Readonly<{ operationId: string; assertHeld(): void; assertAvailable(): void; consume(): void; release(): void }>;
export class LifetimeState {
  closing: Promise<void> | undefined;
  beforeListenerClose: (() => void) | undefined;
  readonly sourceFailures = new Set<unknown>();
  readonly children = new Set<ChildProcess>();
  exclusiveAdmission = false;
  exclusiveOperation: { operation: OfflineMaintenanceOperation; changed: Promise<void>; notifyChange(): void; handoff?: (successor: OfflineMaintenanceOperation) => void } | undefined;
  workspace: string | undefined;
  startup: "initializing" | "ready" | "failed" | "inspection" | undefined;
}

export abstract class ListenerLifetime {
  readonly #server: Server;
  readonly #childClosures = new WeakMap<ChildProcess, { closed: boolean; completion: Promise<void> }>();
  readonly #port: number;
  readonly #state: LifetimeState;
  protected constructor(server: Server, port: number, state: LifetimeState) {
    this.#state = state;
    this.#server = server;
    this.#port = port;
  }
  get port(): number { return this.#port; }
  retainSourceClosure(error: unknown): void {
    if (rememberUnprovedSourceClosure(this.#state.sourceFailures, error)) this.#state.exclusiveOperation?.notifyChange();
  }

  assertHeld(): void {
    if (!this.#server.listening) throw new RuntimeLifetimeLockReleasedError();
  }

  assertSourceCustody(): void {
    this.assertHeld();
    assertSourceClosuresProved(this.#state.sourceFailures);
  }

  assertRuntimeAvailable(): void {
    this.assertHeld();
    assertSourceClosuresProved(this.#state.sourceFailures);
    if (this.#state.closing !== undefined) throw new RuntimeLifetimeLockReleasedError();
    if (this.#state.startup === "inspection") throw new Error("profile-control-inspection-lifetime-read-only");
    if (this.#state.exclusiveOperation !== undefined) throw new OfflineMaintenanceOperationUnavailableError("offline-maintenance-busy");
  }

  onBeforeListenerClose(retire: () => void): void {
    this.assertHeld();
    if (this.#state.closing !== undefined || this.#state.beforeListenerClose !== undefined) throw new RuntimeLifetimeLockReleasedError();
    this.#state.beforeListenerClose = retire;
  }

  share(child: ChildProcess): Promise<void> {
    this.assertHeld();
    assertSourceClosuresProved(this.#state.sourceFailures);
    if (this.#state.closing !== undefined) throw new Error("runtime-lifetime-closing");
    if (this.#state.startup !== "ready" || this.#state.workspace === undefined) throw new Error("runtime-lifetime-workspace-unproved");
    if (this.#state.exclusiveAdmission || this.#state.exclusiveOperation !== undefined) throw new Error("runtime-lifetime-exclusive-lease-held");
    if (!child.connected || child.exitCode !== null || child.signalCode !== null || this.#state.children.has(child)) throw new Error("runtime-lifetime-child-transfer-invalid");
    this.#state.children.add(child);
    child.once("close", () => { this.#state.children.delete(child); });
    return new Promise<void>((resolve, reject) => {
      child.send({ kind: "runtime-lifetime-lock", port: this.port, workspace: this.#state.workspace }, this.#server, error => {
        if (error !== null) reject(error);
        else resolve();
      });
    });
  }

  observeOwnedChildClosure(child: ChildProcess): void {
    this.assertHeld(); this.assertSourceCustody();
    if (!this.#state.children.has(child) || this.#childClosures.has(child)) throw new Error("runtime-lifetime-child-unowned");
    const state = { closed: false, completion: Promise.resolve() };
    state.completion = new Promise<void>(resolve => { child.once("close", () => { state.closed = true; resolve(); }); });
    this.#childClosures.set(child, state);
  }

  async awaitOwnedChildClosed(child: ChildProcess): Promise<void> {
    this.assertHeld(); this.assertSourceCustody();
    const state = this.#childClosures.get(child);
    if (state === undefined) throw new Error("runtime-lifetime-child-unowned");
    await state.completion;
    this.assertOwnedChildClosed(child);
  }

  assertOwnedChildClosed(child: ChildProcess): void {
    this.assertHeld(); this.assertSourceCustody();
    if (this.#childClosures.get(child)?.closed !== true || this.#state.children.has(child)) throw new Error("runtime-lifetime-child-close-unproved");
  }

  async awaitOwnedChildrenClosed(): Promise<void> {
    this.assertHeld();
    assertSourceClosuresProved(this.#state.sourceFailures);
    while (this.#state.children.size !== 0) await Promise.all([...this.#state.children].map(child => new Promise<void>(resolve => { child.once("close", () => resolve()); })));
    this.assertHeld();
    assertSourceClosuresProved(this.#state.sourceFailures);
  }

  terminateOwnedChildren(): void {
    for (const child of this.#state.children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }

  async abandonUnexitedChildren(cause: unknown): Promise<readonly (number | undefined)[]> {
    const survivors = [...this.#state.children].map(child => child.pid);
    if (survivors.length === 0) return survivors;
    this.#state.sourceFailures.add(cause);
    this.#state.closing ??= closeListener(this.#server, this.#state);
    await this.#state.closing;
    return survivors;
  }
  close(): Promise<void> {
    try { assertSourceClosuresProved(this.#state.sourceFailures); } catch (error) { return Promise.reject(error instanceof Error ? error : new Error("runtime source closure unproved", { cause: error })); }
    return this.#state.closing ??= (async () => {
      if (this.#state.exclusiveOperation !== undefined) await this.#state.exclusiveOperation.changed;
      assertSourceClosuresProved(this.#state.sourceFailures);
      await this.awaitOwnedChildrenClosed();
      assertSourceClosuresProved(this.#state.sourceFailures);
      await closeListener(this.#server, this.#state);
      assertSourceClosuresProved(this.#state.sourceFailures);
    })();
  }
}
