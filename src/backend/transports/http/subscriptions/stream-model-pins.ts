import { systemClock } from "../../../../rules/time/clock.js";
import { setRunViewFacts, type ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import type { ModelFrame, QueueInput, ViewKey, ViewRefusal } from "../../../storage/sqlite/read-model/model-protocol.js";
import { DashboardReadModelError } from "../../../storage/sqlite/authority-errors.js";
import type { ModelStream } from "./stream-model.js";
import type { StreamOutbox } from "./stream-outbox.js";

type Live = Extract<ModelFrame, { state: "live" }>;
export type TopicOwners = { owners: Map<StreamOutbox, Topic>; fail: (owner: StreamOutbox, error: unknown) => void };

interface Pinned {
  readonly key: ViewKey;
  seq: number;
  value?: string | number;
  needsBaseline?: true;
  processRevision?: number;
  validUntil?: number | undefined;
  openingPosition?: number;
  openRequest?: number;
  factsRequest?: number;
}

export interface Topic {
  readonly day: Pinned;
  readonly panel?: Pinned;
}

function requiredRequest(pin: Pinned): number | undefined {
  return pin.openRequest === undefined ? undefined : Math.max(pin.openRequest, pin.factsRequest ?? 0);
}

function acknowledgedView(frame: Live, pin: Pinned) {
  const request = requiredRequest(pin);
  if (request === undefined || frame.acknowledged < request) return undefined;
  return frame.views.find(item => item.key === pin.key);
}

function takeValue(pin: Pinned, seq: number, value: Pinned["value"]): boolean {
  const differentValue = pin.value !== undefined && pin.value !== value;
  const advanced = pin.openingPosition === undefined ? seq > pin.seq : pin.value === undefined && seq > pin.openingPosition;
  const updated = pin.needsBaseline === true || differentValue || advanced;
  delete pin.needsBaseline;
  pin.value = value;
  pin.seq = seq;
  return updated;
}

function reachedPosition(pin: Pinned, seq: number, body: string): boolean {
  if (seq >= pin.seq) return true;
  if (pin.openingPosition !== undefined) pin.value ??= body;
  return false;
}

export function changed(frame: Live, pin: Pinned | undefined) {
  if (pin === undefined) return undefined;
  const view = acknowledgedView(frame, pin);
  if (view === undefined) return undefined;
  const seq = view.bodySeq ?? frame.seq;
  if (!reachedPosition(pin, seq, view.body)) return undefined;
  const day = pin.key.startsWith("queue-day:");
  if (day && (view.processRevision ?? -1) < (pin.processRevision ?? -1)) return undefined;
  if (day) {
    if (view.processRevision !== undefined) pin.processRevision = view.processRevision;
    if (pin.validUntil !== undefined && pin.validUntil !== view.validUntil) pin.needsBaseline = true;
    pin.validUntil = view.validUntil;
  }
  return takeValue(pin, seq, day ? view.processRevision : view.body) ? view : undefined;
}

function refusalFor(pin: Pinned | undefined, refused: ReadonlyMap<ViewKey, ViewRefusal["cause"]>, acknowledged: number) {
  return pin?.openRequest !== undefined && pin.openRequest <= acknowledged ? refused.get(pin.key) : undefined;
}

export function refusedTopic(topic: Topic, refused: ReadonlyMap<ViewKey, ViewRefusal["cause"]>, acknowledged: number) {
  return refusalFor(topic.day, refused, acknowledged) ?? refusalFor(topic.panel, refused, acknowledged);
}

export function panelFence(owners: TopicOwners["owners"], run: StreamOutbox["run"]) {
  let minimum: number | undefined;
  let position = 0;
  for (const [owner, { panel }] of owners) {
    if (owner.run !== run || !owner.isOpen || panel === undefined) continue;
    const request = requiredRequest(panel);
    if (request === undefined) return undefined;
    minimum = Math.max(minimum ?? 0, request);
    position = Math.max(position, panel.seq);
  }
  return minimum === undefined ? undefined : { request: minimum, position };
}

function openPin(model: ReadModel, pin: Pinned, signal: AbortSignal, queue?: QueueInput) {
  return model.open(pin.key, signal, queue, {
    onIssued: request => { pin.openRequest = request; },
    minimum: () => pin.openingPosition === undefined || pin.openRequest === undefined
      ? undefined : { request: pin.openRequest, position: pin.openingPosition },
  });
}

export type OpeningBaseline = {
  position: number;
  resumed: boolean;
  processRevision: number | undefined;
  validUntil: number | undefined;
  panel: { position: number; revision: number | undefined } | undefined;
};

function dayPin(owner: StreamOutbox, { position, resumed, processRevision, validUntil }: OpeningBaseline, revision: number | undefined): Pinned {
  const minimumRevision = Math.max(processRevision ?? -1, revision ?? -1);
  const needsBaseline = resumed || (processRevision === undefined && revision !== undefined);
  return { key: `queue-day:${owner.day}`, seq: position, validUntil,
    ...(needsBaseline ? { needsBaseline: true } : {}),
    ...(processRevision === undefined ? {} : { value: processRevision }),
    ...(minimumRevision < 0 ? {} : { processRevision: minimumRevision }) };
}

function panelPin(owner: StreamOutbox, { panel }: OpeningBaseline, revision: number | undefined): Pinned | undefined {
  if (owner.run === undefined) return undefined;
  if (panel === undefined) throw new DashboardReadModelError();
  const needsBaseline = panel.revision !== undefined && revision !== panel.revision;
  return { key: `run-panel:${owner.run}`, seq: panel.position, openingPosition: panel.position, ...(needsBaseline ? { needsBaseline: true } : {}) };
}

export function pinTopics(owner: StreamOutbox, baseline: OpeningBaseline, stream: ModelStream, context: TopicOwners) {
  const signal = owner.monthCountRead.signal;
  if (signal.aborted) return;
  const { model } = stream;
  if (model === undefined) throw new DashboardReadModelError();
  const current = stream.queueFacts?.();
  const day = dayPin(owner, baseline, current?.revision);
  const panel = panelPin(owner, baseline, current?.revision);
  const topic: Topic = { day, ...(panel === undefined ? {} : { panel }) };
  context.owners.set(owner, topic);
  signal.addEventListener("abort", () => { context.owners.delete(owner); }, { once: true });
  const rejected = (error: unknown) => { if (!signal.aborted) context.fail(owner, error); };
  const queue = current === undefined ? undefined : { revision: current.revision, facts: JSON.stringify(current.facts) };
  void openPin(model, topic.day, signal, queue).catch(rejected);
  if (panel !== undefined) {
    if (stream.runFacts !== undefined) setRunViewFacts(model, stream.runFacts());
    void openPin(model, panel, signal).catch(rejected);
  }
}

function refreshView(model: ReadModel, key: ViewKey, owner: StreamOutbox, options: {
  fail: TopicOwners["fail"]; queue?: QueueInput; onIssued?: (request: number) => void;
}): Promise<void> {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, owner.monthCountRead.signal]);
  return model.open(key, signal, options.queue, { onIssued: options.onIssued })
    .then(() => undefined)
    .catch((error: unknown) => { if (!signal.aborted) options.fail(owner, error); })
    .finally(() => controller.abort());
}

function refreshPanelFacts(model: ReadModel, runFacts: ModelStream["runFacts"], { owners, fail }: TopicOwners): void {
  if (runFacts === undefined) return;
  const selected = [...owners].find(([, topic]) => topic.panel !== undefined);
  const panel = selected?.[1].panel;
  if (selected === undefined || panel === undefined) return;
  const [owner] = selected;
  setRunViewFacts(model, runFacts());
  void refreshView(model, panel.key, owner, { fail, onIssued(request) {
    for (const { panel } of owners.values()) {
      if (panel === undefined) continue;
      panel.factsRequest = request;
      if (panel.value === undefined) panel.needsBaseline = true;
    }
  } });
}

function refreshExpiredDays(model: ReadModel, { owners, fail }: TopicOwners, requested: Set<ViewKey>) {
  const now = systemClock.nowMs();
  for (const [owner, { day }] of owners) {
    const { key, validUntil } = day;
    if (validUntil === undefined || validUntil > now || requested.has(key)) continue;
    requested.add(key);
    void refreshView(model, key, owner, { fail, onIssued(request) {
      for (const topic of owners.values()) if (topic.day.key === key) topic.day.factsRequest = request;
    } }).finally(() => requested.delete(key));
  }
}

export function watchWorkerFacts(stream: ModelStream, owners: Map<StreamOutbox, Topic>, fail: TopicOwners["fail"]) {
  const { model, queueFacts } = stream;
  if (model === undefined || queueFacts === undefined) return;
  const pendingExpiry = new Set<ViewKey>();
  let revision = queueFacts().revision;
  return () => {
    const first = owners.entries().next().value;
    if (first === undefined || model.position().state !== "live") return;
    const current = queueFacts();
    if (revision === current.revision) return refreshExpiredDays(model, { owners, fail }, pendingExpiry);
    revision = current.revision;
    for (const { day } of owners.values()) day.processRevision = Math.max(day.processRevision ?? revision, revision);
    const [owner, topic] = first;
    void refreshView(model, topic.day.key, owner, { fail, queue: { revision, facts: JSON.stringify(current.facts) } });
    refreshPanelFacts(model, stream.runFacts, { owners, fail });
  };
}
