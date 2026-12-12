import { RunDetailWireSchema, type RunCaptureAvailabilityWire, type RunDetailWire } from "../../../../models/dashboard/run-detail.js";
import { setRunViewFacts, type ReadModel } from "../../../storage/sqlite/read-model/read-model.js";
import type { ViewKey } from "../../../storage/sqlite/read-model/model-protocol.js";

interface Target { readonly runId: string; readonly captures: RunCaptureAvailabilityWire }
type Request = (Target & { kind: "detail" | "panel" }) | { kind: "panels"; targets: readonly Target[] };

function verifiedDetail(detail: RunDetailWire, target: Target) {
  if (detail.runId !== target.runId) throw new Error("dashboard-model-detail-identity-mismatch");
  const availableSections = [...detail.availableSections];
  if (target.captures.state === "available") {
    const index = availableSections.findIndex(name => name === "parked-write" || name === "identity-gate");
    availableSections.splice(index < 0 ? availableSections.length : index, 0, "captures");
  }
  return RunDetailWireSchema.parse({ ...detail, captures: target.captures, availableSections });
}

export async function openRunBodies(model: ReadModel | undefined, request: Request, facts: string, options: {
  signal: AbortSignal | undefined;
  unwrap: (body: string) => string | undefined;
  panel: (input: unknown) => { detail: RunDetailWire };
}) {
  if (model === undefined) throw new Error("dashboard-run-model-missing");
  const controller = new AbortController();
  const signals = [controller.signal, AbortSignal.timeout(5_000)];
  if (options.signal !== undefined) signals.push(options.signal);
  const signal = AbortSignal.any(signals);
  const targets = request.kind === "panels" ? request.targets : [request];
  const keys = targets.map((target): ViewKey => request.kind === "detail" ? `run-detail:${target.runId}` : `run-panel:${target.runId}`);
  setRunViewFacts(model, facts);
  try {
    await Promise.all(keys.map(key => model.open(key, signal)));
    const bodies = targets.map((target, index) => {
      const key = keys[index];
      const current = key === undefined ? undefined : model.body(key);
      if (current === undefined) throw new Error("dashboard-model-open-body-missing");
      const body = options.unwrap(current.body);
      if (body === undefined) throw new Error("dashboard-run-model-reply-missing");
      const value: unknown = JSON.parse(body);
      if (request.kind === "detail") return verifiedDetail(RunDetailWireSchema.parse(value), target);
      const panel = options.panel(value);
      return { ...panel, detail: verifiedDetail(panel.detail, target) };
    });
    return JSON.stringify(request.kind === "panels" ? bodies : bodies[0]);
  } finally { controller.abort(); }
}
