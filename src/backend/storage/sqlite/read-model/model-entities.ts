import { applicationPauseOf, interruptTransition } from "../../../../rules/runs/run-interrupt.js";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { ChangeEntry } from "../authority-change-log.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { readConfinedRun } from "../authority-errors.js";
import { StorageHealthConcernSchema } from "../../../../rules/notifications/notification-triggers.js";
import type { AuthorityRepositories } from "../authority-repositories.js";

const RUN_PAGE = 200;
export const KEYLESS_MODEL_TABLES = ["notifications", "notification_states", "worker_pools", "worker_slots", "auth_leases"] as const;

type Family = "run" | "fact" | "intents" | "failures" | "receipts" | "result" | "checkpoints" | "edges" | "gates";
const EVERY_FAMILY: readonly Family[] = ["run", "fact", "intents", "failures", "receipts", "result", "checkpoints", "edges", "gates"];
const runFamilies: Partial<Record<ChangeEntry["table"], readonly Family[]>> = {
  runs: ["run"], deleted_runs: ["run"], run_state_facts: ["fact"], write_intents: ["intents"], run_failures: ["failures"],
  run_receipts: ["receipts"], run_results: ["result"], run_checkpoints: ["checkpoints"], run_delegations: EVERY_FAMILY,
  delegation_dependencies: ["edges"], gate_results: ["gates"],
};

function loadEvidence(authority: AuthorityRepositories, run: RunRecord) {
  const { runId, workflow, itemId, parent } = run.envelope;
  const checkpoints = authority.runCheckpoints.listByItem(workflow, itemId, runId);
  return {
    run,
    gates: authority.gateResults.listByRun(runId),
    fact: authority.runStateFacts.list(runId).at(-1),
    intents: authority.writeIntents.listByRun(runId),
    failures: authority.failures.listByRun(runId),
    receipts: authority.evidenceReceipts.listByRun(runId),
    result: authority.runResults.get(runId),
    checkpoints,
    edges: authority.dependencies.listByParentRun(runId),
    parent,
  };
}

type RunEntity = ReturnType<typeof loadEvidence> & { readonly unreadable?: true };

function unreadableIdentity(run: RunRecord): RunEntity {
  return { run, gates: [], fact: undefined, intents: [], failures: [], receipts: [], result: undefined, checkpoints: [], edges: [],
    parent: run.envelope.parent, unreadable: true };
}

function readEntity(authority: AuthorityRepositories, runId: string, read: () => RunEntity | undefined): RunEntity | undefined {
  return readConfinedRun<RunEntity | undefined>({ runId, read, keyed: () => authority.runs.get(runId), identity: unreadableIdentity });
}

export function runEvidence(authority: AuthorityRepositories, run: RunRecord): RunEntity {
  const { runId } = run.envelope;
  return readConfinedRun<RunEntity>({ runId, read: () => loadEvidence(authority, run), keyed: () => authority.runs.get(runId),
    identity: unreadableIdentity });
}

function refreshRun(authority: AuthorityRepositories, runId: string, held: RunEntity | undefined, families: ReadonlySet<Family>): RunEntity | undefined {
  if (held?.unreadable === true) return held;
  return readEntity(authority, runId, () => refreshEvidence(authority, runId, held, families));
}

function refreshEvidence(authority: AuthorityRepositories, runId: string, held: RunEntity | undefined, families: ReadonlySet<Family>): RunEntity | undefined {
  const run = held === undefined || families.has("run") ? authority.runs.get(runId) : held.run;
  if (run === undefined) return undefined;
  if (held === undefined) return loadEvidence(authority, run);
  const { workflow, itemId, parent } = run.envelope;
  const read = <Value>(family: Family, current: Value, load: () => Value): Value => families.has(family) ? load() : current;
  return {
    run,
    gates: read("gates", held.gates, () => authority.gateResults.listByRun(runId)),
    fact: read("fact", held.fact, () => authority.runStateFacts.list(runId).at(-1)),
    intents: read("intents", held.intents, () => authority.writeIntents.listByRun(runId)),
    failures: read("failures", held.failures, () => authority.failures.listByRun(runId)),
    receipts: read("receipts", held.receipts, () => authority.evidenceReceipts.listByRun(runId)),
    result: read("result", held.result, () => authority.runResults.get(runId)),
    checkpoints: read("checkpoints", held.checkpoints, () => authority.runCheckpoints.listByItem(workflow, itemId, runId)),
    edges: read("edges", held.edges, () => authority.dependencies.listByParentRun(runId)),
    parent,
  };
}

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

function admissionFacts(authority: AuthorityRepositories) {
  return { admission: authority.runs.admission().state, quitHeld: authority.runs.quitAdmission() !== undefined,
    runtimeGeneration: authority.runtimeConfig.get()?.generation ?? null };
}

function unsettled(intent: WriteIntentRecord) {
  return intent.status !== "committed" && intent.status !== "observed-present";
}

function refreshUnsettledWrites(authority: AuthorityRepositories, current: Set<string>, ids: ReadonlySet<string>) {
  if (ids.size === 0) return current;
  const next = new Set(current);
  for (const id of ids) {
    const intent = authority.writeIntents.get(id);
    if (intent !== undefined && unsettled(intent)) next.add(id);
    else next.delete(id);
  }
  return next;
}

function readGlobals(database: AuthorityDatabase) {
  return {
    application: admissionFacts(database.authority),
    unsettledWrites: new Set<string>(database.dashboard.readApplicationActivity("write-intents").filter(unsettled).map(intent => intent.writeIntentId)),
    pendingArtifacts: database.authority.artifactOutbox.listPending().length > 0,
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
  readonly archived: Map<string, Pick<RunRecord, "version"> & { readonly enqueuedAt: string; readonly parentId?: string | undefined }>;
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
      const entity = readEntity(database.authority, runId, () => {
        const native = database === history ? run : database.authority.runs.get(runId);
        return native === undefined ? undefined : loadEvidence(database.authority, native);
      });
      if (entity === undefined) archive.push({ runId, enqueuedAt, version: run.version, parentId: run.envelope.parent?.runId });
      else rows.push(entity);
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

function addFamilies(target: Map<string, Set<Family>>, id: string, families: readonly Family[]): void {
  const held = target.get(id) ?? new Set<Family>();
  for (const family of families) held.add(family);
  target.set(id, held);
}

function modelDependencies(entries: readonly ChangeEntry[], entities: ModelEntities, authority: AuthorityRepositories) {
  const runs = new Map<string, Set<Family>>(), items = new Map<string, Set<Family>>();
  const tables = new Set<ChangeEntry["table"]>();
  const intents = new Set<string>();
  for (const entry of entries) {
    tables.add(entry.table);
    if (entry.table === "write_intents") {
      const [id] = entry.rowKey;
      if (typeof id !== "string") throw new Error("dashboard-model-intent-key-invalid");
      intents.add(id);
    }
    const families = runFamilies[entry.table];
    if (families === undefined) continue;
    for (const key of entry.keys) {
      if (key.startsWith("run:")) addFamilies(runs, key.slice(4), families);
      if (key.startsWith("item:")) addFamilies(items, key.slice(5), families);
    }
    if (entry.table !== "delegation_dependencies") continue;
    for (const parent of dependencyParents(entities, authority, entry)) addFamilies(runs, parent, families);
  }
  for (const [id, { run: { envelope } }] of items.size === 0 ? [] : entities.runs) {
    const families = items.get(JSON.stringify([envelope.workflow, envelope.itemId]));
    if (families !== undefined) addFamilies(runs, id, [...families]);
  }
  return { runs, tables, items, intents };
}

export function readModelChanges(database: AuthorityDatabase, entities: ModelEntities, entries: readonly ChangeEntry[]) {
  const { authority } = database;
  const { runs, tables, items, intents } = modelDependencies(entries, entities, authority);
  const changed = new Map<string, RunEntity | undefined>();
  for (const [id, families] of runs) changed.set(id, refreshRun(authority, id, entities.runs.get(id), families));
  const globals = { ...entities.globals };
  if (tables.has("notifications")) globals.notices = keylessReads.notifications(database);
  if (tables.has("notification_states")) globals.health = keylessReads.notification_states(database);
  if (tables.has("worker_pools")) globals.pools = keylessReads.worker_pools(database);
  if (tables.has("worker_slots")) globals.slots = keylessReads.worker_slots(database);
  if (tables.has("run_batches")) globals.batches = authority.runSessions.list();
  if (tables.has("auth_leases")) globals.leases = keylessReads.auth_leases(database);
  if (tables.has("commands") || tables.has("settings")) globals.application = admissionFacts(authority);
  if (tables.has("artifacts")) globals.pendingArtifacts = authority.artifactOutbox.listPending().length > 0;
  globals.unsettledWrites = refreshUnsettledWrites(authority, entities.globals.unsettledWrites, intents);
  const lifecycleChanged = changed.size > 0 || globals.unsettledWrites !== entities.globals.unsettledWrites
    || globals.application !== entities.globals.application || globals.leases !== entities.globals.leases
    || globals.pendingArtifacts !== entities.globals.pendingArtifacts;
  return { changed, globals, tables, items, lifecycleChanged, familiesByRun: runs };
}

function resumeAwaitsRetry(authority: AuthorityRepositories, runId: string) {
  return authority.dependencies.groups(runId).some(({ manifest, group }) =>
    manifest.join !== "none" && manifest.policy.afterChildRetry === "manual-parent-resume"
    && group.children.some(member => member.attempt === "retry"
      && (member.dependency.state === "active" || member.terminal === undefined)));
}

export function lifecycleFacts(entities: ModelEntities, authority: AuthorityRepositories) {
  const { application, leases, pendingArtifacts, unsettledWrites } = entities.globals;
  const active: RunRecord[] = [];
  const busy = unsettledWrites.size > 0 || pendingArtifacts || leases.some(lease => lease.state === "held");
  for (const { run } of entities.runs.values()) {
    if (run.lifecycle.state !== "terminal") active.push(run);
  }
  return { ...application, busy: busy || active.length > 0, pause: applicationPauseOf(active),
    quitReady: active.every(run => run.lifecycle.state === "parked-write" || runClaim(run) === undefined && run.pause?.state === "paused"),
    runs: active.map(run => ({ runId: run.envelope.runId, expectedVersion: run.version, workflow: run.envelope.workflow,
      parkedWrite: run.lifecycle.state === "parked-write", pause: run.pause,
      resumeUnavailable: run.pause !== undefined && resumeAwaitsRetry(authority, run.envelope.runId),
      pauseRefused: interruptTransition(run, { kind: "pause" }).state === "refused" })) };
}
