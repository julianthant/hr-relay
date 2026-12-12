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

export function affectedRuns(model: ModelEntities, changes: ReturnType<typeof readModelChanges>) {
  const affected = new Set<string>();
  for (const [id, next] of changes.changed) {
    ancestors(id, model, affected);
    if (next?.parent !== undefined) ancestors(next.parent.runId, model, affected);
  }
  if (changes.items.size > 0) {
    for (const [id, row] of model.archived) if (changes.items.has(row.item)) ancestors(id, model, affected);
  }
  return (id: string) => {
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
