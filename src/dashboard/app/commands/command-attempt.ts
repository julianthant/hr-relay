import { attemptTransition,commandAttemptView,type AttemptMove,type AttemptPhase,type AttemptSettlement } from "./command-outcome.js";
import type { BulkRunCommandRequest, DashboardCommandRequest } from "../../../rules/commands/commands.js";
import type { CommandExecutionScope,CommandOutcome } from "./command-executor.js";
import { lockKey } from "./command-lock.js";

export type RetainedCommandRequest = DashboardCommandRequest | BulkRunCommandRequest;
export interface RetainedCommandAttempt {
  readonly request: RetainedCommandRequest;
  readonly body: string;
  readonly scope: CommandExecutionScope;
  readonly state: "pending" | "settled";
  readonly outcome?: CommandOutcome;
}

export interface Attempt {
  readonly request: RetainedCommandRequest;
  readonly body: string;
  readonly scope: CommandExecutionScope;
  state: AttemptPhase;
  outcome?: CommandOutcome;
  settling?: Promise<void>;
  release?: () => void;
}

export function sameAuthority(left: CommandExecutionScope | undefined, right: CommandExecutionScope): boolean {
  return left?.actorId === right.actorId && left.client === right.client && left.authority === right.authority;
}

export function sameScope(left: CommandExecutionScope | undefined, right: CommandExecutionScope): boolean {
  return left?.dayRequest === right.dayRequest && sameAuthority(left, right);
}

export function enter(attempt: Attempt, step: AttemptMove): void {
  attempt.state = step.phase;
  if (step.phase === "pending") attempt.settling = new Promise(resolve => { attempt.release = resolve; });
  else attempt.release?.();
  if (step.phase === "settled") attempt.outcome = Object.freeze(step.outcome);
}

export function draftAttempt(request: RetainedCommandRequest, scope: CommandExecutionScope): Attempt {
  const attempt: Attempt = { request, body: JSON.stringify(request), scope: Object.freeze({ ...scope }), state: "absent" };
  enter(attempt, attemptTransition(attempt.state, { type: "create" }));
  return attempt;
}

export function retainedAttempt({ request, body, scope, state, outcome }: Attempt): readonly RetainedCommandAttempt[] {
  return state === "absent" ? [] : [Object.freeze({ request, body, scope, state, ...(outcome === undefined ? {} : { outcome }) })];
}

export function resolveAttempt(attempt: Attempt, outcome: CommandOutcome, reservations: AttemptReservations): CommandOutcome | undefined {
  if ("targets" in attempt.request) return undefined;
  const step = attemptTransition(attempt.state, { type: "resolve", retained: commandAttemptView(attempt), outcome });
  if ("refused" in step) return undefined;
  enter(attempt, step);
  reservations.free(lockKey(attempt.request), attempt);
  return attempt.outcome;
}

function releases(step: AttemptSettlement, outcome: CommandOutcome): boolean {
  return step.release === "all" || (step.release === "settled-children" && commandAttemptView(outcome).view !== "unknown");
}

export class AttemptReservations {
  private readonly held = new Map<string, Readonly<{ attempt: Attempt }>>();

  holds(key: string, attempt: Attempt): boolean {
    return this.held.get(key)?.attempt === attempt;
  }

  blocks(keys: readonly string[], attempt: Attempt): boolean {
    return new Set(keys).size !== keys.length || keys.some(key => (this.held.get(key)?.attempt ?? attempt) !== attempt);
  }

  hold(keys: readonly string[], attempt: Attempt): (step: AttemptSettlement) => void {
    const reservation = Object.freeze({ attempt });
    for (const key of keys) this.held.set(key, reservation);
    return this.settling(keys);
  }

  settling(keys: readonly string[]): (step: AttemptSettlement) => void {
    const held = keys.map(key => this.held.get(key));
    return step => {
      for (const [index, key] of keys.entries()) {
        if (releases(step, step.outcome.children?.[index] ?? step.outcome) && this.held.get(key) === held[index]) this.held.delete(key);
      }
    };
  }

  free(key: string, attempt: Attempt): void {
    if (this.holds(key, attempt)) this.held.delete(key);
  }
}
