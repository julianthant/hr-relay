import type { RunRecord } from "../../../../models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { ChangeEntry } from "../authority-change-log.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { StorageHealthConcernSchema } from "../../../../rules/notifications/notification-triggers.js";
import type { AuthorityRepositories } from "../authority-repositories.js";

const RUN_PAGE = 200;
export const KEYLESS_MODEL_TABLES = ["notifications", "notification_states", "worker_pools", "worker_slots", "auth_leases"] as const;

const runTables = new Set<ChangeEntry["table"]>([
  "runs", "deleted_runs", "run_state_facts", "write_intents", "run_failures", "run_receipts", "run_results", "run_checkpoints",
  "run_delegations", "delegation_dependencies",
]);

export function runEvidence(authority: AuthorityRepositories, run: RunRecord) {
  const { runId, workflow, itemId, parent } = run.envelope;
  return {
    run,
    fact: authority.runStateFacts.list(runId).at(-1),
    intents: authority.writeIntents.listByRun(runId),
    failures: authority.failures.listByRun(runId),
    receipts: authority.evidenceReceipts.listByRun(runId),
    result: authority.runResults.get(runId),
    checkpoints: authority.runCheckpoints.listByItem(workflow, itemId, runId),
    edges: authority.dependencies.listByParentRun(runId),
    parent,
  };
}

type RunEntity = ReturnType<typeof runEvidence>;

function notificationHealth(authority: AuthorityRepositories) {
  return StorageHealthConcernSchema.options.flatMap(concern => {
    const held = authority.notificationHealth.get(concern);
    return held === undefined ? [] : [held];
  });
}

const keylessReads = {
  notifications: (database: AuthorityDatabase) => database.authority.notifications.listByActor(LOCAL_OPERATOR_ACTOR_ID),
  notification_states: (database: AuthorityDatabase) => notificationHealth(database.authority),
  worker_pools: (database: AuthorityDatabase) => database.authority.workerPools.list(),
  worker_slots: (database: AuthorityDatabase) => database.authority.workerSlots.list(),
  auth_leases: (database: AuthorityDatabase) => database.dashboard.readApplicationActivity("duo-leases"),
} as const;

export function readKeylessRows(database: AuthorityDatabase, table: typeof KEYLESS_MODEL_TABLES[number]): readonly unknown[] {
  return keylessReads[table](database);
}

function readGlobals(database: AuthorityDatabase) {
  return {
    notices: keylessReads.notifications(database),
    health: keylessReads.notification_states(database),
    pools: keylessReads.worker_pools(database),
    slots: keylessReads.worker_slots(database),
    batches: database.authority.runSessions.list(),
    leases: keylessReads.auth_leases(database),
  };
}

export interface ModelEntities {
  readonly runs: Map<string, RunEntity>;
  readonly archived: Map<string, Pick<RunRecord, "version"> & { readonly enqueuedAt: string }>;
  globals: ReturnType<typeof readGlobals>;
}

export function startColdModel(database: AuthorityDatabase): ModelEntities {
  return { runs: new Map(), archived: new Map(), globals: readGlobals(database) };
}

export function readColdModelPage(database: AuthorityDatabase, history: AuthorityDatabase, offset: number) {
  return history.withAuthorityReadSnapshot(() => {
    const page = history.authority.runs.listPage({ offset, limit: RUN_PAGE });
    const rows = [], archive = [];
    for (const run of page) {
      const { runId, enqueuedAt } = run.envelope;
      const native = database === history ? run : database.authority.runs.get(runId);
      if (native === undefined) archive.push({ runId, enqueuedAt, version: run.version });
      else rows.push(runEvidence(database.authority, native));
    }
    return { rows, archive, next: page.length === RUN_PAGE ? offset + RUN_PAGE : undefined };
  });
}

function dependencyParents(entities: ModelEntities, authority: AuthorityRepositories, entry: ChangeEntry): readonly string[] {
  const [id] = entry.rowKey;
  if (typeof id !== "string") throw new Error("dashboard-model-dependency-key-invalid");
  const dependency = authority.dependencies.get(id);
  if (dependency !== undefined) return [dependency.parentRunId];
  const parents = [];
  for (const [runId, entity] of entities.runs) {
    if (entity.edges.some(edge => edge.dependencyId === id)) parents.push(runId);
  }
  return parents;
}

function modelDependencies(entries: readonly ChangeEntry[], entities: ModelEntities, authority: AuthorityRepositories) {
  const runs = new Set<string>(), items = new Set<string>();
  const tables = new Set<ChangeEntry["table"]>();
  for (const entry of entries) {
    tables.add(entry.table);
    if (!runTables.has(entry.table)) continue;
    for (const key of entry.keys) {
      if (key.startsWith("run:")) runs.add(key.slice(4));
      if (key.startsWith("item:")) items.add(key.slice(5));
    }
    if (entry.table !== "delegation_dependencies") continue;
    for (const parent of dependencyParents(entities, authority, entry)) runs.add(parent);
  }
  if (items.size > 0) {
    for (const [id, { run: { envelope } }] of entities.runs) {
      if (items.has(JSON.stringify([envelope.workflow, envelope.itemId]))) runs.add(id);
    }
  }
  return { runs, tables };
}

export function readModelChanges(database: AuthorityDatabase, entities: ModelEntities, entries: readonly ChangeEntry[]) {
  const { authority } = database;
  const { runs, tables } = modelDependencies(entries, entities, authority);
  const changed = new Map<string, RunEntity | undefined>();
  for (const id of runs) {
    const run = authority.runs.get(id);
    changed.set(id, run === undefined ? undefined : runEvidence(authority, run));
  }
  const globals = { ...entities.globals };
  if (tables.has("notifications")) globals.notices = keylessReads.notifications(database);
  if (tables.has("notification_states")) globals.health = keylessReads.notification_states(database);
  if (tables.has("worker_pools")) globals.pools = keylessReads.worker_pools(database);
  if (tables.has("worker_slots")) globals.slots = keylessReads.worker_slots(database);
  if (tables.has("run_batches")) globals.batches = authority.runSessions.list();
  if (tables.has("auth_leases")) globals.leases = keylessReads.auth_leases(database);
  return { changed, globals, tables };
}
