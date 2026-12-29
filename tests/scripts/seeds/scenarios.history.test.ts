import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { seedScenarios } from "../../../scripts/seeds/scenarios.js";

const at = "2026-11-24T20:00:00.000Z";
const runId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const build = vi.fn((_existing: readonly unknown[]) => {
  const run = { envelope: { runId, workflow: "separations" }, lifecycle: { state: "parked-write" } };
  const write = { intent: { writeIntentId: "intent", createdAt: at } };
  const other = { envelope: { runId: otherId }, lifecycle: { state: "queued" } };
  return { runs: [{ run, write }, { run: other }], batches: [] };
});
const observed = vi.fn<(parked: unknown, other: unknown) => void>();
let existing: readonly unknown[] = [];

vi.mock("../../../scripts/seeds/everyday.js", () => ({
  everydayHistory: () => ({ fromDay: "2026-08-27", build }), seedDemoContent: vi.fn(),
}));
vi.mock("../../../scripts/seeds/everyday-roster-choice.js", () => ({ seedRosterChoice: vi.fn() }));
vi.mock("../../../src/backend/app/config/runtime-isolation.js", () => ({ runtimeProfile: "development", useCopySigninFixtureWorkspace: vi.fn() }));
vi.mock("../../../src/backend/storage/admission/lifetime-lock.js", () => ({ acquireRuntimeLifetimeLock: () => ({ close: vi.fn() }) }));
vi.mock("../../../src/backend/storage/admission/bootstrap-admission.js", () => ({
  acquireEntrypointAdmission: () => ({
    profiles: { admitProfile: () => ({ release: vi.fn() }) }, readProfileRegistry: () => ({ sessionGeneration: 1 }), release: vi.fn(),
  }),
}));
vi.mock("../../../scripts/seeds/seed-profile.js", () => ({
  openSeedWorkspace: () => "profile",
  withSeedDatabase: (_admission: unknown, _seed: unknown, populate: (database: unknown) => void) =>
    populate({ withAuthorityTransaction: (write: () => void) => write() }),
}));
vi.mock("../../../src/backend/storage/maintenance/isolated-history-import.js", () => ({
  seedPreviewHistory: (_admission: unknown, _directory: string, history: { build: typeof build }) => history.build(existing),
}));
vi.mock("../../../src/backend/runs/notifications/inbox.js", () => ({
  createNotificationInbox: ({ runReader }: { runReader?: { read(id: string): { run: unknown } } }) => ({
    record() {
      if (runReader) observed(runReader.read(runId).run, runReader.read(otherId).run);
    },
  }),
}));

it.each(["everyday", "needs-you"] as const)("reuses only the empty-input history for %s notifications within one seed", async scenario => {
  for (const rows of [[], [{}], []]) {
    existing = rows;
    build.mockClear();
    observed.mockClear();
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "relay-history-")));
    try {
      await seedScenarios[scenario](scenario, directory, new Date(at));
      expect(build.mock.calls).toEqual(rows.length === 0 ? [[[]]] : [[rows], [[]]]);
      expect(observed).toHaveBeenCalledTimes(1);
      const result = build.mock.results.at(-1);
      if (result?.type !== "return") throw new Error("missing history plan");
      expect(observed.mock.calls[0][0]).toBe(result.value.runs[0].run);
      expect(observed.mock.calls[0][1]).toBe(result.value.runs[1].run);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  }
});
