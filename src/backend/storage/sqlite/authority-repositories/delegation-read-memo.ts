import { z } from "zod";
import type { RunRecord } from "../../../../models/run/record.js";
import type { DelegationManifest } from "../../../../rules/workflow/dependencies.js";
import { type DelegationAuthenticationMemo, memoizedDelegationGroup, newDelegationAuthenticationMemo } from "../delegation-authority.js";
import type { AuthorityConnection, AuthorityDelegationOperations } from "./connection.js";

type DelegationInvocations = ReturnType<AuthorityConnection["readDelegationInvocations"]>;
type OperationReads = { saveScope: object; memo: DelegationAuthenticationMemo; invocations: Map<string, DelegationInvocations> };
type SnapshotReads = OperationReads & { waits: Map<string, ReturnType<AuthorityDelegationOperations["readDelegationWaitState"]>> };
type MemoState = {
  snapshot: SnapshotReads | undefined;
  transaction: OperationReads & { changes: number; rollbacks: number } | undefined;
};
type MemoConnection = Pick<AuthorityConnection, "prepare" | "transactionMode"> & Readonly<{
  delegation: Pick<AuthorityDelegationOperations, "authenticateDelegationGroup" | "getRun" | "readDelegationWaitState">;
  savepointRollbacks(): number;
}>;

function newSnapshotReads(): SnapshotReads {
  return { waits: new Map(), saveScope: Object.freeze({}), memo: newDelegationAuthenticationMemo(), invocations: new Map() };
}

function operationReads(connection: MemoConnection, state: MemoState): OperationReads | undefined {
  if (state.snapshot !== undefined) return state.snapshot;
  return transactionReads(connection, state);
}

function transactionReads(connection: MemoConnection, state: MemoState) {
  const mode = connection.transactionMode();
  if (mode === undefined || mode === "read") return undefined;
  const changes = z.strictObject({ count: z.number().int().nonnegative() }).parse(connection.prepare("SELECT total_changes() AS count").get()).count;
  const reads = state.transaction, rollbacks = connection.savepointRollbacks();
  if (reads?.changes !== changes || reads.rollbacks !== rollbacks) state.transaction = {
    changes,
    rollbacks,
    saveScope: Object.freeze({}),
    memo: newDelegationAuthenticationMemo(),
    invocations: new Map()
  };
  return state.transaction;
}

function readGroup(connection: MemoConnection, state: MemoState, manifest: DelegationManifest) {
  const memo = operationReads(connection, state)?.memo;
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

function holdSnapshot(state: MemoState): () => void {
  const previous = state.snapshot;
  state.snapshot ??= newSnapshotReads();
  return () => { state.snapshot = previous; };
}

export function createDelegationReadMemo(connection: MemoConnection) {
  const state: MemoState = { snapshot: undefined, transaction: undefined };
  return Object.freeze({
    openSnapshot(): void { state.snapshot = newSnapshotReads(); },
    closeSnapshot(): void { state.snapshot = undefined; },
    closeTransaction(): void { state.transaction = undefined; },
    holdSnapshot: () => holdSnapshot(state),
    saveDecisionScope: () => connection.transactionMode() === "read" ? state.snapshot?.saveScope
      : transactionReads(connection, state)?.saveScope,
    snapshotMemo: () => state.snapshot?.memo,
    group: (manifest: DelegationManifest) => readGroup(connection, state, manifest),
    waitState: (run: RunRecord | string) => readWaitState(connection, state, run),
    invocations: (key: string, read: () => DelegationInvocations) => readInvocations(connection, state, key, read),
  });
}
