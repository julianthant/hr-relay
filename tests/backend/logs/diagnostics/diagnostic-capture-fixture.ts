import { createBoundProfileFixture, boundProfileCredentials } from "../../../support/helpers/admission-fixture.js";
import { testAdmittedWorker, testRunLifecycle } from "../../../support/fixtures/run-lifecycle-fixtures.js";

import { Readable } from "node:stream";
import { taskStoreRegistry } from "../../../../src/backend/app/registries/task-registry.js";
import { createDiagnosticCaptureService, type DiagnosticCaptureService } from "../../../../src/backend/logs/diagnostics/diagnostic-capture.js";
import { createRunDiagnosticCapture } from "../../../../src/backend/logs/diagnostics/run-diagnostic-capture.js";
import type { RunExecutorDependencies } from "../../../../src/backend/runtime/execution/run-execution-contract.js";
import { ArtifactRefSchema } from "../../../../src/models/artifacts/artifacts.js";
import { CrmReadOnboardingRecord } from "../../../../src/models/systems/crm/read-onboarding-record.js";
import { manualClock } from "../../../../src/rules/time/clock.js";
import type { DiagnosticArtifactWriter } from "../../../../src/workflow-kit/artifacts.js";
import { TaskError } from "../../../../src/workflow-kit/errors.js";
import { NOW } from "../../../support/fixtures/phase1c-contract-fixtures.js";
import { sequentialIdFactory, WORKFLOW_ID } from "../../../support/fixtures/phase1f-run-fixtures.js";
import { healthyUcpathDriver, ManualScheduler, openAuthorityHarness, personLookupQueuedRun, recordingEmitter, recordingLogger, sessionFactoryHarness, sessionManagerFor } from "../../../support/helpers/phase1f-executor-harness.js";
import { personLookupDescriptor } from "../../../support/helpers/registered-workflows.js";
import { AuthorityDatabase } from "../../../support/helpers/synthetic-storage-admission.js";

export const disposers: (() => void | Promise<void>)[] = [];

export function recordingArtifacts(): DiagnosticArtifactWriter & { readonly puts: () => readonly string[] } {
  const puts: string[] = [];
  const stored = new Map<string, Uint8Array>();
  let sequence = 0;
  return Object.freeze({
    put: (source: Uint8Array | Readable, metadata: { mediaType: string }) => {
      if (!(source instanceof Uint8Array)) throw new Error("fixture writer takes bytes");
      sequence += 1;
      const sha256 = String(sequence).padStart(64, "0");
      stored.set(sha256, source);
      puts.push(metadata.mediaType);
      return Promise.resolve(ArtifactRefSchema.parse({
        id: `0000000${sequence}-0000-4000-8000-000000000000`,
        sha256,
        bytes: source.byteLength,
        mediaType: metadata.mediaType,
      }));
    },
    stageDiagnostic: (source: Uint8Array, metadata: { mediaType: string }) => {
      sequence += 1;
      const ref = ArtifactRefSchema.parse({ id: `0000000${sequence}-0000-4000-8000-000000000000`,
        sha256: String(sequence).padStart(64, "0"), bytes: source.byteLength, mediaType: metadata.mediaType });
      let published = false;
      return Promise.resolve({ ref, get published() { return published; },
        publish: () => { published = true; stored.set(ref.sha256, source); puts.push(metadata.mediaType); return ref; },
        release: () => {},
        dispose: () => {},
      });
    },
    open: () => Promise.resolve(Readable.from([new Uint8Array()])),
    puts: () => Object.freeze([...puts]),
  });
}

export async function openDatabase(now = NOW): Promise<AuthorityDatabase> {
  const profile = await createBoundProfileFixture();
  let database: AuthorityDatabase;
  try {
    database = AuthorityDatabase.open({ path: profile.path, busyTimeoutMs: 250, migrationOwner: "diagnostic-capture-test" },
      { clock: manualClock(new Date(now)), credentials: boundProfileCredentials(profile.admission) });
  } catch (error) {
    const failures: unknown[] = [error];
    try { await profile.close(); } catch (cleanupError) { failures.push(cleanupError); }
    if (failures.length > 1) throw new AggregateError(failures, "diagnostic fixture opening cleanup failed", { cause: error });
    throw error;
  }
  disposers.push(async () => { database.close(); await profile.close(); });
  return database;
}

export function captureService(database: AuthorityDatabase, now = NOW): {
  readonly service: DiagnosticCaptureService;
  readonly artifacts: ReturnType<typeof recordingArtifacts>;
} {
  const artifacts = recordingArtifacts();
  return {
    artifacts,
    service: createDiagnosticCaptureService({
      artifacts,
      authority: database.authority,
      clock: manualClock(new Date(now)),
      ids: sequentialIdFactory("d"),
    }),
  };
}

function failureSessions() {
  return sessionFactoryHarness({
    ucpath: () => ({ ...healthyUcpathDriver(), searchPersonOrg: () => Promise.reject(new TaskError(CrmReadOnboardingRecord.id, "crm-unavailable", "CRM returned an unexpected page SSN 902481357", { cause: new Error("nested SSN 902-48-1357", { cause: new Error("deep SSN 902 48 1357") }) })) }),
    crm: () => Object.freeze({
      system: "crm" as const,
      verifyOnboardingRecord: () => Promise.reject(new TaskError(
        CrmReadOnboardingRecord.id,
        "crm-unavailable",
        "CRM returned an unexpected page",
      )),
      readOnboardingDates: () => Promise.reject(new Error("unused")),
    }),
  });
}

export async function failureFixture() {
  const authority = await openAuthorityHarness();
  disposers.push(authority.dispose);
  const { database, clock } = authority;
  const sessions = failureSessions();
  const artifacts = recordingArtifacts();
  const service = createDiagnosticCaptureService({
    artifacts,
    authority: database.authority,
    clock,
    ids: sequentialIdFactory("d"),
  });
  const deps: RunExecutorDependencies = {
    lifecycle: testRunLifecycle(database, clock),
    descriptor: personLookupDescriptor,
    stores: taskStoreRegistry,
    authority: database,
    sessions: await sessionManagerFor(sessions, clock),
    emitter: recordingEmitter().emitter,
    clock,
    ids: sequentialIdFactory("b"),
    scheduler: new ManualScheduler(clock, 0),
    taskDeadlineMs: 60_000,
    log: recordingLogger().log,
    diagnostics: createRunDiagnosticCapture({
      service,
      attachmentsFor: () => Promise.resolve([{
        kind: "accessibility-excerpt" as const,
        mediaType: "text/yaml",
        bytes: new TextEncoder().encode("- heading: Person Org Summary\n"),
        sensitivity: "redacted" as const,
      }]),
    }),
  };

  database.authority.runs.enqueue(personLookupQueuedRun());
  const { workerId } = testAdmittedWorker(database, clock, { path: authority.path,
    workflow: WORKFLOW_ID, poolIndex: 1, browserSystems: ["ucpath", "crm"] });
  const claimed = database.authority.runs.claimNext({
    workflow: WORKFLOW_ID,
    workerId: workerId,
    now: clock.now().toISOString(),
  });
  return { database, deps, artifacts, claimed, workerId };
}
