import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

async function seedDependencies(workspace: string) {
  if (readdirSync(workspace).length > 0) throw new Error("profile-startup-seed-workspace-not-empty");
  const { useCopySigninFixtureWorkspace } = await import("../../../../src/backend/app/config/runtime-isolation.js");
  useCopySigninFixtureWorkspace(workspace);
  const { createBoundProfileFixture, boundProfileCredentials } = await import("../../../support/helpers/admission-fixture.js");
  const { CONFIG_SNAPSHOT } = await import("../../../support/fixtures/phase1c-contract-fixtures.js");
  const { createTimelineEmitter } = await import("../../../../src/backend/storage/events/timeline-emitter.js");
  const { createNoteTimelineWriter } = await import("../../../../src/backend/storage/events/note-timeline-writer.js");
  const { manualClock, systemClock } = await import("../../../../src/rules/time/clock.js");
  const { requireLifecycleApplied, RunRecordService } = await import("../../../../src/backend/runs/lifecycle/run-record-service.js");
  const { enqueueRun } = await import("../../../perf/dashboard-fixture.js");
  const { unexpectedWorkbookSync } = await import("../../../support/helpers/backend/workbook-sync.js");
  const { createWorkbookLibraryService } = await import("../../../../src/backend/workbooks/workbook-library-service.js");
  const { admitCommandBrowser, commandProfileDirectory, createBrowserRoots } = await import("../../../../src/backend/storage/browser-roots.js");
  const { backupRegisteredPeopleAtCleanShutdown } = await import("../../../../src/backend/app/composition/shutdown-backup.js");
  const { composeSelectedProfileStorage } = await import("../../../../src/backend/app/composition/profile-runtime.js");
  return { createBoundProfileFixture, boundProfileCredentials, CONFIG_SNAPSHOT, createTimelineEmitter, createNoteTimelineWriter,
    manualClock, systemClock, requireLifecycleApplied, RunRecordService, enqueueRun, unexpectedWorkbookSync, createWorkbookLibraryService,
    admitCommandBrowser, commandProfileDirectory, createBrowserRoots, backupRegisteredPeopleAtCleanShutdown, composeSelectedProfileStorage };
}

type SeedDependencies = Awaited<ReturnType<typeof seedDependencies>>;
type SeedContext = {
  profile: Awaited<ReturnType<SeedDependencies["createBoundProfileFixture"]>>;
  database: ReturnType<SeedDependencies["composeSelectedProfileStorage"]>["database"];
  clock: ReturnType<SeedDependencies["manualClock"]>;
};

function seedRuns({ profile, database, clock }: SeedContext, deps: SeedDependencies, now: number) {
  const { CONFIG_SNAPSHOT, createTimelineEmitter, createNoteTimelineWriter, RunRecordService, enqueueRun, requireLifecycleApplied } = deps;
  database.authority.configSnapshots.insert(CONFIG_SNAPSHOT);
  const spans = createTimelineEmitter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  const notes = createNoteTimelineWriter({ repository: database.authority.timelineEvents, clock, pid: 4242 });
  const context = { path: profile.path, workers: new Map<string, string>(), database, clock, spans, notes };
  const lifecycle = new RunRecordService({ database, clock, ids: { uuid: randomUUID }, publishQueued: () => {} });
  database.withAuthorityTransaction(() => {
    for (let index = 0; index < 191; index++) {
      const day = new Date(now - (17 - Math.floor(index / 12)) * 86_400_000).toISOString().slice(0, 10);
      const run = enqueueRun(context, { seed: index + 1, day, title: "Synthetic startup run", separations: index % 5 === 0 });
      const { runId, workflow, traceId } = run.envelope;
      for (let attempt = 1; attempt <= (index < 111 ? 7 : 6); attempt++) {
        const address = { ts: clock.now().toISOString(), workflow, runId, attempt: 1, traceId,
          spanPath: traceId + "/lookup#" + String(attempt), parentSpanPath: traceId };
        spans.emit({ ...address, t: "span.started", kind: "task", name: "lookup" });
        spans.emit({ ...address, t: "span.ended", kind: "task", outcome: "done" });
      }
      for (let note = 0; note < (index < 38 ? 10 : 9); note++) {
        notes.emitNote({ workflow, address: { runId, attempt: 1, traceId, spanPath: traceId }, level: "step",
          message: "Synthetic startup note ".repeat(9).trim() });
      }
      let previous = requireLifecycleApplied(lifecycle.transition({ commandId: randomUUID(), runId, expectedVersion: run.version,
        lifecycle: { state: "terminal", outcome: "cancelled", endedAt: clock.now().toISOString() } }));
      for (let revision = 1; revision <= (index < 56 ? 25 : 24); revision++) {
        previous = requireLifecycleApplied(lifecycle.transition({ commandId: randomUUID(), runId, expectedVersion: previous.version,
          displayName: "Synthetic startup run " + String(revision) }));
      }
    }
  });
}

function seedRetainedData({ database, profile, clock }: SeedContext, deps: SeedDependencies) {
  const { createWorkbookLibraryService, unexpectedWorkbookSync, commandProfileDirectory, admitCommandBrowser, createBrowserRoots } = deps;
  const timeline = database.authority.timelineEvents;
  const at = clock.now().toISOString();
  const retentionDate = at.slice(0, 10);
  database.withAuthorityTransaction(() => {
    for (let index = 0; index < 52_042; index++) {
      timeline.append({ schemaVersion: 1, eventId: randomUUID(), scope: { kind: "transport", connectionId: "startup-profile" },
        occurredAt: at, recordedAt: at, retentionDate, source: { kind: "native" },
        payload: { kind: "debug", event: { category: "http", phase: "settled", area: "storage",
          reason: "synthetic-startup-profile", message: "Synthetic diagnostic entry ".repeat(5).trim(), correlationId: randomUUID(),
          build: "0.1.0", pid: 4242, pinned: false } },
      });
    }
  });
  const workbooks = createWorkbookLibraryService({ sync: unexpectedWorkbookSync, repository: database.authority.workbooks, clock });
  const width = 32;
  for (let index = 0; index < 5; index++) {
    workbooks.create({ name: `Synthetic workbook ${String(index + 1)}`, hasFormulas: false, themes: [],
      sheets: [{ id: "sheet", name: "Synthetic rows", width, hidden: [],
        rows: Array.from({ length: 1_200 }, (_, row) => ({
          id: `row-${String(row + 1)}`,
          cells: Array.from({ length: width }, (_, column) => ({ value: `Sample row ${String(row + 1).padStart(4, "0")} cell ${String(column + 1).padStart(2, "0")}` })),
        })),
      }],
    });
  }
  const profileRoot = join(profile.admission.stateRoot, "browsers"), profileDirectory = commandProfileDirectory(profileRoot);
  const capability = admitCommandBrowser(profile.admission, { profileRoot, commandId: randomUUID(), requestDigest: "a".repeat(64) });
  const launch = createBrowserRoots(profile.admission).beginLaunch({ profileId: profile.admission.profileBinding.profileId,
    profileRoot, profileDirectory, owner: { kind: "command", capability }, credentialFingerprint: null });
  mkdirSync(profileDirectory, { recursive: true, mode: 0o700 });
  launch.closing();
  launch.closed();
}

export async function seed(workspace: string): Promise<void> {
  const deps = await seedDependencies(workspace);
  const { createBoundProfileFixture, manualClock, systemClock, composeSelectedProfileStorage, boundProfileCredentials, backupRegisteredPeopleAtCleanShutdown } = deps;
  const profile = await createBoundProfileFixture({ workspace });
  const clock = manualClock(systemClock.now());
  const now = clock.nowMs();
  try {
    const selected = composeSelectedProfileStorage({ machineAdmission: profile.machine, admission: profile.admission,
      credentials: boundProfileCredentials(profile.admission), hostFacts: { primaryDisplay: null }, clock });
    const { database } = selected;
    try {
      const { startFixtureLogWriter } = await import("../../../support/helpers/storage/captured-logs.js");
      await using logs = await startFixtureLogWriter(database, profile.path, profile.stateRoot);
      const context = { profile, database, clock };
      seedRuns(context, deps, now);
      seedRetainedData(context, deps);
      await logs.finish();
    } finally { await selected.account.close(); database.close(); }
  } finally { await profile.closeController(); }
  const { RuntimeLifetimeLock } = await import("../../../../src/backend/storage/admission/lifetime-lock.js");
  const lifetime = await RuntimeLifetimeLock.acquire(0);
  try {
    for (let index = 0; index < 3; index++) {
      clock.advanceWall(1_000);
      await backupRegisteredPeopleAtCleanShutdown(workspace, lifetime, clock);
    }
  } finally { await lifetime.close(); }
  process.stdout.write("Seeded current-schema authority with 191 runs, 4,831 lifecycle commands, 56,695 timeline and diagnostic events, five workbooks, one retained browser root and three verified backups.\n");
}
