import type { AuthorityDatabase } from "../authority-database.js";
import type { ViewKey } from "./model-protocol.js";
import type { LaneReadContext } from "../dashboard-read-host.js";
import { runEvidence, type ModelEntities, type readModelChanges } from "./model-entities.js";

export interface RunViewInput {
  readonly id: string;
  readonly panel: boolean;
  readonly entities: { readonly runs: Pick<ModelEntities["runs"], "get"> };
  readonly entity: ReturnType<ModelEntities["runs"]["get"]>;
}

export interface RunView {
  withSnapshot?<T>(read: () => T): T;
  highWaterMark(): number;
  render(input: RunViewInput): unknown;
  updateFacts?(facts: string): void;
  readonly warm?: {
    suits(entity: NonNullable<RunViewInput["entity"]>): boolean;
    log(id: string): "empty" | "short" | "long";
  };
}

type Factory = (context: Pick<LaneReadContext, "start" | "native" | "history" | "retain">) => RunView;
let load: (() => Promise<Factory>) | undefined;

export function registerRunView(loader: () => Promise<Factory>): void {
  load = loader;
}

export function loadRunView() {
  return load?.();
}

export function retainRunView(factory: Factory | undefined, sources: Pick<LaneReadContext, "start" | "native" | "history">) {
  const retained: { close(): void }[] = [];
  const view = factory?.({ ...sources, retain: resource => { retained.push(resource); } });
  return { view, close() { for (const resource of retained.reverse()) resource.close(); } };
}

export interface RunReads {
  readonly tables: Set<string>;
  readonly runs: Set<string>;
  readonly items: Set<string>;
}

interface RunSource {
  readonly database: AuthorityDatabase;
  readonly history: AuthorityDatabase;
  readonly runView?: RunView | undefined;
  readonly reads: Map<ViewKey, RunReads>;
}

function observe<T>({ database, history }: RunSource, reads: RunReads, render: () => T): T {
  const record = (table: string) => { reads.tables.add(table); };
  const native = database.changes.observeReads;
  const archived = history.changes.observeReads;
  if (native === archived) return native(record, render);
  return database.withAuthorityReadSnapshot(() => native(record, () => archived(record, render)));
}

function recordItem(reads: RunReads, entity: RunViewInput["entity"]) {
  if (!entity) return;
  const { workflow, itemId } = entity.run.envelope;
  reads.items.add(JSON.stringify([workflow, itemId]));
}

export function renderRun(source: RunSource, model: ModelEntities, key: ViewKey, id: string) {
  const reads: RunReads = { tables: new Set(), runs: new Set(), items: new Set() };
  const get = (runId: string) => {
    reads.runs.add(runId);
    const entity = model.runs.get(runId);
    recordItem(reads, entity);
    return entity;
  };
  const body = observe(source, reads, () => {
    let entity = get(id);
    if (model.archived.has(id)) {
      const run = source.history.authority.runs.get(id);
      if (run === undefined) throw new Error("dashboard-model-history-run-unavailable");
      entity = runEvidence(source.history.authority, run);
      recordItem(reads, entity);
    }
    if (source.runView === undefined) return entity ?? null;
    return source.runView.render({ entities: { runs: { get } }, entity, id, panel: key.startsWith("run-panel:") });
  });
  source.reads.set(key, reads);
  return body;
}

export function runChanged(reads: RunReads | undefined, changes: ReturnType<typeof readModelChanges>): boolean {
  if (!reads) throw new Error("dashboard-model-run-reads-missing");
  for (const table of changes.tables) if (reads.tables.has(table)) return true;
  for (const id of reads.runs) if (changes.changed.has(id)) return true;
  for (const item of reads.items) if (changes.items.has(item)) return true;
  return false;
}
