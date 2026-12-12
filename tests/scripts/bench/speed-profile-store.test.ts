import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { upgradeStages, withLogCopy } from "../../../scripts/bench/speed-profile-store.js";
import { rehearsalControlFiles } from "../../../scripts/verify/prelogin-rehearsal.js";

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

it("gives each log push a separate writable history and leaves the original unchanged", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "relay-bench-seeded-"));
  const history = (workspace: string) => join(workspace, ".tracker", "history");
  try {
    for (const file of rehearsalControlFiles) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), JSON.stringify({ workspace: root }));
    }
    writeFileSync(join(root, ".relay-preview-store"), "bench-seeded");
    writeFileSync(history(root), "original");
    for (let index = 0; index < 2; index++) {
      await withLogCopy(root, async workspace => {
        expect(readFileSync(history(workspace), "utf8")).toBe("original");
        appendFileSync(history(workspace), "synthetic note");
        expect(readFileSync(history(root), "utf8")).toBe("original");
      });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
