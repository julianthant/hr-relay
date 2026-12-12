import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import type { LaneReadContext } from "../dashboard-read-host.js";
import type { ModelEntities, readModelChanges } from "./model-entities.js";

export interface RunViewInput {
  readonly id: string;
  readonly panel: boolean;
  readonly entities: ModelEntities;
  readonly entity: ReturnType<ModelEntities["runs"]["get"]>;
}

export interface RunView {
  withSnapshot?<T>(read: () => T): T;
  highWaterMark(): number;
  render(input: RunViewInput): unknown;
  updateFacts?(facts: string): void;
}

type Factory = (context: Pick<LaneReadContext, "start" | "native" | "history" | "retain">) => RunView;
let load: (() => Promise<Factory>) | undefined;

export function registerRunView(loader: () => Promise<Factory>): void {
  load = loader;
}

export function loadRunView() {
  return load?.();
}

function parentOf(model: ModelEntities, id: string) {
  return model.runs.get(id)?.parent?.runId ?? model.archived.get(id)?.parentId;
}

function ancestors(id: string, model: ModelEntities, affected: Set<string>) {
  let current: string | undefined = id;
  while (current !== undefined && !affected.has(current)) {
    affected.add(current);
    current = parentOf(model, current);
  }
}

type Changes = ReturnType<typeof readModelChanges>;

function claimedWorkerId(run: RunRecord | undefined) {
  return run && runClaim(run)?.workerId;
}

function parkedCheckDependencies(model: ModelEntities, changes: Changes) {
  if (changes.tables.has("command_audits") || changes.tables.has("worker_slots")) return () => true;
  const workflows = new Set<string>();
  for (const [id, next] of changes.changed) {
    const previous = model.runs.get(id)?.run;
    const current = next?.run;
    if (previous === current) continue;
    const before = claimedWorkerId(previous);
    const after = claimedWorkerId(current);
    if (before === after) continue;
    if (previous && before) workflows.add(previous.envelope.workflow);
    if (current && after) workflows.add(current.envelope.workflow);
  }
  return (workflow: string) => workflows.has(workflow);
}

function panelDependencies(model: ModelEntities, changes: Changes) {
  const checkChanged = parkedCheckDependencies(model, changes);
  const items = new Set<string>(), fingerprints = new Set<string>();
  const attemptsChanged = changes.tables.has("runs") || changes.tables.has("deleted_runs");
  const failuresChanged = changes.tables.has("run_failures");
  for (const [id, next] of changes.changed) {
    for (const row of [model.runs.get(id), next]) {
      if (row === undefined) continue;
      const { workflow, itemId } = row.run.envelope;
      if (attemptsChanged) items.add(JSON.stringify([workflow, itemId]));
      if (failuresChanged) row.failures.forEach(failure => fingerprints.add(failure.fingerprint));
    }
  }
  return (id: string) => {
    const row = model.runs.get(id);
    if (row === undefined) {
      const archived = model.archived.get(id);
      return archived !== undefined && (changes.workbook || failuresChanged || items.has(archived.item));
    }
    if (changes.workbook && row.run.input.workbookReferences !== undefined) return true;
    const { workflow, itemId } = row.run.envelope;
    if (row.run.lifecycle.state === "parked-write" && checkChanged(workflow)) return true;
    if (row.failures.length === 0) return false;
    return items.has(JSON.stringify([workflow, itemId])) || row.failures.some(failure => fingerprints.has(failure.fingerprint));
  };
}

export function affectedRuns(model: ModelEntities, changes: Changes) {
  const panelAffected = panelDependencies(model, changes);
  const affected = new Set<string>();
  for (const [id, next] of changes.changed) {
    ancestors(id, model, affected);
    if (next?.parent !== undefined) ancestors(next.parent.runId, model, affected);
  }
  if (changes.items.size > 0) {
    for (const [id, row] of model.archived) if (changes.items.has(row.item)) ancestors(id, model, affected);
  }
  return (id: string, panel: boolean) => {
    if (panel && panelAffected(id)) return true;
    const seen = new Set<string>();
    let current: string | undefined = id;
    while (current !== undefined && !seen.has(current)) {
      if (affected.has(current)) return true;
      seen.add(current);
      current = parentOf(model, current);
    }
    return false;
  };
}
