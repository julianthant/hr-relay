import assert from "node:assert/strict";
import { fixtureDuoCeremonyGates } from "./duo-ceremony-fixtures.js";
import type { DuoCeremonyGateFactory } from "../../../src/backend/runtime/gates/duo-ceremony-gate.js";
import type { BrowserDriver } from "../../../src/workflow-kit/task.js";
import type { TestClock } from "../../../src/rules/time/clock.js";
import { BrowserSessionIdSchema, EidSchema, FingerprintSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../src/rules/identity/ids.js";
import type { MonotonicDeadlineHandle, MonotonicDeadlineScheduler } from "../../../src/backend/runtime/scheduling/deadline-scheduler.js";
import { WorkerSessionManager, type BrowserSessionCloseProof, type BrowserSessionCloseReason, type WorkerBrowserSessionFactory, type WorkerSessionEvent } from "../../../src/backend/runtime/workers/worker-sessions.js";
import { ReadOnboardingDatesOutputSchema } from "../../../src/models/systems/crm/read-onboarding-dates.js";
import { ReadOnboardingRecordOutputSchema } from "../../../src/models/systems/crm/read-onboarding-record.js";
import { createDeterministicCrmOnboardingDriver } from "../../../src/backend/systems/crm/driver/fake.js";
import { createDeterministicUcpathPersonOrgDriver } from "../../../src/backend/systems/ucpath/driver/fake.js";
import { QUEUED_RUN } from "../fixtures/phase1f-run-fixtures.js";

export const EXECUTOR_EID = EidSchema.parse("10873698");
export const EXECUTOR_WORKER_ID = WorkerIdSchema.parse("person-lookup-worker-1");
export const EXECUTOR_WORKFLOW_ID = WorkflowIdSchema.parse("person-lookup");
export const EXECUTOR_NOW = "2026-08-03T09:00:00.000Z";
interface ScheduledEntry {
  readonly deadlineMonotonicMs: number;
  readonly fire: () => void;
  readonly cancelled: () => boolean;
}

export class ManualScheduler implements MonotonicDeadlineScheduler {
  readonly #clock: TestClock;
  readonly #autoFireAtOrBelowMs: number;
  readonly #entries: { deadline: number; onDeadline: () => void; cancelled: boolean; fired: boolean }[] = [];

  constructor(clock: TestClock, autoFireAtOrBelowMs = 0) {
    this.#clock = clock;
    this.#autoFireAtOrBelowMs = autoFireAtOrBelowMs;
  }

  schedule(deadlineMonotonicMs: number, onDeadline: () => void): MonotonicDeadlineHandle {
    const entry = { deadline: deadlineMonotonicMs, onDeadline, cancelled: false, fired: false };
    this.#entries.push(entry);
    const delay = deadlineMonotonicMs - this.#clock.monotonicMs();
    if (delay <= this.#autoFireAtOrBelowMs) {
      queueMicrotask(() => {
        if (!entry.cancelled && !entry.fired) {
          entry.fired = true;
          entry.onDeadline();
        }
      });
    }
    return {
      cancel: (): void => {
        entry.cancelled = true;
      },
    };
  }

  pending(): readonly ScheduledEntry[] {
    return this.#entries
      .filter((entry) => !entry.cancelled && !entry.fired)
      .map((entry) => ({
        deadlineMonotonicMs: entry.deadline,
        fire: (): void => {
          if (entry.cancelled || entry.fired) throw new Error("entry is no longer pending");
          entry.fired = true;
          entry.onDeadline();
        },
        cancelled: () => entry.cancelled,
      }));
  }
}

type SessionFactoryTraceEntry =
  | Readonly<{ kind: "open"; system: string; sessionId: string }>
  | Readonly<{ kind: "close"; system: string; sessionId: string; reason: BrowserSessionCloseReason }>;

export interface SessionFactoryHarness {
  readonly factory: WorkerBrowserSessionFactory;
  readonly opens: (system?: string) => number;
  readonly logins: () => number;
  readonly closeReasons: () => readonly BrowserSessionCloseReason[];
  readonly trace: () => readonly SessionFactoryTraceEntry[];
}

function sessionCounters() {
  const opensBySystem = new Map<string, number>();
  const admittedSyntheticProfiles = new Map<string, number>();
  const closeReasons: BrowserSessionCloseReason[] = [];
  const trace: SessionFactoryTraceEntry[] = [];
  return { opens: 0, logins: 0, opensBySystem, admittedSyntheticProfiles, closeReasons, trace };
}

function openDriver(system: string, drivers: Parameters<typeof sessionFactoryHarness>[0], counters: ReturnType<typeof sessionCounters>) {
  const { opensBySystem, admittedSyntheticProfiles } = counters;
  const systemOpens = (opensBySystem.get(system) ?? 0) + 1;
  opensBySystem.set(system, systemOpens);
  const driverFactory = drivers[system];
  if (driverFactory === undefined) {
    throw new Error(`session factory has no driver for ${system}`);
  }
  const driver = driverFactory(systemOpens);
  if (!admittedSyntheticProfiles.has(system)) admittedSyntheticProfiles.set(system, 1);
  const profileRevision = admittedSyntheticProfiles.get(system);
  assert.ok(profileRevision !== undefined);
  return { driver, profileRevision };
}

function sessionFactory(drivers: Parameters<typeof sessionFactoryHarness>[0], counters: ReturnType<typeof sessionCounters>): WorkerBrowserSessionFactory {
  const { closeReasons, trace } = counters;
  return {
    probeProfile: async () => undefined,
    async open(input) {
      counters.opens += 1;
      const { driver, profileRevision } = openDriver(input.system, drivers, counters);
      const sessionId = BrowserSessionIdSchema.parse(
        `00000000-0000-4000-8000-${String(counters.opens).padStart(12, "0")}`,
      );
      trace.push({ kind: "open", system: input.system, sessionId });
      return {
        sessionId,
        profileRevision,
        system: input.system,
        ...(input.instance === undefined ? {} : { instance: input.instance }),
        configFingerprint: input.configFingerprint,
        signInFingerprint: input.configFingerprint,
        ...(input.browserMode === undefined ? {} : { browserMode: input.browserMode }),
        acceptDownloads: input.acceptDownloads,
        exclusive: input.exclusive,
        driver,
        screenshot: async () => ({ state: "available" as const, sessionId, pageVersion: 1,
          observedAt: EXECUTOR_NOW, bytes: new Uint8Array([137, 80, 78, 71]), width: 1280, height: 720 }),
        authentication: {
          authenticate: async (): Promise<"logged-in"> => {
            counters.logins += 1;
            return "logged-in";
          },
        },
        async reset(): Promise<void> {},
        async close(closeInput: Readonly<{ reason: BrowserSessionCloseReason }>): Promise<BrowserSessionCloseProof> {
          closeReasons.push(closeInput.reason);
          trace.push({ kind: "close", system: input.system, sessionId, reason: closeInput.reason });
          return { sessionId, system: input.system, pagesClosed: true, contextClosed: true,
            ...(input.exclusive ? { exclusiveLeaseReleased: true } : {}) };
        },
      };
    },
  };
}

export function sessionFactoryHarness(
  drivers: Readonly<Record<string, (openIndex: number) => BrowserDriver>>,
): SessionFactoryHarness {
  const counters = sessionCounters();
  const { opensBySystem, closeReasons, trace } = counters;
  return {
    factory: sessionFactory(drivers, counters),
    opens: (system?: string) => (system === undefined ? counters.opens : opensBySystem.get(system) ?? 0),
    logins: () => counters.logins,
    closeReasons: () => Object.freeze([...closeReasons]),
    trace: () => Object.freeze([...trace]),
  };
}

export function healthyCrmDriver() {
  return createDeterministicCrmOnboardingDriver({
    discovery: [{ recordId: "ONB-40213", recordUrl: "https://act-crm.my.site.com/hr/ONB_ViewOnboarding?id=ONB-40213", emplId: EXECUTOR_EID, name: "Deterministic, Person", department: "Housing Dining Hospitality", firstDayOfService: "07/15/2026", dateSigned: "07/01/2026" }],
    record: ReadOnboardingRecordOutputSchema.parse({
      state: "found",
      record: {
        recordId: "ONB-40213",
        emplId: EXECUTOR_EID,
        fullName: "Deterministic, Person",
        rawStage: "Completed",
      },
    }),
    dates: ReadOnboardingDatesOutputSchema.parse({
      emplId: EXECUTOR_EID,
      state: "read", employmentDate: "2026-07-15", oathDate: "2026-07-01", reason: "",
    }),
  });
}

export function healthyUcpathDriver() {
  return createDeterministicUcpathPersonOrgDriver();
}

export function happySessionHarness(): SessionFactoryHarness {
  return sessionFactoryHarness({
    ucpath: () => healthyUcpathDriver(),
    crm: () => healthyCrmDriver(),
  });
}

export const FIXTURE_SESSION_ACQUIRE_MS = 60_000;

export class ExecutorSessionManager extends WorkerSessionManager {
  #bound = false;

  get hasRunBinding(): boolean { return this.#bound; }

  override bindRunConfigFingerprint(...args: Parameters<WorkerSessionManager["bindRunConfigFingerprint"]>) {
    const releaseTabs = super.bindRunConfigFingerprint(...args);
    this.#bound = true;
    return releaseTabs;
  }

  override releaseRunConfigFingerprint(): void {
    super.releaseRunConfigFingerprint();
    this.#bound = false;
  }
}

export async function sessionManagerFor(
  harness: SessionFactoryHarness,
  clock: TestClock,
  onEvent?: (event: WorkerSessionEvent) => void,
  { scheduler = new ManualScheduler(clock), duoCeremony, screenshotCapture }: {
    scheduler?: MonotonicDeadlineScheduler;
    duoCeremony?: DuoCeremonyGateFactory;
    screenshotCapture?: NonNullable<ConstructorParameters<typeof WorkerSessionManager>[0]["browserScreenshotCapture"]> | undefined;
  } = {},
): Promise<WorkerSessionManager> {
  const { taskStoreRegistry } = await import("../../../src/backend/app/registries/task-registry.js");
  const manager = new ExecutorSessionManager({
    workerId: EXECUTOR_WORKER_ID,
    workflowId: EXECUTOR_WORKFLOW_ID,
    stores: taskStoreRegistry,
    factory: harness.factory,
    browserScreenshotCapture: screenshotCapture ?? { capture: async context => { assert.equal(context.screenshot.state, "available"); } },
    clock,
    scheduler,
    acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
    duoCeremony: duoCeremony ?? await fixtureDuoCeremonyGates(clock),
    ...(onEvent === undefined ? {} : { onEvent }),
  });

  manager.bindRunConfigFingerprint(FingerprintSchema.parse(QUEUED_RUN.envelope.configFingerprint), "headless", { runId: QUEUED_RUN.envelope.runId, descriptorFingerprint: QUEUED_RUN.envelope.contractFingerprint });
  return manager;
}
