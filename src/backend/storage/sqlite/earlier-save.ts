import type { RunRecord } from "../../../models/run/record.js";
import type { WriteIntentRecord } from "../../../rules/write-safety/write-safety.js";
import type { AuthorityRepositories } from "./authority-repositories.js";

export type EarlierSaveRepositories = Readonly<{
  runs: Pick<AuthorityRepositories["runs"], "get">;
  deletedRuns: Pick<AuthorityRepositories["deletedRuns"], "get">;
  writeIntents: Pick<AuthorityRepositories["writeIntents"], "listUnresolved">;
}>;
export type UnresolvedSave = Extract<WriteIntentRecord, { status: "attempting" | "parked" }>;
export type EarlierSaveCheck = Readonly<{ state: "clear" | "source-deleted" | "chain-unavailable" } | { state: "unresolved"; save: UnresolvedSave }>;

type ReadRun = (runId: string) => RunRecord | undefined;
type Family = Readonly<{ lineage: ReadonlySet<string>; items: ReadonlyMap<string, string> }>;

const itemKey = ({ workflow, itemId }: Readonly<{ workflow: string; itemId: string }>) => JSON.stringify([workflow, itemId]);
const sourceIdOf = ({ envelope }: RunRecord) => envelope.sourceBound?.source.runId ?? envelope.retryOf;

function runReader({ runs }: EarlierSaveRepositories): ReadRun {
  const read = new Map<string, RunRecord | undefined>();
  return runId => {
    if (!read.has(runId)) read.set(runId, runs.get(runId));
    return read.get(runId);
  };
}

function parentLineage(read: ReadRun, run: RunRecord): ReadonlySet<string> | undefined {
  const lineage = new Set<string>([run.envelope.runId]);
  for (let parentId = run.envelope.parent?.runId; parentId !== undefined;) {
    const parent = read(parentId);
    if (parent === undefined || lineage.has(parentId)) return undefined;
    lineage.add(parentId);
    parentId = parent.envelope.parent?.runId;
  }
  return lineage;
}

function ownFamily(repositories: EarlierSaveRepositories, read: ReadRun, own: RunRecord): Family | "source-deleted" | "chain-unavailable" {
  const lineage = parentLineage(read, own);
  if (lineage === undefined) return "chain-unavailable";
  const items = new Map<string, string>([[own.envelope.runId, itemKey(own.envelope)]]);
  const pending: { run: RunRecord; path: readonly string[] }[] = [{ run: own, path: [own.envelope.runId] }];
  for (const { run, path } of pending) {
    const sourceId = sourceIdOf(run);
    for (const runId of [run.envelope.parent?.runId, sourceId]) {
      if (runId === undefined) continue;
      if (path.includes(runId)) return "chain-unavailable";
      if (items.has(runId)) continue;
      const linked = read(runId);
      if (linked === undefined) return runId === sourceId && repositories.deletedRuns.get(runId) !== undefined ? "source-deleted" : "chain-unavailable";
      if (runId === sourceId && linked.envelope.workflow !== run.envelope.workflow) return "chain-unavailable";
      items.set(runId, itemKey(linked.envelope));
      pending.push({ run: linked, path: [...path, runId] });
    }
  }
  return { lineage, items };
}

function saveFamily(repositories: EarlierSaveRepositories, read: ReadRun, save: UnresolvedSave): Family {
  const items = new Map<string, string>([[save.runId, itemKey({ workflow: save.workflowId, itemId: save.itemId })]]);
  const lineage = new Set<string>([save.runId]);
  const pending = new Set<string>([save.runId]);
  for (const runId of pending) {
    const run = read(runId);
    const known = run?.envelope ?? repositories.deletedRuns.get(runId);
    if (known !== undefined) items.set(runId, itemKey(known));
    if (run === undefined) continue;
    const parentId = run.envelope.parent?.runId;
    const sourceId = sourceIdOf(run);
    if (parentId !== undefined) {
      pending.add(parentId);
      if (lineage.has(runId)) lineage.add(parentId);
    }
    if (sourceId !== undefined) pending.add(sourceId);
  }
  return { lineage, items };
}

function blocks(own: Family, saved: Family): boolean {
  const ownItems = new Set(own.items.values());
  const sameRoot = [...saved.lineage].some(runId => own.lineage.has(runId));
  return [...saved.items].some(([runId, item]) => {
    if (sameRoot && (!saved.lineage.has(runId) || own.lineage.has(runId))) return false;
    return own.items.has(runId) || ownItems.has(item);
  });
}

export function checkEarlierSaves(repositories: EarlierSaveRepositories, run: RunRecord): EarlierSaveCheck {
  const read = runReader(repositories);
  const own = ownFamily(repositories, read, run);
  if (typeof own === "string") return { state: own };
  const save = repositories.writeIntents.listUnresolved().find(candidate => blocks(own, saveFamily(repositories, read, candidate)));
  return save === undefined ? { state: "clear" } : { state: "unresolved", save };
}
