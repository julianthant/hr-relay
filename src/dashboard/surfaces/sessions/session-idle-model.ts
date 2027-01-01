import { useEffect, useRef, useState } from 'react';
import { visibleInterval } from '../../state/served-clock.js';
import { systemClock, type Clock } from '../../../rules/time/clock.js';
import { sessionWorkerAuthorityKey, sessionWorkerLifetimeKey, type SessionsViewState } from './sessions-view-model.js';
import type { RefreshRequest, SessionPreviewOperation, SessionPreviewRequest } from "./session-preview-contract.js";

export const IDLE_REFRESH_MS = 5 * 60_000;
type Deadline = { browserIds: readonly string[]; authorityKey?: string; lifetimeKey?: string; dueAt: number; attempted: boolean; requestId?: string; nativeCommandIds?: readonly string[] };
export type IdleSessionCountdown = Readonly<{ dueAt: number; waiting: boolean }>;
type SessionWorker = Extract<SessionsViewState, { state: 'ready' }>['workers'][number];
type Operations = Readonly<Record<string, SessionPreviewOperation>>;

function browsersReady(worker: SessionWorker): boolean {
  if (worker.authority === undefined) return worker.browsers.every(browser => browser.state === 'ready');
  return worker.authority.browsers.every(browser => browser.observation?.state === "present" && browser.observation.health === "authenticated");
}

function refreshable(worker: SessionWorker): boolean {
  if (worker.state !== 'idle') return false;
  if (worker.authority === undefined) return worker.browsers.length > 0 && browsersReady(worker);
  return worker.authority.browsers.length > 0 && browsersReady(worker) && worker.authority.controls?.basis.state === 'present';
}

function eligibleWorkers(data: SessionsViewState): SessionWorker[] {
  return data.state === 'ready' && !data.stale && data.readOnlyReason === undefined ? data.workers.filter(refreshable) : [];
}

function workerBrowserIds(worker: SessionWorker): string[] {
  return (worker.authority?.browsers.map(browser => browser.sessionId) ?? worker.browsers.map(browser => browser.id)).sort();
}

function sameIds(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

type SyncPlan = 'drop' | 'keep' | 'schedule';

function awaitingAttempt(prior: Deadline | undefined, lifetimeKey: string | undefined, operation: SessionPreviewOperation | undefined): boolean {
  return prior?.attempted === true && prior.lifetimeKey === lifetimeKey && operation !== undefined && operation.request.id === prior.requestId;
}

function syncPlan(prior: Deadline | undefined, next: Omit<Deadline, 'dueAt' | 'attempted'>, operation: SessionPreviewOperation | undefined): SyncPlan {
  if (operation !== undefined && operation.request.action !== "refresh" && operation.state === "pending") return 'drop';
  if (awaitingAttempt(prior, next.lifetimeKey, operation)) return 'keep';
  if (operation?.request.action === "refresh" && ["pending", "refused"].includes(operation.state)) return 'drop';
  return !sameIds(prior?.browserIds, next.browserIds) || prior?.authorityKey !== next.authorityKey ? 'schedule' : 'keep';
}

function confirmedWorkerStale(worker: SessionWorker, request: RefreshRequest, deadline: Deadline): boolean {
  if (worker.state !== "idle" || !sameIds(workerBrowserIds(worker), request.browserIds) || !browsersReady(worker)) return true;
  return worker.authority !== undefined && sessionWorkerLifetimeKey(worker.authority) !== deadline.lifetimeKey;
}

function attemptedRequest(deadline: Deadline, request: RefreshRequest): boolean {
  return deadline.attempted && deadline.requestId === request.id && deadline.authorityKey === request.authorityKey && sameIds(deadline.browserIds, request.browserIds);
}

export class IdleSessionSchedule {
  private deadlines = new Map<string, Deadline>();
  sync(data: SessionsViewState, now: number, operations: Operations = {}) {
    const eligible = eligibleWorkers(data);
    const ids = new Set(eligible.map(worker => worker.id));
    for (const id of this.deadlines.keys()) if (!ids.has(id)) this.deadlines.delete(id);
    for (const worker of eligible) {
      const browserIds = workerBrowserIds(worker);
      const authorityKey = worker.authority === undefined ? undefined : sessionWorkerAuthorityKey(worker.authority);
      const lifetimeKey = worker.authority === undefined ? JSON.stringify(browserIds) : sessionWorkerLifetimeKey(worker.authority);
      const plan = syncPlan(this.deadlines.get(worker.id), { browserIds, authorityKey, lifetimeKey }, operations[worker.id]);
      if (plan === 'drop') this.deadlines.delete(worker.id);
      if (plan === 'schedule') this.deadlines.set(worker.id, { browserIds, authorityKey, lifetimeKey, dueAt: now + IDLE_REFRESH_MS, attempted: false });
    }
  }
  due(now: number, blocked: (target: string) => boolean): SessionPreviewRequest[] {
    return [...this.deadlines].flatMap(([target, deadline]) => {
      if (deadline.attempted || deadline.dueAt > now || blocked(target)) return [];
      const requestId = crypto.randomUUID();
      deadline.attempted = true;
      deadline.requestId = requestId;
      deadline.nativeCommandIds = deadline.browserIds.map((_, index) => index === 0 ? requestId : crypto.randomUUID());
      return [{ id: requestId, nativeCommandIds: deadline.nativeCommandIds, authorityKey: deadline.authorityKey, target, action: 'refresh', browserIds: deadline.browserIds }];
    });
  }
  confirm(request: SessionPreviewRequest, now: number, data?: SessionsViewState) {
    if (request.action !== 'refresh') return;
    const deadline = this.deadlines.get(request.target);
    if (deadline === undefined || !attemptedRequest(deadline, request)) return;
    const worker = data?.state === "ready" ? data.workers.find(entry => entry.id === request.target) : undefined;
    if (worker !== undefined && confirmedWorkerStale(worker, request, deadline)) return;
    const authority = worker?.authority === undefined ? {} : { authorityKey: sessionWorkerAuthorityKey(worker.authority) };
    this.deadlines.set(request.target, { ...deadline, ...authority, dueAt: now + IDLE_REFRESH_MS, attempted: false });
  }
  countdowns(): Readonly<Record<string, IdleSessionCountdown>> {
    return Object.fromEntries([...this.deadlines].map(([id, deadline]) => [id, { dueAt: deadline.dueAt, waiting: deadline.attempted }]));
  }
  view(now: number): Readonly<Record<string, { remainingMs: number; waiting: boolean }>> {
    return Object.fromEntries(Object.entries(this.countdowns()).map(([id, { dueAt, waiting }]) => [id, { remainingMs: Math.max(0, dueAt - now), waiting }]));
  }
}

function refreshBlocked(operations: Operations, target: string): boolean {
  const operation = operations[target];
  return operation !== undefined && ['pending', 'refused'].includes(operation.state);
}

type IdleRefreshOptions = Readonly<{ active?: boolean; clock?: Clock }>;

export function useIdleSessionRefresh(data: SessionsViewState, operations: Operations, send: (request: SessionPreviewRequest) => Promise<void>,
  { active = true, clock = systemClock }: IdleRefreshOptions = {}) {
  const schedule = useRef(new IdleSessionSchedule());
  const latest = useRef({ active, data, operations, send });
  latest.current = { active, data, operations, send };
  const [countdowns, setCountdowns] = useState<Readonly<Record<string, IdleSessionCountdown>>>({});
  const shown = useRef(countdowns);
  const publish = () => {
    const next = schedule.current.countdowns();
    if (JSON.stringify(next) !== JSON.stringify(shown.current)) { shown.current = next; setCountdowns(next); }
  };
  const operationKey = JSON.stringify(Object.entries(operations).map(([target, operation]) => [target, operation.request.id, operation.request.action, operation.state]));
  useEffect(() => { schedule.current.sync(data, clock.nowMs(), latest.current.operations); publish(); }, [data, operationKey, clock]);
  const counting = Object.values(countdowns).some(countdown => !countdown.waiting);
  useEffect(() => {
    if (!active || !counting) return;
    const advance = () => {
      if (!latest.current.active || document.visibilityState !== "visible") return;
      for (const request of schedule.current.due(clock.nowMs(), target => refreshBlocked(latest.current.operations, target))) void latest.current.send(request);
      publish();
    };
    advance();
    return visibleInterval(1000, advance);
  }, [active, clock, counting]);
  const confirmed = (request: SessionPreviewRequest, readback?: SessionsViewState) => {
    schedule.current.confirm(request, clock.nowMs(), readback ?? latest.current.data);
    publish();
  };
  return { countdowns, confirmed };
}
