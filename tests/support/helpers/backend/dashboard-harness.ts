import { queryAssistantUsage } from "../../../../src/backend/assistant/usage-counts.js";
import { releaseSeededWriteOwners } from "../timeline-write-fixture.js";
import { retainAuthoritySourceClosure } from '../../../../src/backend/storage/source-closure.js';
import { createBoundProfileFixture, type BoundProfileStorageFixture } from "../admission-fixture.js";
import { AuthorityDatabase } from "../synthetic-database-admission.js";
import { bindFixtureLogFiles } from "../storage/captured-logs.js";
import { DatabaseSync } from "node:sqlite";
import type { TimelineRepository } from "../../../../src/models/events/timeline.js";
import { runRecordColumns } from "../../../../src/backend/storage/sqlite/run-record-row.js";
import { createRunSearchIndex } from "../../../../src/backend/storage/sqlite/run-search-index.js";
import { appendRunStateFact, type RunStateFact } from "../../../../src/backend/storage/sqlite/run-state-facts.js";
import { TimelineAppendSchema } from "../../../../src/models/events/timeline.js";
import { inMemoryRunReaderFake, type CanonicalRunReader, type InMemoryRunReaderState } from "../canonical-run-reader.js";
import { z } from "zod";
import type { AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { manualClock, type TestClock } from "../../../../src/rules/time/clock.js";
import { ActorIdSchema, IsoInstantSchema, PositiveIntSchema, WorkerIdSchema } from "../../../../src/rules/identity/ids.js";
import { RunRecordSchema, type RunRecord } from "../../../../src/models/run/record.js";
import { SpanEventWireSchema } from "../../../../src/models/events/span-wire.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { createTransactionHistory } from "../../../../src/backend/storage/sqlite/transaction-history.js";
import { createRunQueueProjection, RunQueueProjection, type RunQueueProjectionChange } from "../../../../src/backend/runs/projections/run-queue-projection.js";
import { CONFIG_SNAPSHOT } from "../../fixtures/phase1c-contract-fixtures.js";

import { authorityFake, type AuthorityFake } from "./dashboard-authority.js";
import { APP_VERSION, AT, DESCRIPTOR_SET_HASH } from "./dashboard-run-seeds.js";
export { workerMemberOf, commitFixtureHealthObservation } from "./dashboard-authority.js";
export * from "./dashboard-run-seeds.js";
export * from "./dashboard-evidence-seeds.js";

type TimelineEmitter = ReturnType<typeof createTimelineEmitter>;
export interface DashboardWorld {
  readonly database: AuthorityDatabase;
  persistRunOwner(run: RunRecord): void;
  appendStateFact(runId: string, fact: RunStateFact): void;
  readonly timeline: TimelineRepository;
  readonly publishLog: ReturnType<typeof bindFixtureLogFiles>["publish"];
  readonly stateRoot: string;
  readonly clock: TestClock;
  readonly authority: AuthorityFake;
  readonly runReader: CanonicalRunReader;
  readonly runReaderState: InMemoryRunReaderState;
  readonly projection: RunQueueProjection;
  readonly writer: TimelineEmitter;
  readonly changes: RunQueueProjectionChange[];
  readonly scheduledRebuilds: (() => void)[];
  dispose(): void | Promise<void>;
}

const retainedDashboardWorldOwners = new Set<object>();

type WorldInput = Readonly<{
  reader?: CanonicalRunReader;
  timeline?: TimelineRepository;
  collectRebuilds?: boolean;
  runStateFacts?: AuthorityFake["runStateFacts"];
  profileFixture?: () => Promise<BoundProfileStorageFixture>;
  busyTimeoutMs?: number;

  descriptors?: { resolve(workflowId: string): AnyWorkflowDescriptor | undefined };
  queueCapabilities?: (workflowId: string) => Readonly<{ sessionItemScope?: boolean; groupedBatchLayout?: boolean }> | undefined;
}>;
type Held = { fixture?: BoundProfileStorageFixture; database?: AuthorityDatabase; logs?: ReturnType<typeof bindFixtureLogFiles>;
  raws: Set<DatabaseSync>; primary?: { error: unknown }; failure?: Error };
type TimelineContext = { fixture: BoundProfileStorageFixture; database: AuthorityDatabase; clock: TestClock; held: Held; authority: AuthorityFake };

function synchronizeBatch({ authority, database }: TimelineContext, run: RunRecord) {
  if (run.sessionId !== undefined) {
    const batch = authority.batches.get(run.sessionId);
    if (batch === undefined) throw new Error("fixture native batch owner missing");
    const saved = database.authority.runSessions.get(run.sessionId);
    if (saved === undefined) database.authority.runSessions.insert(batch);
    else if (saved.workflow !== batch.workflow || saved.sessionId !== batch.sessionId || saved.startedAt !== batch.startedAt ||
      JSON.stringify(saved.origin) !== JSON.stringify(batch.origin)) throw new Error("fixture native batch identity mismatch");
  }
}

function persistOwner({ fixture, held, database, clock }: TimelineContext, owner: RunRecord, fact?: RunStateFact) {
  const runId = owner.envelope.runId;
  const row = runRecordColumns(owner), columns = Object.keys(row), raw = new DatabaseSync(fixture.path);
  held.raws.add(raw);
  let primary: { error: unknown } | undefined, closure: { error: unknown } | undefined;
  try {
    const search = createRunSearchIndex(raw);
    search.installTracking();
    raw.exec("BEGIN IMMEDIATE");
    if (raw.prepare("SELECT 1 FROM runs WHERE id=?").get(runId) === undefined) {
      raw.prepare(`INSERT INTO runs(${columns.join(",")}) VALUES(${columns.map(()=>"?").join(",")})`).run(...Object.values(row));
    } else {
      const updated = columns.filter(key => key !== "id");
      const values = updated.map(key => row[key as keyof typeof row]);
      raw.prepare(`UPDATE runs SET ${updated.map(key => `${key}=?`).join(",")} WHERE id=? AND (${updated.map(key => `${key} IS NOT ?`).join(" OR ")})`)
        .run(...values, runId, ...values);
    }
    if (fact !== undefined && (fact.kind !== "admitted" || !raw.prepare("SELECT 1 FROM run_state_facts WHERE run_id=? AND kind='admitted'").get(runId))) {
      appendRunStateFact(raw, runId, fact);
    }
    let publication = search.rebuild({ restart: true, limit: 500 }, database.getMeta().authorityGeneration, clock.now().toISOString());
    while (publication.state === "building") publication = search.rebuild({ restart: false, limit: 500 }, database.getMeta().authorityGeneration, clock.now().toISOString());
    raw.exec("COMMIT");
  }
  catch (error) { primary = { error }; }
  try { raw.close(); held.raws.delete(raw); } catch (error) { closure = { error }; }
  if (closure !== undefined) {
    held.primary = primary ?? closure;
    held.failure = retainAuthoritySourceClosure(primary === undefined ? [closure.error] : [primary.error, closure.error], { admission: held });
    throw held.failure;
  }
  if (primary !== undefined) throw primary.error;
}

function appendStateFact(path: string, runId: string, fact: RunStateFact) {
  using raw = new DatabaseSync(path);
  appendRunStateFact(raw, runId, fact);
}

function queuedOwner(run: RunRecord) {
  return RunRecordSchema.parse({
    envelope: run.envelope, input: run.input, lifecycle: { state: "queued" },
    claimGeneration: 0, version: 1, createdAt: run.envelope.enqueuedAt, updatedAt: run.envelope.enqueuedAt,
    ...(run.displayName === undefined ? {} : { displayName: run.displayName }),
    ...(run.runNumber === undefined ? {} : { runNumber: run.runNumber }),
    ...(run.sessionId === undefined ? {} : { sessionId: run.sessionId }),
  });
}

function dashboardTimeline(context: TimelineContext, logs: ReturnType<typeof bindFixtureLogFiles>): TimelineRepository {
  const { authority, database } = context;
  const synchronizeOwner = (runId: string, visiting = new Set<string>(), fact?: RunStateFact): void => {
    if(visiting.has(runId))throw new Error("fixture run ownership cycle");
    const run = authority.records.get(runId);
    if(run === undefined)throw new Error("fixture native timeline owner missing");
    visiting.add(runId);
    if(run.envelope.parent !== undefined)synchronizeOwner(run.envelope.parent.runId,visiting);
    synchronizeBatch(context, run);
    persistOwner(context, queuedOwner(run), fact);
    visiting.delete(runId);
  };
  const timeline: TimelineRepository = Object.freeze({ ...database.authority.timelineEvents, ...logs.reader,
    append(input: Parameters<TimelineRepository["append"]>[0]) {
      const record = TimelineAppendSchema.parse(input);
      if (record.scope.kind === "run") {
        const event = record.payload.kind === "span" ? record.payload.event : undefined;
        synchronizeOwner(record.scope.runId, new Set(), event === undefined ? undefined : fixtureStateFact(event));
      }
      return database.authority.timelineEvents.append(record);
    },
  });
  return timeline;
}

function dashboardProjection({ authority, database, clock, fixture }: TimelineContext, timeline: TimelineRepository, input?: WorldInput) {
  const stateRoot = fixture.stateRoot;
  const runReaderState = { records: authority.records, deleted: new Map(), generation: 0 };
  const canonical = input?.reader ?? inMemoryRunReaderFake(runReaderState);
  const runReader: CanonicalRunReader = {
    read: (runId) => canonical.read(runId),
    withRunTreeSnapshot: (ids, work) => canonical.withRunTreeSnapshot(ids, work),
    list: (query) => canonical.list(query),
  };
  const scheduledRebuilds: (() => void)[] = [];
  const projection = createRunQueueProjection({
    assistantUsage: (from, to, generatedAt) => queryAssistantUsage(database, { from, to, generatedAt }),
    timeline: input?.timeline ?? timeline,
    reader: runReader,
    stateRoot,
    clock,
    appVersion: APP_VERSION,
    descriptorSetHash: DESCRIPTOR_SET_HASH,

    ledger: createTransactionHistory(database.authority),
    authority,
    ...(input?.queueCapabilities === undefined ? {} : { queueCapabilities: input.queueCapabilities }),
    descriptors: input?.descriptors ?? { resolve: () => undefined },
    ...(input?.collectRebuilds === true
      ? { scheduleRebuild: (rebuild: () => void): void => { scheduledRebuilds.push(rebuild); } }
      : {}),
  });
  const changes: RunQueueProjectionChange[] = [];
  projection.onChange((change) => changes.push(change));
  return { projection, runReader, runReaderState, changes, scheduledRebuilds };
}

function dashboardWriter(timeline: TimelineRepository, clock: TestClock, projection: DashboardWorld["projection"]) {
  const timelineWriter = createTimelineEmitter({
    repository: timeline,
    clock,
    pid: 4242,
  });

  const writer: TimelineEmitter = Object.freeze({
    emit: (event: unknown): void => {
      timelineWriter.emit(event);
      projection.ingestFromTimeline();
      projection.ingestAuthority();
    },
  });
  return writer;
}

export async function makeWorld(input?: WorldInput): Promise<DashboardWorld> {
  const held: Held = { raws: new Set() };
  retainedDashboardWorldOwners.add(held);
  try {
    const fixture = await (input?.profileFixture ?? createBoundProfileFixture)(); held.fixture = fixture;
    const stateRoot = fixture.stateRoot;
    const clock = manualClock(AT);
    const database = AuthorityDatabase.open({ path: fixture.path, busyTimeoutMs: input?.busyTimeoutMs ?? 500, migrationOwner: "history-dashboard-fixture" }, { clock });
    const authority = authorityFake(input?.runStateFacts ?? database.authority.runStateFacts);
    held.database = database;
    database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
    const logs = bindFixtureLogFiles(database, fixture); held.logs = logs;
    const context = { fixture, held, database, clock, authority };
    const timeline = dashboardTimeline(context, logs);
    authority.readReplayEvent = (eventId, runId) => (input?.timeline ?? timeline).get(eventId, runId);
    const { projection, runReader, runReaderState, changes, scheduledRebuilds } = dashboardProjection(context, timeline, input);
    const writer = dashboardWriter(timeline, clock, projection);
    let closeAttempted = false;
    return {
      database,
      persistRunOwner: run => persistOwner(context, run),
      appendStateFact: (runId, fact) => appendStateFact(fixture.path, runId, fact),
      timeline,
      publishLog: logs.publish,
      stateRoot,
      clock,
      authority,
      runReader,
      runReaderState,
      projection,
      writer,
      changes,
      scheduledRebuilds,
      dispose: async () => {
        if (held.failure !== undefined) throw held.failure;
        if (closeAttempted) return;
        closeAttempted = true;
        try {
          releaseSeededWriteOwners(database, clock.now().toISOString());
          logs.close();
          database.close(); await fixture.close(); retainedDashboardWorldOwners.delete(held);
        }
        catch (error) { held.primary = { error }; held.failure = retainAuthoritySourceClosure([error], { admission: held }); throw held.failure; }
      },
    };
  } catch (error) { held.primary = { error }; held.failure = retainAuthoritySourceClosure([error], { admission: held }); throw held.failure; }
}

function fixtureStateFact(event: z.infer<typeof SpanEventWireSchema>): RunStateFact | undefined {
  if (event.t === "run.queued") return { kind: "admitted", actorId: ActorIdSchema.parse(event.actorId), title: event.title ?? null, subtitle: event.subtitle ?? null };
  if (event.t === "run.claimed") return { kind: "claimed", workerId: WorkerIdSchema.parse(event.workerId), attempt: PositiveIntSchema.parse(event.attempt), at: IsoInstantSchema.parse(event.ts) };
  if (event.t === "span.started" && event.kind === "task") return { kind: "step-started", attempt: PositiveIntSchema.parse(event.attempt), execution: event.spanPath, name: event.name, at: IsoInstantSchema.parse(event.ts) };
  if (event.t === "span.ended" && event.kind === "task") return { kind: "step-finished", attempt: PositiveIntSchema.parse(event.attempt), execution: event.spanPath, outcome: event.outcome,
    notRunReason: event.notRunReason ?? null, at: IsoInstantSchema.parse(event.ts) };
  return undefined;
}
