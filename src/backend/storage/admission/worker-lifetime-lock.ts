import { realpathSync } from "node:fs";
import { Server } from "node:net";
import { resolve as resolvePath } from "node:path";
import { z } from "zod";
import { ERROR_CATALOG } from "../../../models/failures/error-catalog.js";
import { assertSourceClosuresProved, rememberUnprovedSourceClosure } from "../source-closure.js";

const LockMessageSchema = z.strictObject({ kind: z.literal("runtime-lifetime-lock"), port: z.number().int().positive().max(65535), workspace: z.string().min(1) });

export class RuntimeLifetimeLockReleasedError extends Error {
  readonly code = "RUNTIME_LIFETIME_LOCK_RELEASED";
  constructor() {
    super(ERROR_CATALOG.RUNTIME_LIFETIME_LOCK_RELEASED.text);
    this.name = "RuntimeLifetimeLockReleasedError";
  }
}

export class WorkerRuntimeLifetimeLock {
  readonly #server: Server;
  readonly #sourceFailures = new Set<unknown>();
  readonly #port: number;
  readonly #workspace: string;
  private constructor(server: Server, port: number, workspace: string) {
    this.#server = server; this.#port = port; this.#workspace = workspace;
  }
  get port(): number { return this.#port; }
  retainSourceClosure(error: unknown): void { rememberUnprovedSourceClosure(this.#sourceFailures, error); }

  static receive(this: void, port: number, onDisconnect: () => void): Promise<WorkerRuntimeLifetimeLock> {
    z.number().int().positive().max(65535).parse(port);
    if (process.send === undefined || !process.connected) return Promise.reject(new Error("runtime-parent-channel-required"));
    return new Promise<WorkerRuntimeLifetimeLock>((resolve, reject) => {
      const failed = (): void => {
        process.removeListener("message", received);
        process.removeListener("disconnect", disconnected);
        reject(new Error("runtime-lifetime-lock-transfer-invalid"));
      };
      const disconnected = (): void => {
        process.removeListener("message", received);
        onDisconnect();
        reject(new Error("runtime-parent-disconnected-before-lock"));
      };
      const received = (message: unknown, handle: unknown): void => {
        const parsed = LockMessageSchema.safeParse(message);
        if (!parsed.success || parsed.data.port !== port || !(handle instanceof Server)) {
          if (handle instanceof Server) handle.close();
          failed();
          return;
        }
        const address = handle.address();
        if (!process.connected || address === null || typeof address === "string"
          || address.address !== "127.0.0.1" || address.port !== port) {
          handle.close();
          failed();
          return;
        }
        handle.on("connection", socket => socket.destroy());
        process.removeListener("message", received);
        try {
          if (resolvePath(parsed.data.workspace) !== parsed.data.workspace || realpathSync(parsed.data.workspace) !== parsed.data.workspace) throw new Error("runtime-lifetime-workspace-invalid");
        } catch { handle.close(); failed(); return; }
        resolve(new WorkerRuntimeLifetimeLock(handle, port, parsed.data.workspace));
      };
      process.once("disconnect", disconnected);
      process.on("message", received);
    });
  }

  assertHeld(): void {
    if (!this.#server.listening) throw new RuntimeLifetimeLockReleasedError();
  }

  assertSourceCustody(): void {
    this.assertHeld(); assertSourceClosuresProved(this.#sourceFailures);
  }

  assertRuntimeAvailable(): void {
    this.assertHeld(); assertSourceClosuresProved(this.#sourceFailures);
    if (!process.connected) throw new RuntimeLifetimeLockReleasedError();
  }

  assertWorkspace(workspace: string): void {
    this.assertHeld();
    if (workspace !== this.#workspace) throw new Error("runtime-lifetime-workspace-unproved");
  }

  get workspace(): string { this.assertHeld(); return this.#workspace; }

}

export const receiveRuntimeLifetimeLock = WorkerRuntimeLifetimeLock.receive;
