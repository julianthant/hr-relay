import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { speedOptions } from "../../../scripts/bench/speed-profile-report.js";
import { upgradeStages, withLogStore } from "../../../scripts/bench/speed-profile-store.js";

const builders = vi.hoisted(() => ({ seed: vi.fn(), clone: vi.fn(), prepare: vi.fn<(root: string, observe: unknown) => { stateRoot: string; activeProfileId: string }>() }));
vi.mock("../../../scripts/bench/profile-clone.js", () => ({
  withBenchClone: builders.clone,
}));
vi.mock("../../../scripts/bench/seeded-store.js", () => ({
  withSeededStore: builders.seed, nativeStatePath: (root: string) => join(root, "target", "state.db"),
}));
vi.mock("../../../scripts/bench/dashboard-checkpoint-targets.js", () => ({ readCheckpointTargets: (stateRoot: string) => ({ stateRoot }) }));

const migration = ["admission", "backup-closure", "backup", "migration", "readback"];
const markers = (names: string[]) => names.map((name, index) => ({ name, at: index * 10 }));

it("excludes current profiles and logout continuations from admission timing", () => {
  expect(upgradeStages([], [], 10)).toEqual([]);
  expect(upgradeStages(["continuation"], markers(["admission"]), 10)).toEqual([]);
  expect(upgradeStages(["continuation", "migration"], markers(["admission", ...migration]), 60))
    .toEqual(migration.map(name => ({ name, ms: 10 })));
});

it.each(migration)("rejects a pending migration missing %s", missing => {
  expect(() => upgradeStages(["migration"], markers(migration.filter(name => name !== missing)), 50))
    .toThrow("speed-profile-upgrade-admission-incomplete");
});

it("refuses a silent pending migration even if all optional logging failed", () => {
  expect(() => upgradeStages(["migration"], [], 50)).toThrow("speed-profile-upgrade-admission-incomplete");
});

it.each(["seeded", "development"])("isolates each log push and preserves target history for %s", async kind => {
  vi.clearAllMocks();
  const mode = speedOptions(kind === "seeded" ? ["--seeded"] : []).mode;
  const root = mkdtempSync(join(tmpdir(), "log-history-"));
  const history = (workspace: string) => join(workspace, "timeline.db");
  const rows = (db: DatabaseSync) => db.prepare("SELECT message FROM timeline_events WHERE run_id='target'").all();
  function initialize(workspace: string) {
    mkdirSync(workspace, { recursive: true });
    const db = new DatabaseSync(history(workspace));
    try {
      db.exec("CREATE TABLE timeline_events(run_id TEXT, message TEXT); INSERT INTO timeline_events VALUES ('target', 'original')");
    } finally { db.close(); }
  }
  try {
    initialize(root);
    for (let index = 0; index < 2; index++) {
      const directory = join(root, String(index));
      initialize(directory);
      builders.seed.mockImplementation((_size: unknown, use: (workspace: string, retain: () => void) => Promise<void>) =>
        use(directory, vi.fn()));
      builders.prepare.mockReturnValue({ stateRoot: join(directory, "target"), activeProfileId: "target" });
      builders.clone.mockImplementation((_profile: string, use: (workspace: string, retain: () => void,
        prepared: { stateRoot: string; activeProfileId: string }) => Promise<void>, observe?: unknown) => {
        return use(directory, vi.fn(), builders.prepare(directory, observe));
      });
      await withLogStore(mode, async store => {
        expect(store.workspace).toBe(directory);
        expect(store.workspace).not.toBe(root);
        expect(store.targets).toEqual({ stateRoot: join(directory, "target") });
        expect(Object.keys(store).toSorted())
          .toEqual(["profileId", "retainClone", ...(mode.kind === "seeded" ? ["seeded"] : []), "targets", "workspace"]);
        if (mode.kind === "seeded") {
          expect(builders.seed).toHaveBeenCalledWith(mode.size, expect.any(Function), { checkpoint: true, logPush: true });
          expect(builders.prepare).not.toHaveBeenCalled();
          expect(store.seeded).toBe(true);
        } else {
          expect(builders.clone).toHaveBeenCalledWith("development", expect.any(Function), undefined);
          expect(store.profileId).toBe("target");
          expect(builders.prepare).toHaveBeenNthCalledWith(index + 1, directory, undefined);
        }
        const copy = new DatabaseSync(history(store.workspace));
        try {
          expect(rows(copy)).toEqual([{ message: "original" }]);
          copy.exec("INSERT INTO timeline_events VALUES ('target', 'synthetic note')");
          expect(rows(copy)).toHaveLength(2);
        } finally { copy.close(); }
      });
      const source = new DatabaseSync(history(root), { readOnly: true });
      try { expect(rows(source)).toEqual([{ message: "original" }]); }
      finally { source.close(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
