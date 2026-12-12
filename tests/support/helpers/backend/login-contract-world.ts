import { testWorkerPorts } from "../../fixtures/run-lifecycle-fixtures.js";
import { personLookupDescriptor } from "../registered-workflows.js";
import { syntheticDatabasePath } from "../synthetic-database-admission.js";
import { hostConfigFacts } from "../../../../src/models/config/host-display.js";
import assert from "node:assert/strict";
import type { Page } from "playwright";
import { resolveConfigWithProvenance } from "../../../../src/backend/app/config/resolve.js";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { type DuoCeremonyGateFactory } from "../../../../src/backend/runtime/gates/duo-ceremony-gate.js";
import { WorkerSessionManager } from "../../../../src/backend/runtime/workers/worker-sessions.js";
import { defineVerifiedLoginRecipe } from "../../../../src/backend/systems/browser-shared/authenticated-application.js";
import { type SystemLoginContext } from "../../../../src/backend/systems/browser-shared/login-contract.js";
import { type BrowserSystemId, type WorkerId, BrowserSessionIdSchema, FingerprintSchema, WorkerIdSchema, WorkflowIdSchema } from "../../../../src/rules/identity/ids.js";
import { type TestClock, manualClock } from "../../../../src/rules/time/clock.js";
import { type DuoCeremonyLeaseToken } from "../../../../src/workflow-kit/duo-ceremony-lease.js";
import { type BrowserSessionCloseProof, type WorkerBrowserSessionFactory } from "../../../../src/workflow-kit/session.js";
import { FIXTURE_DUO_CREDENTIAL_KEY, openDuoCeremonyLeaseDatabase } from "../duo-ceremony-fixtures.js";
import { FIXTURE_SESSION_ACQUIRE_MS, ManualScheduler } from "../phase1f-executor-harness.js";
import { type AuthorityDatabase } from "../synthetic-storage-admission.js";

interface CeremonyScript {

  readonly onCeremony: (token: DuoCeremonyLeaseToken, context: SystemLoginContext) => Promise<void>;
}

function scriptedRecipe(script: CeremonyScript, page: Page, SYSTEM: BrowserSystemId) {
  let ceremonyCompleted = false;
  return defineVerifiedLoginRecipe({
    system: SYSTEM,
    verify: async () => ceremonyCompleted
      ? { authenticated: true, evidence: { system: SYSTEM, url: page.url(), positive: "stub session", negative: "no form" } }
      : { authenticated: false, observedUrl: page.url(), reason: "the stub session is not proven until the ceremony ran", check: "application-route" },
    navigate: async () => undefined,
    ceremony: async (context, token) => {
      await script.onCeremony(token, context);
      ceremonyCompleted = true;
    },
  });
}

function sessionOpener(workerId: WorkerId, script: CeremonyScript, page: Page,
  state: { opens: number; closes: number; SYSTEM: BrowserSystemId; CONFIG: ReturnType<typeof resolveConfigWithProvenance>["config"] }): WorkerBrowserSessionFactory["open"] {
  return async input => {
    state.opens += 1;
    const sessionId = BrowserSessionIdSchema.parse(`00000000-0000-4000-8000-${String(state.opens).padStart(12, "0")}`);
    const recipe = scriptedRecipe(script, page, state.SYSTEM);
    return {
      profileRevision: 1,
      sessionId,
      system: input.system,
      instance: input.instance,
      configFingerprint: input.configFingerprint,
      signInFingerprint: input.configFingerprint,
      acceptDownloads: input.acceptDownloads,
      exclusive: input.exclusive,
      driver: { system: input.system },
      authentication: {
        authenticate: (system, authOptions) => recipe({
          page,
          config: state.CONFIG,
          instance: "prod",
          label: `worker ${workerId} ${system} session`,
          signal: authOptions.signal ?? input.signal,
          credentials: { userId: "stub-user", password: "stub-pass" },
          assertCurrent: () => undefined,
          recordEvidence: () => undefined,
          duoCeremony: input.duoCeremony,
        }),
      },
      async reset() { return undefined; },
      async close(): Promise<BrowserSessionCloseProof> {
        state.closes += 1;
        return { sessionId, system: input.system, pagesClosed: true, contextClosed: true };
      },
    };
  };
}

function recipes(SYSTEM: BrowserSystemId, CONFIG: ReturnType<typeof resolveConfigWithProvenance>["config"]) {
  function recipeFactory(
    workerId: WorkerId,
    script: CeremonyScript,
    options: Readonly<{ withDiscard?: boolean }> = {},
  ): Readonly<{
    factory: WorkerBrowserSessionFactory;
    opens: () => number;
    closes: () => number;
    discards: () => readonly unknown[];
  }> {
    const state = { opens: 0, closes: 0, SYSTEM, CONFIG };
    const discards: unknown[] = [];

    const page = { url: () => "https://app.example/", on: () => undefined, off: () => undefined, mainFrame: () => undefined,
      locator: () => ({ count: async () => 1 }) } as unknown as Page;
    const factory: WorkerBrowserSessionFactory = {
      probeProfile: async () => undefined,
      open: sessionOpener(workerId, script, page, state),
      ...(options.withDiscard === false ? {} : {
        async discardProfile(input) {
          discards.push(input);
          return { profileDirectory: `/tmp/fixture-profiles/${input.workerId}/${input.system}` };
        },
      }),
    };
    return { factory, opens: () => state.opens, closes: () => state.closes, discards: () => Object.freeze([...discards]) };
  }
  return recipeFactory;
}

function leaseRow(database: AuthorityDatabase) {
  const row = database.authority.duoCeremonyLeases.get(FIXTURE_DUO_CREDENTIAL_KEY);
  assert.ok(row !== undefined, "the credential's lease row must exist");
  return row;
}
export function createLoginContractTestWorld() {
  const WORKFLOW_ID = WorkflowIdSchema.parse("person-lookup");

  const WORKER_A = WorkerIdSchema.parse("person-lookup-worker-1");

  const RUN_FINGERPRINT = FingerprintSchema.parse("3".repeat(64));

  const SYSTEM: BrowserSystemId = "ucpath";

  const NEED = { system: SYSTEM, access: "read", session: "reuse-worker" } as const;

  const T0 = new Date("2026-08-21T12:00:00.000Z");

  const CONFIG = resolveConfigWithProvenance({}, hostConfigFacts({}), manualClock(T0)).config;
  const recipeFactory = recipes(SYSTEM, CONFIG);
  function managerFor(
    workerId: WorkerId,
    factory: WorkerBrowserSessionFactory,
    { clock, scheduler, duoCeremony }: { clock: TestClock; scheduler: ManualScheduler; duoCeremony: DuoCeremonyGateFactory },
  ): WorkerSessionManager {
    const manager = new WorkerSessionManager({
      workerId,
      workflowId: WORKFLOW_ID,
      stores: taskStoreRegistry,
      factory,
      clock,
      scheduler,
      acquireDeadlineMs: FIXTURE_SESSION_ACQUIRE_MS,
      duoCeremony,
    });
    manager.bindRunConfigFingerprint(RUN_FINGERPRINT);
    return manager;
  }

  const databases: AuthorityDatabase[] = [];

  async function sharedAuthority(clock: TestClock): Promise<AuthorityDatabase> {
    const database = await openDuoCeremonyLeaseDatabase(clock);
    for (const poolIndex of [1, 2]) testWorkerPorts(database, clock, {
      path: syntheticDatabasePath(database), descriptor: personLookupDescriptor, poolIndex,
    });
    databases.push(database);
    return database;
  }

  const cleanup = () => {
    for (const database of databases.splice(0)) database.close();
  };
  return { WORKER_A, SYSTEM, NEED, T0, recipeFactory, managerFor, databases, sharedAuthority, leaseRow, RUN_FINGERPRINT, cleanup };
}
