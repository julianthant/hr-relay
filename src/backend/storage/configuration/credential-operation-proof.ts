import { AsyncLocalStorage } from "node:async_hooks";
import { hasUnprovedSourceClosure, retainUnprovedSourceOwners } from "../source-closure.js";

export interface PrivateFileLock {
  assertHeld(): void;
}

export class PrivateFileLockUnavailableError extends Error {
  readonly code = "PRIVATE_FILE_LOCK_UNAVAILABLE";
  constructor() { super("private file lock is unavailable"); this.name = "PrivateFileLockUnavailableError"; }
}

export const PROFILE_CUSTODY_PROOF = "profile-custody";

export type OperationProof = {
  active: boolean;
  readonly slots: Map<string, unknown>;
  readonly witnesses: Map<string, { assertUnchanged(): void }>;
  readonly locks: Set<PrivateFileLock>;
  readonly release: Array<() => void>;
};
const operationProof = new AsyncLocalStorage<OperationProof>();
export function outermostOperationProof(): OperationProof | undefined {
  const proof = operationProof.getStore();
  return proof?.active === true ? proof : undefined;
}
export function clearOperationProofSlots(): void {
  const proof = outermostOperationProof();
  proof?.slots.clear();
  proof?.witnesses.clear();
}
export function revalidateOperationProof(witnesses = outermostOperationProof()?.witnesses): void {
  const proof = outermostOperationProof();
  if (proof === undefined) return;
  proof.slots.clear();
  for (const lock of proof.locks) lock.assertHeld();
  for (const witness of new Set([...(witnesses?.values() ?? []), ...proof.witnesses.values()])) witness.assertUnchanged();
}
function discardOperationProof(proof: OperationProof): void {
  proof.slots.clear();
  proof.witnesses.clear();
  while (proof.release.length !== 0) {
    const finish = proof.release[0];
    if (finish === undefined) throw new Error("operation-proof-release-missing");
    try { finish(); }
    catch (error) { retainUnprovedSourceOwners(error, { operationProof: proof }); throw error; }
    proof.release.shift();
  }
}
export function withOperationProof<T>(body: () => T): T {
  if (outermostOperationProof() !== undefined) return body();
  const proof: OperationProof = { active: true, slots: new Map(), witnesses: new Map(), locks: new Set(), release: [] };
  let settled = false;
  const finish = (error?: unknown) => {
    if (settled) return;
    settled = true;
    proof.active = false;
    if (hasUnprovedSourceClosure(error)) {
      proof.slots.clear();
      proof.witnesses.clear();
      retainUnprovedSourceOwners(error, { operationProof: proof });
      return;
    }
    try { discardOperationProof(proof); }
    catch (cleanup) {
      if (error !== undefined) throw new AggregateError([error, cleanup], "operation and proof cleanup failed", { cause: cleanup });
      throw cleanup;
    }
  };
  try {
    const result = operationProof.run(proof, body);
    if (result instanceof Promise) return result.then((value: Awaited<T>) => { finish(); return value; }, (error: unknown) => { finish(error); throw error; }) as T;
    finish();
    return result;
  } catch (error) {
    finish(error);
    throw error;
  }
}
