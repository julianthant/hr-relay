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
  withSnapshot?(read: () => boolean, dirty: ReadonlySet<ViewKey>, repin: ReadonlySet<ViewKey>): boolean;
  highWaterMark(): number | undefined;
  render(input: RunViewInput): unknown;
  updateFacts?(facts: string): void;
}

type Factory = (context: Pick<LaneReadContext, "start" | "native" | "history" | "retain">) => RunView;
let load: (() => Promise<Factory>) | undefined;

export function registerRunView(loader: () => Promise<Factory>): void {
  load = loader;
}

function needsRun(keys: ReadonlySet<ViewKey>) {
  for (const key of keys) if (key.startsWith("run-")) return true;
  return false;
}

export function retainRunView(sources: Pick<LaneReadContext, "start" | "native" | "history">, schedule: () => void) {
  const loader = load;
  const retained: { close(): void }[] = [];
  let loaded: RunView | undefined, factory: Factory | undefined, facts: string | undefined;
  let pending: Promise<void> | undefined;
  const view: RunView | undefined = loader === undefined ? undefined : {
    withSnapshot(read, dirty, repin) {
      if (loaded === undefined) {
        if (!needsRun(dirty) && !needsRun(repin)) return read();
        if (factory === undefined) {
          pending ??= loader().then(create => {
            factory = create;
          }, (cause: unknown) => {
            factory = () => { throw new Error("dashboard-run-view-load-failed", { cause }); };
          }).then(schedule);
          return false;
        }
        const current = factory({ ...sources, retain: resource => { retained.push(resource); } });
        if (facts !== undefined) current.updateFacts?.(facts);
        loaded = current;
      }
      return loaded.withSnapshot === undefined ? read() : loaded.withSnapshot(read, dirty, repin);
    },
    highWaterMark: () => loaded?.highWaterMark(),
    updateFacts(value) {
      facts = value;
      loaded?.updateFacts?.(value);
    },
    render(input) {
      if (loaded === undefined) throw new Error("dashboard-run-view-not-loaded");
      return loaded.render(input);
    },
  };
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
