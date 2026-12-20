import type { AuthorityDatabase } from "../authority-database.js";
import type { readModelChanges } from "./model-entities.js";

export interface ViewReads {
  scan: boolean;
  readonly tables: Set<string>;
  readonly runs: Set<string>;
  readonly items: Set<string>;
}

interface RunSource {
  readonly database: AuthorityDatabase;
  readonly history: AuthorityDatabase;
}

function observe<T>({ database, history }: RunSource, reads: ViewReads, render: () => T): T {
  const record = (table: string) => { reads.tables.add(table); };
  const native = database.changes.observeReads;
  const archived = history.changes.observeReads;
  if (native === archived) return native(record, render);
  return database.withAuthorityReadSnapshot(() => native(record, () => archived(record, render)));
}

export function readsChanged(reads: ViewReads, changes: ReturnType<typeof readModelChanges>): boolean {
  if (reads.scan && changes.rows.size > 0) return true;
  for (const table of changes.tables) if (reads.tables.has(table)) return true;
  for (const id of reads.runs) if (changes.rows.has(id)) return true;
  for (const item of reads.items) if (changes.items.has(item)) return true;
  return false;
}

let current: ViewReads | undefined;

export function currentReads() {
  if (!current) throw new Error("dashboard-model-read-scope-missing");
  return current;
}

export function observeView<T>(source: RunSource, render: () => T) {
  const reads: ViewReads = { tables: new Set(), runs: new Set(), items: new Set(), scan: false };
  const previous = current;
  current = reads;
  try { return { reads, value: observe(source, reads, render) }; }
  finally { current = previous; }
}

export function cachedRead<T>(source: RunSource, load: () => T) {
  if (current === undefined) return observeView(source, load);
  return { reads: current, value: load() };
}

export function replayReads(reads: ViewReads) {
  if (!current || current === reads) return;
  for (const name of reads.tables) current.tables.add(name);
  for (const id of reads.runs) current.runs.add(id);
  for (const item of reads.items) current.items.add(item);
  current.scan ||= reads.scan;
}

export class RecordedRuns<T> extends Map<string, T> {
  override get(id: string) {
    current?.runs.add(id);
    return super.get(id);
  }

  override has(id: string) {
    current?.runs.add(id);
    return super.has(id);
  }

  private scan() {
    if (current) current.scan = true;
  }

  override keys() {
    this.scan();
    return super.keys();
  }

  override values() {
    this.scan();
    return super.values();
  }

  override entries() {
    this.scan();
    return super.entries();
  }

  override [Symbol.iterator]() {
    this.scan();
    return super[Symbol.iterator]();
  }

  override get size() {
    this.scan();
    return super.size;
  }

  override forEach(callback: (value: T, key: string, map: Map<string, T>) => void, thisArg?: unknown) {
    this.scan();
    super.forEach(callback, thisArg);
  }
}
