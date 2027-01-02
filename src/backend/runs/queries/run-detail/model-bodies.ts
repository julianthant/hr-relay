import { setImmediate as nextTurn } from "node:timers/promises";
import { DashboardReadModelError } from "../../../storage/sqlite/authority-errors.js";
import { RunDetailWireSchema, type RunCaptureAvailabilityWire, type RunDetailWire } from "../../../../models/dashboard/run-detail.js";
import { ReadSupersededError } from "../../../storage/sqlite/dashboard-read-host.js";
import { setRunViewFacts, type ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import type { ViewKey } from "../../../storage/sqlite/read-model/model-protocol.js";

interface Target { readonly runId: string; readonly captures: RunCaptureAvailabilityWire }
type Request = (Target & { kind: "detail" | "panel" }) | { kind: "panels"; targets: readonly Target[] };

export function verifiedDetail(detail: RunDetailWire, target: Target) {
  if (detail.runId !== target.runId) throw new Error("dashboard-model-detail-identity-mismatch");
  if (target.captures.state !== "available") {
    const { omittedSteps, decision, settledSaveDecisions, availableSections, ...prefix } = detail;
    return { ...prefix, captures: target.captures, omittedSteps, decision, settledSaveDecisions, availableSections };
  }
  const availableSections = [...detail.availableSections];
  const index = availableSections.findIndex(name => name === "parked-write" || name === "identity-gate");
  availableSections.splice(index < 0 ? availableSections.length : index, 0, "captures");
  return RunDetailWireSchema.parse({ ...detail, captures: target.captures, availableSections });
}

export async function readModelSlot(slots: Map<string, AbortController>, slot: string | undefined,
  signal: AbortSignal | undefined, read: (signal: AbortSignal | undefined) => Promise<string>) {
  if (slot === undefined) return read(signal);
  const controller = new AbortController();
  const previous = slots.get(slot);
  slots.set(slot, controller);
  previous?.abort(new ReadSupersededError());
  try {
    const body = await read(signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]));
    controller.signal.throwIfAborted();
    return body;
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    if (slots.get(slot) === controller) slots.delete(slot);
  }
}

const pendingModels = new WeakMap<AbortSignal, ReadModel>();

export function modelDeadlineError(signal: AbortSignal, error?: unknown) {
  if (error instanceof DashboardReadModelError) return error;
  return pendingModels.get(signal)?.position().state === "rebuilding" ? new DashboardReadModelError() : undefined;
}

const panelSelections = new WeakMap<AbortSignal, number>();
let panelSelectionOrder = 0;

export function markPanelSelection(signal: AbortSignal): void {
  if (!panelSelections.has(signal)) panelSelections.set(signal, ++panelSelectionOrder);
}

export function panelSelection(signal: AbortSignal): number | undefined {
  return panelSelections.get(signal);
}

async function openTogether(model: ReadModel, keys: readonly ViewKey[], signal: AbortSignal, panelSignal?: AbortSignal) {
  const openView = model.open.bind(model);
  await Promise.all(keys.map(key => openView(key, signal)));
  for (;;) {
    if (signal.aborted) throw new DashboardReadModelError(signal.reason);
    const bodies = keys.flatMap(key => model.body(key)?.body ?? []);
    if (bodies.length === keys.length) {
      if (panelSignal !== undefined) markPanelSelection(panelSignal);
      return bodies;
    }
    await nextTurn();
    const retry = new AbortController();
    const held = AbortSignal.any([signal, retry.signal]);
    try { await Promise.all(keys.filter(key => model.body(key) === undefined).map(key => openView(key, held))); }
    finally { retry.abort(); }
  }
}

export async function openRunBodies(model: ReadModel | undefined, request: Request, facts: string, options: {
  signal: AbortSignal | undefined;
  panelSignal?: AbortSignal | undefined;
  unwrap: (body: string) => string | undefined;
  panel: (input: unknown) => { detail: RunDetailWire };
}) {
  if (model === undefined) throw new DashboardReadModelError(new Error("dashboard-run-model-missing"));
  const controller = new AbortController();
  const signals = [controller.signal, AbortSignal.timeout(5_000)];
  if (options.signal !== undefined) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  const targets = request.kind === "panels" ? request.targets : [request];
  const keys = targets.map((target): ViewKey => request.kind === "detail" ? `run-detail:${target.runId}` : `run-panel:${target.runId}`);
  setRunViewFacts(model, facts);
  const owner = options.panelSignal ?? options.signal;
  if (owner !== undefined) pendingModels.set(owner, model);
  try {
    const opened = await openTogether(model, keys, signal, options.panelSignal);
    const bodies = targets.map((target, index) => {
      const current = opened[index];
      if (current === undefined) throw new Error("dashboard-model-open-body-missing");
      const body = options.unwrap(current);
      if (body === undefined) throw new Error("dashboard-run-model-reply-missing");
      const value: unknown = JSON.parse(body);
      if (request.kind === "detail") return verifiedDetail(RunDetailWireSchema.parse(value), target);
      const panel = options.panel(value);
      return { ...panel, detail: verifiedDetail(panel.detail, target) };
    });
    return JSON.stringify(request.kind === "panels" ? bodies : bodies[0]);
  } finally {
    if (owner !== undefined) pendingModels.delete(owner);
    controller.abort();
  }
}
