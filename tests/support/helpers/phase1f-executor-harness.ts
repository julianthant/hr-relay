import { retainAuthoritySourceClosure } from '../../../src/backend/storage/source-closure.js';
import { releaseSeededWriteOwners } from "./timeline-write-fixture.js";
import { createBoundProfileFixture, type BoundProfileStorageFixture } from "./admission-fixture.js";
import assert from "node:assert/strict";
import { createTimelineEmitter } from "../../../src/backend/storage/events/timeline-emitter.js";
import { fixtureLogPosition, readFixtureTimeline } from "./storage/captured-logs.js";
import { ExecutorSpanEventSchema } from "../../../src/backend/logs/span-emitter.js";
import type { ProtectedInputBinding } from "../../../src/models/write-safety/protected-input.js";
import type { TaskLogger } from "../../../src/workflow-kit/task.js";
import { manualClock } from "../../../src/rules/time/clock.js";
import type { TestClock } from "../../../src/rules/time/clock.js";
import { deriveSchemaHash } from "../../../src/models/validation/schema-bound-value.js";
import type { ExecutorSpanEvent, SpanEmitter } from "../../../src/backend/logs/span-emitter.js";
import { AuthorityDatabase } from "./synthetic-database-admission.js";
import { compileWorkflow } from "../../../src/workflow-kit/workflow-definition.js";
import { PersonLookupCanonicalInput, personLookupWorkflow } from "../../../src/workflows/person-lookup/workflow.js";
import { QUEUED_RUN } from "../fixtures/phase1f-run-fixtures.js";
import { CONFIG_SNAPSHOT } from "../fixtures/phase1c-contract-fixtures.js";
import { EXECUTOR_EID, EXECUTOR_NOW } from "./executor-sessions.js";

export {
  EXECUTOR_EID,
  EXECUTOR_WORKER_ID,
  EXECUTOR_WORKFLOW_ID,
  ManualScheduler,
  type SessionFactoryHarness,
  sessionFactoryHarness,
  healthyCrmDriver,
  healthyUcpathDriver,
  happySessionHarness,
  FIXTURE_SESSION_ACQUIRE_MS,
  sessionManagerFor
} from "./executor-sessions.js";

const personLookupDescriptor = compileWorkflow(personLookupWorkflow).descriptor;

export interface AuthorityHarness<Profile extends BoundProfileStorageFixture = Awaited<ReturnType<typeof createBoundProfileFixture>>> {
  readonly database: AuthorityDatabase;
  readonly clock: TestClock;
  readonly profile: Profile;

  readonly path: string;
  readonly stateRoot: string;
  readonly replaceClosedDatabase: (database: AuthorityDatabase) => void;
  readonly closeDatabase: () => void;
  readonly dispose: () => void | Promise<void>;
}

const retainedAuthorityHarnessOwners = new Set<object>();

export function openAuthorityHarness<Profile extends BoundProfileStorageFixture>(profileFixture: () => Promise<Profile>, options?: number | { readonly existing?: boolean }): Promise<AuthorityHarness<Profile>>;
export function openAuthorityHarness(): Promise<AuthorityHarness>;
export async function openAuthorityHarness(profileFixture: () => Promise<BoundProfileStorageFixture> = createBoundProfileFixture, options: number | { readonly existing?: boolean } = {}): Promise<AuthorityHarness<BoundProfileStorageFixture>> {
  const busyTimeoutMs = typeof options === "number" ? options : 250;
  const existing = typeof options === "object" && options.existing === true;
  const held: { fixture?: BoundProfileStorageFixture; database?: AuthorityDatabase; primary?: { error: unknown } } = {};
  retainedAuthorityHarnessOwners.add(held);
  try {
  const clock = manualClock(new Date(EXECUTOR_NOW));
  const fixture = await profileFixture(); held.fixture = fixture;
  const root = fixture.stateRoot, path = fixture.path;
  let database = AuthorityDatabase.open(
    { path, busyTimeoutMs, migrationOwner: "unit-test" },
    { clock },
  );
  held.database = database;
  const config = existing ? database.authority.runtimeConfig.get() : database.authority.runtimeConfig.initialize(CONFIG_SNAPSHOT);
  assert.ok(config);
  assert.equal(config.configSnapshotId, QUEUED_RUN.envelope.configSnapshotId);
  assert.equal(config.configFingerprint, QUEUED_RUN.envelope.configFingerprint);
  let closeAttempted = false, closeFailure: Error | undefined;
  const closeDatabase = (): void => {
    if (closeAttempted) { if (closeFailure !== undefined) throw closeFailure; return; }
    closeAttempted = true;
    try {
      releaseSeededWriteOwners(database, clock.now().toISOString());
      database.close();
    } catch (error) {
      held.primary = { error }; closeFailure = retainAuthoritySourceClosure([error], { admission: held }); throw closeFailure;
    }
  };
  let disposed = false;
  return {
    get database() { return database; },
    replaceClosedDatabase(successor) { database = successor; held.database = successor; },
    clock,
    profile: fixture,
    path,
    stateRoot: root,
    closeDatabase,
    dispose: async (): Promise<void> => {
      if (disposed) return;
      try {
        closeDatabase(); await fixture.close(); retainedAuthorityHarnessOwners.delete(held); disposed = true;
      }
      catch (error) { held.primary = { error }; closeFailure = retainAuthoritySourceClosure([error], { admission: held }); throw closeFailure; }
    },
  };
} catch (error) { held.primary = { error }; throw retainAuthoritySourceClosure([error], { admission: held }); }
}

export function personLookupQueuedRun(options: Readonly<{
  protectedBindings?: readonly ProtectedInputBinding[];
  runId?: string;
  itemId?: string;
  includeCrmDates?: boolean;
  startAt?: string;
  dryRun?: boolean;

  attempt?: number;
}> = {}): Record<string, unknown> {
  const parsedValue = {
    mode: "search", crmCheck: true,
    emplId: EXECUTOR_EID,
    keepNonHdh: false,
    includeCrmDates: options.includeCrmDates ?? false,
  };
  return {
    ...QUEUED_RUN,
    envelope: {
      ...QUEUED_RUN.envelope,
      ...(options.runId === undefined ? {} : { runId: options.runId }),
      ...(options.itemId === undefined ? {} : { itemId: options.itemId }),
      ...(options.startAt === undefined ? {} : { startAt: options.startAt }),
      ...(options.dryRun === undefined ? {} : { dryRun: options.dryRun }),
      ...(options.attempt === undefined ? {} : { attempt: options.attempt }),
      contractFingerprint: personLookupDescriptor.contractFingerprint,
      descriptorVersion: personLookupDescriptor.version,
    },
    input: {
      ...QUEUED_RUN.input,
      parsed: {
        schemaHash: deriveSchemaHash(PersonLookupCanonicalInput, "output"),
        value: parsedValue,
        protectedBindings: options.protectedBindings ?? [],
      },
    },
    createdAt: QUEUED_RUN.createdAt,
    updatedAt: QUEUED_RUN.updatedAt,
  };
}

export interface RecordingEmitter {
  readonly emitter: SpanEmitter;
  readonly events: () => readonly ExecutorSpanEvent[];
}

export function recordingEmitter(): RecordingEmitter {
  const events: ExecutorSpanEvent[] = [];
  return {
    emitter: { emit: (event): void => { events.push(event); } },
    events: () => Object.freeze([...events]),
  };
}

export function recordingTimelineEmitter(database: AuthorityDatabase, clock: TestClock): RecordingEmitter {
  const repository = database.authority.timelineEvents;
  const after = repository.highWaterMark();
  const logPosition = fixtureLogPosition(database);
  return {
    emitter: createTimelineEmitter({ repository, clock }),
    events: () => Object.freeze(readFixtureTimeline(database, after, logPosition).flatMap((record) => {
      if (record.payload.kind !== "span") return [];
      const { pid: _pid, ...event } = record.payload.event;
      return [ExecutorSpanEventSchema.parse(event)];
    })),
  };
}

interface RecordingLogger {
  readonly log: TaskLogger;
  readonly entries: () => readonly string[];
}

export function recordingLogger(): RecordingLogger {
  const entries: string[] = [];
  const push = (level: string) => (message: string): void => {
    entries.push(`${level}:${message}`);
  };
  return {
    log: { debug: push("debug"), info: push("info"), warn: push("warn") },
    entries: () => Object.freeze([...entries]),
  };
}
