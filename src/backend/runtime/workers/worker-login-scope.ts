import { BrowserSessionClosureUnprovedError, type BrowserAuthenticationHandle } from "../../../workflow-kit/session.js";
import type { DuoCeremonyGateHandle } from "../gates/duo-ceremony-gate.js";

type Settlement<Value> = Readonly<{ state: "returned"; value: Value }> | Readonly<{ state: "threw"; error: unknown }>;

export class WorkerLoginReleaseError extends BrowserSessionClosureUnprovedError {
  constructor(errors: readonly unknown[]) {
    super(errors, "Shared browser login lock release is unproved");
  }
}

export function retireRetainedGate(gate: DuoCeremonyGateHandle, failure: unknown): DuoCeremonyGateHandle | undefined {
  if (!gate.retainedForRecovery()) return gate;
  gate.dispose(failure);
  return undefined;
}

export function createWorkerLoginScope(signal: AbortSignal) {
  let release: (() => Promise<void>) | undefined;
  return {
    acquire: async (authentication: BrowserAuthenticationHandle) => {
      release ??= await authentication.acquireLogin?.(signal);
      signal.throwIfAborted();
    },
    async yield(cause: unknown) {
      const held = release;
      release = undefined;
      try { await held?.(); }
      catch (error) { throw new WorkerLoginReleaseError([cause, error]); }
    },
    async settle<Value>(gate: Pick<DuoCeremonyGateHandle, "dispose"> | undefined, result: Settlement<Value>): Promise<Value> {
      let settled = result;
      try { gate?.dispose(result.state === "threw" ? result.error : undefined); }
      catch (error) { settled = { state: "threw", error }; }
      try { await release?.(); }
      catch (error) {
        throw new WorkerLoginReleaseError(settled.state === "threw" ? [settled.error, error] : [error]);
      }
      if (settled.state === "threw") throw settled.error;
      return settled.value;
    },
  };
}
