import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { prepareBenchProfile } from "../../../scripts/bench/profile-clone.js";
import { upgradeStages, withLogCopy } from "../../../scripts/bench/speed-profile-store.js";
import { rehearsalControlFiles } from "../../../scripts/verify/prelogin-rehearsal.js";

vi.mock("../../../scripts/bench/profile-clone.js", async importOriginal => ({
  ...await importOriginal<typeof import("../../../scripts/bench/profile-clone.js")>(),
  prepareBenchProfile: vi.fn(),
  refuseBenchKeychainWrites: vi.fn(),
}));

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

it.each(["relay-bench-seeded-", "relay-bench-run-"])("isolates each log push and preserves target history in %s", async prefix => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const history = (workspace: string) => join(workspace, ".tracker", "data", "profiles", "target", "timeline.db");
  const rows = (db: DatabaseSync) => db.prepare("SELECT message FROM timeline_events WHERE run_id='target'").all();
  try {
    for (const file of rehearsalControlFiles) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), JSON.stringify({ workspace: root }));
    }
    if (prefix === "relay-bench-seeded-") writeFileSync(join(root, ".relay-preview-store"), "bench-seeded");
    mkdirSync(dirname(history(root)), { recursive: true });
    const initial = new DatabaseSync(history(root));
    try {
      initial.exec("CREATE TABLE timeline_events(run_id TEXT, message TEXT); INSERT INTO timeline_events VALUES ('target', 'original')");
    } finally { initial.close(); }
    for (let index = 0; index < 2; index++) {
      vi.mocked(prepareBenchProfile).mockClear();
      await withLogCopy(root, async workspace => {
        expect(workspace).not.toBe(root);
        expect(prepareBenchProfile).toHaveBeenCalledExactlyOnceWith(workspace);
        const copy = new DatabaseSync(history(workspace));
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
