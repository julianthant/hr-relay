import { z } from "zod";
import type { RunRecord } from "../../../../models/run/record.js";
import type { DelegationManifest } from "../../../../rules/workflow/dependencies.js";
import { type DelegationAuthenticationMemo, memoizedDelegationGroup, newDelegationAuthenticationMemo } from "../delegation-authority.js";
import type { AuthorityConnection, AuthorityDelegationOperations } from "./connection.js";

type DelegationInvocations = ReturnType<AuthorityConnection["readDelegationInvocations"]>;
/** Delegation reads one locked operation reuses: group proofs and invocation commands. */
type OperationReads = { memo: DelegationAuthenticationMemo; invocations: Map<string, DelegationInvocations> };
type SnapshotReads = OperationReads & { waits: Map<string, ReturnType<AuthorityDelegationOperations["readDelegationWaitState"]>> };
type MemoState = {
  snapshot: SnapshotReads | undefined;
  /** Delegation reads inside one write transaction, valid while total_changes() and the savepoint rollback count stay the same. */
  transaction: OperationReads & { changes: number; rollbacks: number } | undefined;
};
type MemoConnection = Pick<AuthorityConnection, "prepare" | "transactionMode"> & Readonly<{
  delegation: Pick<AuthorityDelegationOperations, "authenticateDelegationGroup" | "getRun" | "readDelegationWaitState">;
  /** How many savepoints this connection has rolled back. */
  savepointRollbacks(): number;
}>;

function newSnapshotReads(): SnapshotReads {
  return { waits: new Map(), memo: newDelegationAuthenticationMemo(), invocations: new Map() };
}

// Any row change, trigger rows included, advances total_changes() and drops every cached read; a savepoint rollback drops them too.
function operationReads(connection: MemoConnection, state: MemoState): OperationReads | undefined {
  if (state.snapshot !== undefined) return state.snapshot;
  const mode = connection.transactionMode();
  if (mode === undefined || mode === "read") return undefined;
  const changes = z.strictObject({ count: z.number().int().nonnegative() }).parse(connection.prepare("SELECT total_changes() AS count").get()).count;
  const reads = state.transaction, rollbacks = connection.savepointRollbacks();
  if (reads?.changes !== changes || reads.rollbacks !== rollbacks) state.transaction = { changes, rollbacks, memo: newDelegationAuthenticationMemo(), invocations: new Map() };
  return state.transaction;
}

function readGroup(connection: MemoConnection, state: MemoState, manifest: DelegationManifest) {
  const memo = operationReads(connection, state)?.memo;
  // The memo shares proofs between authentications, so each caller gets its own copy.
  if (memo === undefined) return connection.delegation.authenticateDelegationGroup(manifest);
  return structuredClone(memoizedDelegationGroup(memo, manifest) ?? connection.delegation.authenticateDelegationGroup(manifest, new Set(), memo));
}

function readWaitState(connection: MemoConnection, state: MemoState, run: RunRecord | string) {
  const runId = typeof run === "string" ? run : run.envelope.runId;
  const cached = state.snapshot?.waits.get(runId);
  if (cached !== undefined) return cached === null ? null : { ...cached };
  const parent = typeof run === "string" ? connection.delegation.getRun(runId) : run;
  if (parent === undefined) throw new Error("delegation-parent-unavailable");
  const wait = connection.delegation.readDelegationWaitState(parent);
  state.snapshot?.waits.set(runId, wait === null ? null : { ...wait });
  return wait;
}

function readInvocations(connection: MemoConnection, state: MemoState, key: string, read: () => DelegationInvocations) {
  const invocations = operationReads(connection, state)?.invocations, cached = invocations?.get(key);
  if (cached !== undefined) return structuredClone(cached);
  const commands = read();
  invocations?.set(key, structuredClone(commands));
  return commands;
}

/** Hands back the snapshot memo that was open before, opening one for the caller when none was. */
function holdSnapshot(state: MemoState): () => void {
  const previous = state.snapshot;
  state.snapshot ??= newSnapshotReads();
  return () => { state.snapshot = previous; };
}

/** The delegation reads one read snapshot or one write transaction may reuse; the coordinator says when each opens and closes. */
export function createDelegationReadMemo(connection: MemoConnection) {
  const state: MemoState = { snapshot: undefined, transaction: undefined };
  return Object.freeze({
    openSnapshot(): void { state.snapshot = newSnapshotReads(); },
    closeSnapshot(): void { state.snapshot = undefined; },
    closeTransaction(): void { state.transaction = undefined; },
    holdSnapshot: () => holdSnapshot(state),
    snapshotMemo: () => state.snapshot?.memo,
    group: (manifest: DelegationManifest) => readGroup(connection, state, manifest),
    waitState: (run: RunRecord | string) => readWaitState(connection, state, run),
    invocations: (key: string, read: () => DelegationInvocations) => readInvocations(connection, state, key, read),
  });
}
