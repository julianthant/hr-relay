import { observeView, RecordedRuns, replayReads } from "./recorded-reads.js";
import { applicationPauseOf, interruptTransition } from "../../../../rules/runs/run-interrupt.js";
import { runClaim, type RunRecord } from "../../../../models/run/record.js";
import { LOCAL_OPERATOR_ACTOR_ID } from "../../../../rules/identity/ids.js";
import type { WriteIntentRecord } from "../../../../rules/write-safety/write-safety.js";
import type { ChangeEntry } from "../authority-change-log.js";
import type { AuthorityDatabase } from "../authority-database.js";
import { StorageHealthConcernSchema } from "../../../../rules/notifications/notification-triggers.js";
import type { AuthorityRepositories } from "../authority-repositories.js";
import type { TimelineEventRecord } from "../../../../models/events/timeline.js";
import { isStoredRecordIntegrityFailure } from "../authority-errors.js";
import { RunReplayResultError } from "../../../runs/projections/run-state-presentation.js";

const RUN_PAGE = 200;
type Refresh = (tables: ReadonlySet<string>, intents: ReadonlySet<string>) => boolean;
const refreshers = new WeakMap<object, Refresh[]>();

function fields(database?: AuthorityDatabase) {
  const updates: Refresh[] = [];
  function field<T>(load: () => T, patch?: (held: T, ids: ReadonlySet<string>) => T) {
    if (!database) {
      const value = load();
      return () => value;
    }
    const source = { database, history: database };
    let held = observeView(source, load);
    updates.push((tables, ids) => {
      if (!Array.from(held.reads.tables).some(table => tables.has(table))) return false;
      if (patch) held.value = patch(held.value, ids);
      else held = observeView(source, load);
      return true;
    });
    return () => {
      replayReads(held.reads);
      return held.value;
    };
  }
  function retain<T extends object>(value: T) {
    refreshers.set(value, updates);
    return value;
  }
  return { field, retain };
}

function refresh(value: object, tables: ReadonlySet<string>, intents: ReadonlySet<string>) {
  const updates = refreshers.get(value);
  if (!updates) throw new Error("dashboard-model-field-reads-missing");
  let changed = false;
  for (const update of updates) if (update(tables, intents)) changed = true;
  return changed;
}

function holdRead<T>(read: () => T) {
  try { return { state: "read" as const, value: read() }; }
  catch (error) {
    if (!isStoredRecordIntegrityFailure(error)) throw error;
    return { state: "invalid" as const, error };
  }
}

function replayEventsOf(authority: AuthorityRepositories, runId: string) {
  const held = new Map<string, TimelineEventRecord>();
  let after = 0;
  for (;;) {
    const page = authority.timelineEvents.page({ runId, after, limit: 1000, replayOnly: true });
    for (const event of page) if (event.payload.kind === "checkpoint-replayed") held.set(event.eventId, event);
    const last = page.at(-1);
    if (last === undefined || page.length < 1000) return held;
    after = last.cursor;
  }
}

export function runEvidence(authority: AuthorityRepositories, run: RunRecord, database?: AuthorityDatabase) {
  const { runId, workflow, itemId, parent } = run.envelope;
  const { field, retain } = fields(database);
  const gates = field(() => authority.gateResults.listByRun(runId));
  const fact = field(() => authority.runStateFacts.list(runId).at(-1));
  const intents = field(() => authority.writeIntents.listByRun(runId));
  const failures = field(() => authority.failures.listByRun(runId));
  const receipts = field(() => authority.evidenceReceipts.listByRun(runId));
  const heldResult = run.lifecycle.state === "terminal" ? field(() => holdRead(() => authority.runResults.get(runId))) : () => undefined;
  const result = () => {
    const held = heldResult();
    if (held?.state === "invalid") throw held.error;
    return held?.value;
  };
  const checkpoints = field(() => authority.runCheckpoints.listByItem(workflow, itemId, runId));
  const heldReplayEvents = field(() => holdRead(() => replayEventsOf(authority, runId)));
  const replayEvents = () => {
    const held = heldReplayEvents();
    if (held.state === "invalid") throw new RunReplayResultError("run-replay-evidence-invalid", { cause: held.error });
    return held.value;
  };
  const edges = field(() => authority.dependencies.listByParentRun(runId));
  return retain({
    run, parent,
    get gates() { return gates(); },
    get fact() { return fact(); },
    get intents() { return intents(); },
    get failures() { return failures(); },
    get receipts() { return receipts(); },
    get result() { return result(); },
    get checkpoints() { return checkpoints(); },
    get replayEvents() { return replayEvents(); },
    get edges() { return edges(); },
  });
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

export function readKeylessRows(database: AuthorityDatabase, table: keyof typeof keylessReads): readonly unknown[] {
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
  const { field, retain } = fields(database);
  const application = field(() => admissionFacts(database.authority));
  const writes = field(() => new Set<string>(database.dashboard.readApplicationActivity("write-intents")
    .filter(unsettled).map(intent => intent.writeIntentId)), (held, ids) => refreshUnsettledWrites(database.authority, held, ids));
  const pending = field(() => database.authority.artifactOutbox.listPending().length > 0);
  const notices = field(() => keylessReads.notifications(database));
  const health = field(() => keylessReads.notification_states(database));
  const pools = field(() => keylessReads.worker_pools(database));
  const slots = field(() => keylessReads.worker_slots(database));
  const batches = field(() => database.authority.runSessions.list());
  const leases = field(() => keylessReads.auth_leases(database));
  return retain({
    get application() { return application(); },
    get unsettledWrites() { return writes(); },
    get pendingArtifacts() { return pending(); },
    get notices() { return notices(); },
    get health() { return health(); },
    get pools() { return pools(); },
    get slots() { return slots(); },
    get batches() { return batches(); },
    get leases() { return leases(); },
  });
}

export interface ModelEntities {
  readonly runs: Map<string, RunEntity>;
  readonly archived: Map<string, Pick<RunRecord, "version"> & { readonly enqueuedAt: string; readonly parentId?: string | undefined }>;
  globals: ReturnType<typeof readGlobals>;
}

export function startColdModel(database: AuthorityDatabase): ModelEntities {
  return database.withAuthorityReadSnapshot(() => ({ runs: new RecordedRuns<RunEntity>(), archived: new Map(), globals: readGlobals(database) }));
}

export function readColdModelPage(database: AuthorityDatabase, history: AuthorityDatabase, offset: number) {
  return database.withAuthorityReadSnapshot(() => history.withAuthorityReadSnapshot(() => {
    const page = history.authority.runs.listPage({ offset, limit: RUN_PAGE });
    const rows = [], archive = [];
    for (const run of page) {
      const { runId, enqueuedAt } = run.envelope;
      const native = database === history ? run : database.authority.runs.get(runId);
      if (native === undefined) archive.push({ runId, enqueuedAt, version: run.version, parentId: run.envelope.parent?.runId });
      else rows.push(runEvidence(database.authority, native, database));
    }
    return { rows, archive, next: page.length === RUN_PAGE ? offset + RUN_PAGE : undefined };
  }));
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

function affectedRows(entries: readonly ChangeEntry[], entities: ModelEntities, authority: AuthorityRepositories) {
  const runs = new Set<string>(), items = new Set<string>(), intents = new Set<string>();
  const tables = new Set<string>(), rows = new Set<string>();
  for (const entry of entries) {
    tables.add(entry.table);
    if (entry.table === "write_intents") {
      const [id] = entry.rowKey;
      if (typeof id !== "string") throw new Error("dashboard-model-intent-key-invalid");
      intents.add(id);
    }
    for (const key of entry.keys) {
      if (key.startsWith("item:")) items.add(key.slice(5));
      if (!key.startsWith("run:")) continue;
      const id = key.slice(4);
      runs.add(id);
      if (entry.table === "runs" || entry.table === "deleted_runs") rows.add(id);
    }
    if (entry.table === "delegation_dependencies") {
      for (const parent of dependencyParents(entities, authority, entry)) runs.add(parent);
    }
  }
  for (const [id, { run: { envelope } }] of items.size === 0 ? [] : entities.runs) {
    if (items.has(JSON.stringify([envelope.workflow, envelope.itemId]))) runs.add(id);
  }
  return { runs, rows, tables, items, intents };
}

function sameEvidenceScope(before: RunRecord, after: RunRecord) {
  return before.envelope.itemId === after.envelope.itemId && before.envelope.workflow === after.envelope.workflow
    && (before.lifecycle.state === "terminal") === (after.lifecycle.state === "terminal");
}

export function readModelChanges(database: AuthorityDatabase, entities: ModelEntities, entries: readonly ChangeEntry[]) {
  const { authority } = database;
  const { runs, rows, tables, items, intents } = affectedRows(entries, entities, authority);
  const changed = new Map<string, RunEntity | undefined>();
  for (const id of runs) {
    const rowsMoved = rows.has(id);
    const held = entities.runs.get(id);
    const run = rowsMoved ? authority.runs.get(id) : held?.run;
    if (!run) {
      if (rowsMoved) changed.set(id, undefined);
    } else if (!held || !sameEvidenceScope(held.run, run)) {
      changed.set(id, runEvidence(authority, run, database));
    } else {
      const updated = refresh(held, tables, intents);
      if (rowsMoved) {
        held.run = run;
        held.parent = run.envelope.parent;
      }
      if (updated || rowsMoved) changed.set(id, held);
    }
  }
  refresh(entities.globals, tables, intents);
  return { changed, globals: entities.globals, tables, items, rows };
}

function resumeAwaitsRetry(authority: AuthorityRepositories, runId: string) {
  return authority.dependencies.groups(runId).some(({ manifest, group }) =>
    manifest.join !== "none" && manifest.policy.afterChildRetry === "manual-parent-resume"
    && group.children.some(member => member.attempt === "retry"
      && (member.dependency.state === "active" || member.terminal === undefined)));
}

export function lifecycleFacts(entities: ModelEntities, authority: AuthorityRepositories, checkClosing: () => void) {
  const { application, leases, pendingArtifacts, unsettledWrites } = entities.globals;
  const active: RunRecord[] = [];
  const busy = unsettledWrites.size > 0 || pendingArtifacts || leases.some(lease => lease.state === "held");
  for (const { run } of entities.runs.values()) {
    if (run.lifecycle.state !== "terminal") active.push(run);
  }
  return { ...application, busy: busy || active.length > 0, pause: applicationPauseOf(active),
    quitReady: active.every(run => run.lifecycle.state === "parked-write" || runClaim(run) === undefined && run.pause?.state === "paused"),
    runs: active.map(run => {
      checkClosing();
      return { runId: run.envelope.runId, expectedVersion: run.version, workflow: run.envelope.workflow,
        parkedWrite: run.lifecycle.state === "parked-write", pause: run.pause,
        resumeUnavailable: run.pause !== undefined && resumeAwaitsRetry(authority, run.envelope.runId),
        pauseRefused: interruptTransition(run, { kind: "pause" }).state === "refused" };
    }) };
}
