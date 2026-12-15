import { ACTION_BINDING_WORKFLOW_ID, actionWorkflow, queuedAction } from "./executor-action-workflow.js";
import { createBoundProfileFixture, type BoundProfileStorageFixture } from "../admission-fixture.js";
import { ucpathDriver } from "../../../../src/backend/systems/ucpath/driver-declaration.js";
import { ucpathSession } from "../../../../src/backend/systems/ucpath/session-provider.js";
import { ucpathStore } from "../../../../src/backend/systems/ucpath/task-registry.js";
import { defineTask } from "../../../../src/workflow-kit/task.js";
import { crmStore } from "../../../../src/backend/systems/crm/task-registry.js";
import { crmDriver } from "../../../../src/backend/systems/crm/driver-declaration.js";
import { crmSession } from "../../../../src/backend/systems/crm/session-provider.js";
import { defineBrowserStore, defineTaskStoreRegistry } from "../../../../src/workflow-kit/task-registry.js";
import { createTimelineEmitter } from "../../../../src/backend/storage/events/timeline-emitter.js";
import { plan1Parent, plan1Workflows } from "../../fixtures/plan1-operation-workflows.js";
import { testRunLifecycle, testWorkerPorts } from "../../fixtures/run-lifecycle-fixtures.js";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { ExecutorSpanEventSchema } from "../../../../src/backend/logs/span-emitter.js";
import { type RunExecutorDependencies } from "../../../../src/backend/runtime/execution/run-execution-contract.js";
import { type WorkerSessionManager } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { AuthorityDatabase } from "../../../../src/backend/storage/sqlite/authority-database.js";
import { type RunRecord } from "../../../../src/models/run/record.js";
import { SearchPersonOrg } from "../../../../src/models/systems/ucpath/search-person-org.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { type AnyWorkflowDescriptor } from "../../../../src/workflow-kit/workflow.js";
import { sequentialIdFactory, WORKFLOW_ID } from "../../fixtures/phase1f-run-fixtures.js";
import { happySessionHarness, healthyCrmDriver, healthyUcpathDriver, ManualScheduler, openAuthorityHarness, recordingEmitter, recordingLogger, sessionFactoryHarness, sessionManagerFor, type AuthorityHarness, type SessionFactoryHarness } from "../phase1f-executor-harness.js";
import { personLookupDescriptor } from "../registered-workflows.js";
import { duoCeremonyGatesOver } from "../duo-ceremony-fixtures.js";
import { readFixtureTimeline } from "../storage/captured-logs.js";
import { NoteWireSchema } from "../../../../src/models/events/span-wire.js";
import { recordBrowserAction } from "../../../../src/backend/systems/browser-shared/action-notes.js";

interface ExecutorHarness<Profile extends BoundProfileStorageFixture> {
  readonly authority: AuthorityHarness<Profile>;
  readonly sessions: SessionFactoryHarness;
  readonly manager: WorkerSessionManager;
  readonly scheduler: ManualScheduler;
  readonly emitter: ReturnType<typeof recordingEmitter>;
  readonly deps: RunExecutorDependencies;
}

function readPersistedNotes(database: AuthorityDatabase) {
  return readFixtureTimeline(database).flatMap(record => record.payload.kind === "note" ? [NoteWireSchema.parse(record.payload.note)] : []);
}

function actionBindingSessions(options: Readonly<{
  typedTarget?: string;
  typedValue?: string;
  clicks?: number;
  openedTarget?: string;
  failBeforeGesture?: boolean;
  lifecycle?: boolean;
}> = {}): SessionFactoryHarness {
  return sessionFactoryHarness({
    ucpath: () => {
      const driver = healthyUcpathDriver();
      return Object.freeze({
        ...driver,
        async searchPersonOrg(...args: Parameters<typeof driver.searchPersonOrg>) {
          const [input] = args;
          if (input.kind !== "by-eid") throw new Error("action binding fixture requires an EID search");
          if (options.failBeforeGesture === true) {
            throw new TaskError(SearchPersonOrg.id, "PERSON_LOOKUP_UCPATH_SEARCH_FAILED", "synthetic pre-gesture failure");
          }
          if (options.openedTarget !== undefined) recordBrowserAction("opened", options.openedTarget);
          if (options.lifecycle === true) {
            recordBrowserAction("typed", "ucpath.person-org.eid-input", input.emplId);
            recordBrowserAction("clicked", "ucpath.person-org.search-button");
            return await driver.searchPersonOrg(...args);
          }
          recordBrowserAction("typed", options.typedTarget ?? "ucpath.person-org.eid-input", options.typedValue ?? input.emplId);
          for (let count = 0; count < (options.clicks ?? 1); count += 1) {
            recordBrowserAction("clicked", "ucpath.person-org.search-button");
          }
          return await driver.searchPersonOrg(...args);
        },
      });
    },
    crm: () => healthyCrmDriver(),
  });
}

function executorSetup<Profile extends BoundProfileStorageFixture>(profileFixture: () => Promise<Profile>) {
  const authorityHarnesses = new WeakMap<AuthorityDatabase, AuthorityHarness<Profile>>();

  const disposers: (() => void | Promise<void>)[] = [];
  const sessionClosures = new Set<() => Promise<void>>();
  const actionBindingRegistry = registryWithUcpathSearch(directUcpathSearchFixtureTask);
  return { profileFixture, authorityHarnesses, disposers, sessionClosures, actionBindingRegistry };
}

function harnessFactory<Profile extends BoundProfileStorageFixture>(setup: ReturnType<typeof executorSetup<Profile>>) {
  const { profileFixture, authorityHarnesses, disposers, sessionClosures, actionBindingRegistry } = setup;
  async function executorHarness(options: Readonly<{
    sessions?: SessionFactoryHarness;
    autoFireAtOrBelowMs?: number;
    taskDeadlineMs?: number;
    stores?: RunExecutorDependencies["stores"];
    descriptor?: AnyWorkflowDescriptor;
    screenshotCapture?: NonNullable<Parameters<typeof sessionManagerFor>[3]>["screenshotCapture"];
    existingProfile?: boolean;
    ids?: { readonly uuid: () => string };
  }> = {}): Promise<ExecutorHarness<Profile>> {
    const authority = await openAuthorityHarness(profileFixture, { existing: options.existingProfile === true });
    authorityHarnesses.set(authority.database, authority);
    const sessions = options.sessions ?? happySessionHarness();
    const manager = await sessionManagerFor(sessions, authority.clock, undefined, { duoCeremony: duoCeremonyGatesOver(authority.database, authority.clock),
      screenshotCapture: options.screenshotCapture });
    let sessionsClosed = false;
    const closeSessions = async () => { await manager.closeAll("worker-stop"); sessionsClosed = true; };
    sessionClosures.add(closeSessions);
    disposers.push(async () => {
      if (!sessionsClosed) throw new Error("executor-fixture-session-closure-unproved");
      await authority.dispose();
    });
    const scheduler = new ManualScheduler(authority.clock, options.autoFireAtOrBelowMs ?? 0);
    const emitter = {
      emitter: createTimelineEmitter({ repository: authority.database.authority.timelineEvents, clock: authority.clock }),
      events: () => readFixtureTimeline(authority.database).flatMap((record) => {
        if (record.payload.kind !== "span" || record.payload.event.t === "run.queued") return [];
        const { pid: _pid, ...event } = record.payload.event;
        return [ExecutorSpanEventSchema.parse(event)];
      }),
    };
    const deps: RunExecutorDependencies = {
      lifecycle: testRunLifecycle(authority.database, authority.clock),
      descriptor: options.descriptor ?? personLookupDescriptor,
      stores: options.stores ?? (options.descriptor?.id === ACTION_BINDING_WORKFLOW_ID ? actionBindingRegistry : taskStoreRegistry),
      authority: authority.database,
      sessions: manager,
      emitter: emitter.emitter,
      clock: authority.clock,
      ids: options.ids ?? sequentialIdFactory("b"),
      scheduler,
      taskDeadlineMs: options.taskDeadlineMs ?? 60_000,
      log: recordingLogger().log,
    };
    return { authority, sessions, manager, scheduler, emitter, deps };
  }
  return executorHarness;
}

export function createRunExecutorTestWorld<Profile extends BoundProfileStorageFixture>(profileFixture: () => Promise<Profile>): ReturnType<typeof createExecutorWorld<Profile>>;
export function createRunExecutorTestWorld(): ReturnType<typeof createExecutorWorld<Awaited<ReturnType<typeof createBoundProfileFixture>>>>;
export function createRunExecutorTestWorld(profileFixture: () => Promise<BoundProfileStorageFixture> = createBoundProfileFixture) {
  return createExecutorWorld(profileFixture);
}
function createExecutorWorld<Profile extends BoundProfileStorageFixture>(profileFixture: () => Promise<Profile>) {
  const SIGNAL = new AbortController().signal;
  const workflowFixture = actionWorkflow();
  const { actionBindingCompiled } = workflowFixture;
  const actionBindingQueuedRun = queuedAction(workflowFixture);
  const setup = executorSetup(profileFixture);
  const { authorityHarnesses, disposers, sessionClosures } = setup;
  const executorHarness = harnessFactory(setup);
  function enqueueAndClaim(
    database: AuthorityDatabase,
    run: Record<string, unknown>,
    now: string,
    workflow = WORKFLOW_ID,
  ): { run: RunRecord; claim: { workerId: string; claimGeneration: number } } {
    const harness = authorityHarnesses.get(database);
    if (harness === undefined) throw new Error("executor-authority-harness-missing");
    const descriptor = [personLookupDescriptor, actionBindingCompiled.descriptor, plan1Parent.descriptor, ...plan1Workflows.map(compiled => compiled.descriptor)].find(candidate => candidate.id === workflow);
    if (descriptor === undefined) throw new Error("executor-fixture-descriptor-missing");
    testWorkerPorts(database, harness.clock, { path: harness.path, descriptor, poolIndex: 1 });
    const slot = database.authority.workerSlots.list(workflow).find(slot => slot.poolIndex === 1 && slot.retiredAt === null);
    if (slot === undefined) throw new Error("executor-fixture-worker-missing");
    database.authority.runs.enqueue(run);
    const claimed = database.authority.runs.claimNext({ workflow, workerId: slot.workerId, now });
    if (claimed.state !== "claimed") throw new Error(`claim outcome was ${claimed.state}`);
    return {
      run: claimed.run,
      claim: { workerId: slot.workerId, claimGeneration: claimed.run.claimGeneration },
    };
  }
  const cleanup = async () => {
    const failures: unknown[] = [];
    for (const close of sessionClosures) {
      try { await close(); sessionClosures.delete(close); }
      catch (error) { failures.push(error); }
    }
    for (const dispose of [...disposers]) {
      try { await dispose(); disposers.splice(disposers.indexOf(dispose), 1); }
      catch (error) { failures.push(error); }
    }
    if (failures.length !== 0) throw new AggregateError(failures, "executor-fixture-closure-unproved");
  };
  return { disposers, executorHarness, enqueueAndClaim, SIGNAL, ACTION_BINDING_WORKFLOW_ID, actionBindingCompiled, readPersistedNotes, actionBindingQueuedRun, actionBindingSessions, cleanup };
}

export function registryWithCrmSearch(task: typeof crmStore.tasks.searchOnboardingRecords) {
  const replacement = defineBrowserStore("crm", crmDriver, crmSession, { ...crmStore.tasks, searchOnboardingRecords: task });
  const stores = taskStoreRegistry.stores.map(store => store.namespace === "crm" ? replacement : store);
  return defineTaskStoreRegistry(stores, taskStoreRegistry.corpus);
}

export const directUcpathSearchFixtureTask = defineTask(ucpathDriver, SearchPersonOrg, {
  sessions: [{ system: "ucpath", access: "read", session: "reuse-worker" }],
  retry: { attempts: 2, backoffMs: 2000, retryOn: "transient" },
  async run({ input, ctx }) {
    const output = await ctx.driver.searchPersonOrg(input);
    ctx.recordData(Object.entries(output).map(([field, value]) => ({ direction: "read" as const, field, value })));
    return output;
  },
});

export function registryWithUcpathSearch(task: typeof ucpathStore.tasks.searchPersonOrg) {
  const replacement = defineBrowserStore("ucpath", ucpathDriver, ucpathSession, { ...ucpathStore.tasks, searchPersonOrg: task });
  const stores = taskStoreRegistry.stores.map(store => store.namespace === "ucpath" ? replacement : store);
  return defineTaskStoreRegistry(stores, taskStoreRegistry.corpus);
}
