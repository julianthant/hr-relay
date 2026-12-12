import type { WorkerCardWire, WorkerPoolWire } from "./worker-wire.js";

export type WorkerPoolFacts =
  | Readonly<{ state: "declared"; desiredWorkers: number; version: number; activeWorkers: number }>
  | Readonly<{ state: "absent"; activeWorkers: number }>;

export type SessionPoolMemberSlot = Readonly<{
  poolIndex: number;
  workerId: string;
  declared: boolean;
  membership:
    | Readonly<{ state: "live"; card: WorkerCardWire }>
    | Readonly<{ state: "retained"; card: WorkerCardWire }>
    | Readonly<{ state: "not-served" }>;
}>;

export type SessionPoolGroup = Readonly<{
  workflowId: string;
  facts: WorkerPoolFacts;
  declaration: WorkerPoolWire | undefined;
  expectedVersion: number;
  slots: readonly SessionPoolMemberSlot[];
  unindexedCards: readonly WorkerCardWire[];
}>;

export type PoolPlanIntent =
  | Readonly<{ kind: "refused"; reason: string }>
  | Readonly<{
    kind: "ready";
    workflowId: string;
    desiredWorkers: number;
    expectedVersion: number;
    excess: readonly Readonly<{ poolIndex: number; workerId: string; running: boolean }>[];
  }>;

export function poolFactsForWorkflow(
  workflowId: string,
  workerCards: readonly WorkerCardWire[],
  workerPools: readonly WorkerPoolWire[],
): WorkerPoolFacts {
  const activeWorkers = workerCards.filter(
    (card) => String(card.workflowId) === workflowId && card.state !== "failed",
  ).length;
  const pool = workerPools.find((entry) => String(entry.workflowId) === workflowId);
  return pool === undefined
    ? { state: "absent", activeWorkers }
    : {
      state: "declared",
      desiredWorkers: pool.desiredWorkers,
      version: pool.version,
      activeWorkers,
    };
}

export function poolMemberWorkerId(workflowId: string, poolIndex: number): string {
  if (!Number.isSafeInteger(poolIndex) || poolIndex < 1) {
    throw new Error(
      `pool index ${String(poolIndex)} for ${workflowId} must be a positive integer`,
    );
  }
  return `${workflowId}-worker-${String(poolIndex)}`;
}

export function poolIndexOfWorkerId(workflowId: string, workerId: string): number | undefined {
  const prefix = `${workflowId}-worker-`;
  if (!workerId.startsWith(prefix)) return undefined;
  const suffix = workerId.slice(prefix.length);
  if (!/^[1-9][0-9]*$/u.test(suffix)) return undefined;
  const index = Number(suffix);
  return Number.isSafeInteger(index) ? index : undefined;
}

export function poolSlotIsUnmet(slot: SessionPoolMemberSlot): boolean {
  return slot.declared && slot.membership.state !== "live";
}

export function buildSessionPoolGroups(
  workerCards: readonly WorkerCardWire[],
  workerPools: readonly WorkerPoolWire[],
): readonly SessionPoolGroup[] {
  const workflowIds: string[] = [];
  for (const card of workerCards) {
    const workflowId = String(card.workflowId);
    if (!workflowIds.includes(workflowId)) workflowIds.push(workflowId);
  }
  for (const pool of workerPools) {
    const workflowId = String(pool.workflowId);
    if (!workflowIds.includes(workflowId)) workflowIds.push(workflowId);
  }

  return workflowIds.map((workflowId) => sessionPoolGroupFor(workflowId, workerCards, workerPools));
}

export function sessionPoolGroupFor(
  workflowId: string,
  workerCards: readonly WorkerCardWire[],
  workerPools: readonly WorkerPoolWire[],
): SessionPoolGroup {
  const facts = poolFactsForWorkflow(workflowId, workerCards, workerPools);
  const cards = workerCards.filter((card) => String(card.workflowId) === workflowId);
  const cardsByIndex = new Map<number, WorkerCardWire>();
  const unindexedCards: WorkerCardWire[] = [];
  for (const card of cards) {
    const index = poolIndexOfWorkerId(workflowId, String(card.workerId));
    if (index === undefined) unindexedCards.push(card);
    else cardsByIndex.set(index, card);
  }

  const declaredCount = facts.state === "declared" ? facts.desiredWorkers : 0;
  const indices = new Set(cardsByIndex.keys());
  for (let index = 1; index <= declaredCount; index += 1) indices.add(index);

  return {
    workflowId,
    facts,
    declaration: workerPools.find((entry) => String(entry.workflowId) === workflowId),
    expectedVersion: facts.state === "declared" ? facts.version : 0,
    slots: [...indices].sort((a, b) => a - b).map((poolIndex) => {
      const card = cardsByIndex.get(poolIndex);
      return {
        poolIndex,
        workerId: poolMemberWorkerId(workflowId, poolIndex),
        declared: poolIndex <= declaredCount,
        membership: card === undefined
          ? { state: "not-served" as const }
          : card.state === "failed"
            ? { state: "retained" as const, card }
            : { state: "live" as const, card },
      };
    }),
    unindexedCards,
  };
}

export function planPoolIntent(group: SessionPoolGroup, desiredWorkers: number): PoolPlanIntent {
  if (!Number.isSafeInteger(desiredWorkers) || desiredWorkers < 0) {
    return {
      kind: "refused",
      reason: `a worker pool requires a nonnegative integer count; received ${String(desiredWorkers)}`,
    };
  }
  if (group.facts.state === "declared" && group.facts.desiredWorkers === desiredWorkers) {
    return {
      kind: "refused",
      reason: `${group.workflowId} already declares ${String(desiredWorkers)} workers at pool version `
        + `${String(group.facts.version)}; there is nothing to plan`,
    };
  }

  const excess: { poolIndex: number; workerId: string; running: boolean }[] = [];
  for (const slot of group.slots.filter(slot => slot.poolIndex > desiredWorkers)) {
    const { poolIndex } = slot;
    excess.push({
      poolIndex,
      workerId: slot.workerId,
      running: slot.membership.state === "live",
    });
  }

  return {
    kind: "ready",
    workflowId: group.workflowId,
    desiredWorkers,
    expectedVersion: group.expectedVersion,
    excess,
  };
}
