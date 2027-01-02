import { sourceRunIdOf, type DeletedRunRecord } from "../../../models/run/deleted-run.js";
import type { RunRecord } from "../../../models/run/record.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

export type EarlierSaveRepositories = Readonly<{
  runs: Pick<AuthorityRepositories["runs"], "get" | "listByItem" | "listStartedFrom" | "listChildren">;
  deletedRuns: Pick<AuthorityRepositories["deletedRuns"], "get" | "listByItem" | "listStartedFrom">;
  writeIntents: Pick<AuthorityRepositories["writeIntents"], "listUnresolved" | "listOpenByRun">;
}>;
type UnresolvedSave = Extract<WriteIntentRecord, { status: "attempting" | "parked" | "retryable" }>;
type IncludeRetryable = (save: Extract<WriteIntentRecord, { status: "retryable" }>) => boolean;
type BrokenChain = "source-deleted" | "chain-unavailable";
type EarlierSaveCheck = Readonly<{ state: "clear" | BrokenChain } | { state: "unresolved"; save: UnresolvedSave; saves: readonly UnresolvedSave[] }>;

type Item = Readonly<{ workflow: string; itemId: string }>;
type Family = Readonly<{ lineage: ReadonlySet<string>; items: ReadonlyMap<string, Item> }>;
type StoredRun = Readonly<{ runId: string; workflow: string }>;
type StoredRuns = ReturnType<typeof storedRuns>;

const itemKey = ({ workflow, itemId }: Item) => JSON.stringify([workflow, itemId]);
const linksOf = (run: RunRecord) => [run.envelope.parent?.runId, sourceRunIdOf(run.envelope)].filter(runId => runId !== undefined);

function addSuccessor(successors: Map<string, Item[]>, sourceId: string | undefined, item: Item) {
  if (sourceId === undefined) return;
  const found = successors.get(sourceId) ?? [];
  found.push(item);
  successors.set(sourceId, found);
}

function storedRuns({ runs, deletedRuns }: EarlierSaveRepositories, collectOwners: boolean) {
  const read = new Map<string, RunRecord | undefined>();
  const remember = (run: RunRecord) => read.set(run.envelope.runId, read.get(run.envelope.runId) ?? run);
  const deleted = new Map<string, DeletedRunRecord | undefined>();
  const sources = new Map<string, readonly string[]>();
  const itemRuns = new Map<string, readonly StoredRun[]>();
  const successors = new Map<string, Item[]>();
  const loadedWorkflows = new Set<string>();
  const get = (runId: string) => (read.has(runId) ? read : read.set(runId, runs.get(runId))).get(runId);
  const deletedItem = (runId: string) => (deleted.has(runId) ? deleted : deleted.set(runId, deletedRuns.get(runId))).get(runId);
  const readSources = (item: Item) => {
    const query = { workflow: item.workflow, itemId: item.itemId };
    const stored = runs.listByItem(query);
    const removed = deletedRuns.listByItem(query);
    for (const run of stored) {
      if (!read.has(run.envelope.runId)) read.set(run.envelope.runId, run);
    }
    for (const record of removed) deleted.set(record.runId, record);
    itemRuns.set(itemKey(item), [
      ...stored.map(run => ({ runId: run.envelope.runId, workflow: run.envelope.workflow })),
      ...removed.map(record => ({ runId: record.runId, workflow: record.workflow })),
    ]);
    return [...stored.map(run => sourceRunIdOf(run.envelope)), ...removed.map(record => record.sourceRunId)].filter(runId => runId !== undefined);
  };
  const sourcesOfItem = (item: Item) => {
    const found = sources.get(itemKey(item)) ?? readSources(item);
    sources.set(itemKey(item), found);
    return found;
  };
  const loadWorkflow = (workflow: string) => {
    if (loadedWorkflows.has(workflow)) return;
    loadedWorkflows.add(workflow);
    for (const run of runs.listStartedFrom(workflow)) addSuccessor(successors, run.sourceRunId, run);
    if (collectOwners) {
      for (const run of deletedRuns.listStartedFrom(workflow)) addSuccessor(successors, run.sourceRunId, run);
    }
  };
  const runsOfItem = (item: Item) => {
    sourcesOfItem(item);
    return itemRuns.get(itemKey(item)) ?? [];
  };
  const successorsOf = (run: StoredRun) => {
    loadWorkflow(run.workflow);
    return successors.get(run.runId) ?? [];
  };
  return { remember, get, deletedItem, sourcesOfItem, runsOfItem, successorsOf, itemOf: (runId: string): Item | undefined => get(runId)?.envelope ?? deletedItem(runId) };
}

function parentLineage(stored: StoredRuns, runId: string): ReadonlySet<string> {
  const lineage = new Set<string>([runId]);
  for (const id of lineage) {
    const parentId = stored.get(id)?.envelope.parent?.runId;
    if (parentId !== undefined) lineage.add(parentId);
  }
  return lineage;
}

function brokenLink(stored: StoredRuns, run: RunRecord, runId: string): BrokenChain | undefined {
  const linked = stored.get(runId);
  const isSource = runId === sourceRunIdOf(run.envelope);
  if (linked === undefined) return isSource && stored.deletedItem(runId) !== undefined ? "source-deleted" : "chain-unavailable";
  return isSource && linked.envelope.workflow !== run.envelope.workflow ? "chain-unavailable" : undefined;
}

function ownFamily(stored: StoredRuns, own: RunRecord): Family & Readonly<{ broken: BrokenChain | undefined }> {
  let broken: BrokenChain | undefined;
  const items = new Map<string, Item>([[own.envelope.runId, own.envelope]]);
  const pending: { run: RunRecord; path: readonly string[] }[] = [{ run: own, path: [own.envelope.runId] }];
  for (const { run, path } of pending) {
    for (const runId of linksOf(run)) {
      const circular = path.includes(runId);
      if (items.has(runId) && !circular) continue;
      const linked = stored.get(runId);
      const fault = circular ? "chain-unavailable" : brokenLink(stored, run, runId);
      broken ??= fault;
      if (linked === undefined || fault !== undefined) continue;
      items.set(runId, linked.envelope);
      pending.push({ run: linked, path: [...path, runId] });
    }
  }
  return { lineage: parentLineage(stored, own.envelope.runId), items, broken };
}

function saveFamily(stored: StoredRuns, save: UnresolvedSave): Family {
  const items = new Map<string, Item>([[save.runId, stored.itemOf(save.runId) ?? { workflow: save.workflowId, itemId: save.itemId }]]);
  for (const runId of items.keys()) {
    const run = stored.get(runId);
    for (const linkedId of run === undefined ? [] : linksOf(run)) {
      const item = stored.itemOf(linkedId);
      if (item !== undefined) items.set(linkedId, item);
    }
  }
  return { lineage: parentLineage(stored, save.runId), items };
}

function itemsThroughLinks(stored: StoredRuns, family: Family, owners?: Set<string>): ReadonlySet<string> {
  const found = new Set<string>();
  const pending = [...family.items.values()];
  for (const item of pending) {
    if (found.has(itemKey(item))) continue;
    found.add(itemKey(item));
    for (const sourceId of stored.sourcesOfItem(item)) {
      const source = stored.itemOf(sourceId);
      if (source !== undefined) pending.push(source);
    }
    for (const run of stored.runsOfItem(item)) {
      owners?.add(run.runId);
      for (const successor of stored.successorsOf(run)) pending.push(successor);
    }
  }
  return found;
}

function sharesItemUnderOneRoot(own: Family, saved: Family): boolean {
  const ownItems = new Set([...own.items.values()].map(itemKey));
  return [...saved.items].some(([runId, item]) => saved.lineage.has(runId) && !own.lineage.has(runId) && ownItems.has(itemKey(item)));
}

function openSaves({ runs, writeIntents }: EarlierSaveRepositories, owners: Set<string>, include: IncludeRetryable) {
  const saves: UnresolvedSave[] = [];
  for (const id of owners) {
    for (const child of runs.listChildren(id)) owners.add(child.envelope.runId);
    for (const save of writeIntents.listOpenByRun(id)) {
      if (save.status === "attempting" || save.status === "parked" || (save.status === "retryable" && include(save))) saves.push(save);
    }
  }
  return saves;
}

function matchingSaves(stored: StoredRuns, own: Family, repositories: EarlierSaveRepositories, include?: IncludeRetryable): readonly UnresolvedSave[] {
  const unresolved = include === undefined ? repositories.writeIntents.listUnresolved() : [];
  if (include === undefined && unresolved.length === 0) return [];
  const owners = new Set(own.items.keys());
  const ownItems = itemsThroughLinks(stored, own, include && owners);
  const candidates = include === undefined ? unresolved : openSaves(repositories, owners, include);
  return candidates.filter(save => {
    if (save.status === "retryable" && own.lineage.has(save.runId)) return true;
    const saved = saveFamily(stored, save);
    if ([...saved.lineage].some(runId => own.lineage.has(runId))) return sharesItemUnderOneRoot(own, saved);
    return [...itemsThroughLinks(stored, saved)].some(item => ownItems.has(item));
  });
}

export function earlierSaveChecker(repositories: EarlierSaveRepositories, include?: IncludeRetryable) {
  const stored = storedRuns(repositories, include !== undefined);
  return (run: RunRecord): EarlierSaveCheck => {
    stored.remember(run);
    const own = ownFamily(stored, run);
    const saves = matchingSaves(stored, own, repositories, include);
    const save = saves.find(other => other.status === "attempting") ?? saves[0];
    return save === undefined ? { state: own.broken ?? "clear" } : { state: "unresolved", save, saves };
  };
}

export function checkEarlierSaves(repositories: EarlierSaveRepositories, run: RunRecord, include?: IncludeRetryable): EarlierSaveCheck {
  return earlierSaveChecker(repositories, include)(run);
}
