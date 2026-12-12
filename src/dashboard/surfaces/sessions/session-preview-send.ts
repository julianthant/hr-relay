import type { DashboardDayWire } from "../../../models/dashboard/projection.js";
import { parseCommand } from "../../../rules/commands/parse-command.js";
import { attemptResult, attemptValid, executionOptions, refusedResult, requireBinding, uncertainResult, type NativeAttempt, type PortContext } from "./session-preview-attempt.js";
import type { AddRequest, type ControlRequest, type RefreshRequest, type SessionCommandBinding, type SessionPreviewRequest, type SessionPreviewResult } from "./session-preview-contract.js";
import { sessionWorkerAuthorityKey } from "./sessions-view-model.js";

type PresentAuthority = Extract<DashboardDayWire["workerAuthority"], { state: "present" }>;
type Card = DashboardDayWire["workerCards"][number];
type PresentBasis = Extract<NonNullable<Card["controls"]>["basis"], { state: "present" }>;
type LifetimeId = Exclude<PresentBasis["value"]["lifetimeId"], null>;
type SendScope = Readonly<{ ctx: PortContext; binding: SessionCommandBinding; attempt: NativeAttempt; day: DashboardDayWire; authority: PresentAuthority }>;

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);
const sessionIds = (card: Card) => card.browsers.map(browser => browser.sessionId).sort();
const envelope = (id: string, binding: SessionCommandBinding) => ({ commandId: id, family: "worker-browser", requestedAt: binding.now(), requestedBy: binding.scope.actorId, source: "dashboard-sessions" });

function cardFor(cards: DashboardDayWire["workerCards"], request: AddRequest | ControlRequest | RefreshRequest) {
  const card = cards.find(entry => entry.workerId === request.target);
  const basis = card?.controls?.basis;
  if (card === undefined || basis === undefined || basis.state !== "present") throw new Error("SESSION_MEMBER_CHANGED");
  if (request.action !== "add" && request.authorityKey !== undefined && sessionWorkerAuthorityKey(card) !== request.authorityKey) throw new Error("SESSION_MEMBER_CHANGED");
  return { card, basis };
}

async function dispatch(scope: SendScope, raw: unknown) {
  const { ctx, binding, attempt } = scope;
  if (!attemptValid(ctx, attempt, binding)) throw new Error("SESSION_AUTHORITY_REPLACED");
  const command = parseCommand(raw);
  attempt.commands.push(command);
  return binding.executor.execute(command, executionOptions(ctx, attempt, binding));
}

function addPool(scope: SendScope, request: AddRequest) {
  if (!Number.isSafeInteger(request.count) || request.count < 1 || !scope.ctx.current().catalog.some(flow => flow.id === request.workflow)) throw new Error("SESSION_ADD_INVALID");
  const pool = scope.day.workerPools.find(entry => entry.workflowId === request.workflow);
  const before = scope.authority.members.filter(member => member.workflow === request.workflow).length;
  if (pool === undefined && before !== 0 || pool !== undefined && pool.desiredWorkers !== before || !Number.isSafeInteger((pool?.desiredWorkers ?? 0) + request.count)) throw new Error("SESSION_POOL_UNAVAILABLE");
  return pool;
}

async function sendAdd(scope: SendScope, request: AddRequest) {
  const pool = addPool(scope, request);
  const outcome = await dispatch(scope, { ...envelope(request.id, scope.binding), type: "plan-worker-count", target: { workflowId: request.workflow, expectedVersion: pool?.version ?? 0 }, payload: { desiredWorkers: (pool?.desiredWorkers ?? 0) + request.count } });
  return attemptResult(scope.ctx, request, scope.attempt, outcome);
}

function assertRefreshable(card: Card, request: RefreshRequest): void {
  if (card.state !== "idle" || !same(request.browserIds, sessionIds(card)) || !card.browsers.every(browser => browser.observation?.state === "present" && browser.observation.health === "authenticated")) throw new Error("SESSION_REFRESH_CHANGED");
}

function refreshVersion(next: Card | undefined, card: Card, request: RefreshRequest, lifetimeId: LifetimeId) {
  const basis = next?.controls?.basis;
  if (next === undefined || basis?.state !== "present" || basis.value.lifetimeId !== lifetimeId) return undefined;
  if (!same(next.member, card.member) || next.state !== "idle" || !same(sessionIds(next), request.browserIds)) return undefined;
  return basis.value.version;
}

async function sendRefresh(scope: SendScope, request: RefreshRequest, found: ReturnType<typeof cardFor>) {
  const { ctx, binding, attempt, day } = scope;
  const { card, basis } = found;
  const lifetimeId = basis.value.lifetimeId;
  if (lifetimeId === null) throw new Error("SESSION_MEMBER_CHANGED");
  assertRefreshable(card, request);
  for (const [index, browserSessionId] of request.browserIds.entries()) {
    const next = (index === 0 ? day : attempt.snapshot)?.workerCards.find(entry => entry.workerId === card.workerId);
    const expectedVersion = refreshVersion(next, card, request, lifetimeId);
    if (expectedVersion === undefined) return attemptResult(ctx, request, attempt);
    const commandId = request.nativeCommandIds?.[index] ?? (index === 0 ? request.id : crypto.randomUUID());
    const outcome = await dispatch(scope, { ...envelope(commandId, binding), type: "refresh-browser", target: { workerId: card.workerId, lifetimeId, expectedVersion, browserSessionId } });
    if (outcome.kind !== "confirmed") return attemptResult(ctx, request, attempt, outcome);
  }
  return attemptResult(ctx, request, attempt);
}

async function sendControl(scope: SendScope, request: ControlRequest, found: ReturnType<typeof cardFor>) {
  const { card, basis } = found;
  const target = { workerId: card.workerId, workflowId: card.workflowId, lifetimeId: basis.value.lifetimeId, expectedVersion: basis.value.version };
  if (request.action === "stop" && card.sample === true) scope.attempt.sampleStopWorkerId = card.workerId;
  const outcome = await dispatch(scope, { ...envelope(request.id, scope.binding), type: `${request.action}-worker`, target });
  return attemptResult(scope.ctx, request, scope.attempt, outcome);
}

function runSend(scope: SendScope, request: SessionPreviewRequest): Promise<SessionPreviewResult> {
  if (request.action === "add") return sendAdd(scope, request);
  const found = cardFor(scope.day.workerCards, request);
  return request.action === "refresh" ? sendRefresh(scope, request, found) : sendControl(scope, request, found);
}

export async function sendCommand(ctx: PortContext, request: SessionPreviewRequest): Promise<SessionPreviewResult> {
  if (ctx.attempts.has(request.id)) throw new Error("SESSION_COMMAND_ALREADY_SUBMITTED");
  const binding = requireBinding(ctx);
  if (binding.dayState.day.state !== "loaded") return refusedResult(request);
  const day = binding.dayState.day.value;
  const authority = day.workerAuthority;
  if (authority.state !== "present") return refusedResult(request);
  const attempt: NativeAttempt = { body: JSON.stringify(request), actor: binding.scope.actorId, client: binding.client, authority: binding.scope.authority, commands: [], expected: request.action === "refresh" ? request.browserIds.length : 1 };
  ctx.attempts.set(request.id, attempt);
  try {
    return await runSend({ ctx, binding, attempt, day, authority }, request);
  } catch (cause) {
    attempt.cause = cause;
    return attempt.commands.length === 0 ? refusedResult(request) : uncertainResult(request);
  } finally { attempt.snapshot = undefined; }
}
