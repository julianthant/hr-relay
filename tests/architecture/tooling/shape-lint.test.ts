import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "vitest";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { developmentRatchetTarget, readDevelopmentBaseline } from "./helpers/development-ratchet.js";
import {
  auditShapeBaseline,
  auditShapeRatchet,
  measureDevelopmentShape,
  parseShapeBaseline,
  runShapeLint,
  SHAPE_LINT_CONFIG,
} from "./helpers/shape-lint.js";

const BASELINE_PATH = "tests/architecture/tooling/helpers/shape-baseline.json";
const RULE = "import/no-default-export";
const FILE = "src/example.ts";
const MOVED = "src/moved.ts";

describe("shape lint", () => {
  it("matches the checkout to its frozen counts and checks development ceilings", () => {
    const baseline = parseShapeBaseline(readFileSync(join(REPO_ROOT, BASELINE_PATH), "utf8"));
    const violations = auditShapeBaseline(runShapeLint(REPO_ROOT), baseline);
    if (developmentRatchetTarget() === "development") {
      const base = readDevelopmentBaseline(BASELINE_PATH, parseShapeBaseline, measureDevelopmentShape);
      violations.push(...auditShapeRatchet(baseline, base, BASELINE_PATH));
    }
    assert.deepEqual(violations, [], violations.join("\n"));
  });

  it("reports each enabled rule through the pinned Oxlint config", () => {
    const root = mkdtempSync(join(tmpdir(), "relay-shape-lint-"));
    const fixtures = {
      "src/default-export.ts": "export default 1;",
      "scripts/BadName.ts": "export const goodName = 1;",
      "tests/focused.test.ts": `import { it } from "vitest"; it.only("focused", () => {});`,
      "tests/duplicate.test.ts": `import { it } from "vitest"; it("same", () => {}); it("same", () => {});`,
      "tests/perf/frontend/vite.config.ts": "export default {};",
      "tests/support/helpers/dashboard/smoke/gallery-teardown.ts": "export default () => {};",
      "electron/clean.ts": "export const clean = true;",
      "fast-duo/BadName.ts": "export default 1;",
    };
    try {
      copyFileSync(join(REPO_ROOT, SHAPE_LINT_CONFIG), join(root, SHAPE_LINT_CONFIG));
      for (const [file, source] of Object.entries(fixtures)) {
        const path = join(root, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, source);
      }
      assert.deepEqual(auditShapeBaseline(runShapeLint(root), {}), [
        "import/no-default-export: src/default-export.ts has no baseline entry (found 1).",
        "unicorn/filename-case: scripts/BadName.ts has no baseline entry (found 1).",
        "vitest/no-focused-tests: tests/focused.test.ts has no baseline entry (found 1).",
        "vitest/no-identical-title: tests/duplicate.test.ts has no baseline entry (found 1).",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires every frozen count to match and tells the author how to fix stale entries", () => {
    const baseline = { [RULE]: { [FILE]: 2 } };
    assert.deepEqual(auditShapeBaseline({ [RULE]: { [FILE]: 3 } }, baseline), [
      `${RULE}: ${FILE} count 3 exceeds its frozen count of 2.`,
    ]);
    assert.deepEqual(auditShapeBaseline({ [RULE]: { [FILE]: 1 } }, baseline), [
      `${RULE}: ${FILE} count 1 is below its frozen count of 2. Lower the baseline entry to 1.`,
    ]);
    assert.deepEqual(auditShapeBaseline({}, baseline), [
      `${RULE}: ${FILE} has no violations. Remove the baseline entry.`,
    ]);
    assert.deepEqual(auditShapeBaseline(baseline, baseline), []);
  });

  it("rejects an entry increase offset by another file shrinking", () => {
    const base = { [RULE]: { [FILE]: 2, [MOVED]: 2 } };
    const head = { [RULE]: { [FILE]: 3, [MOVED]: 1 } };
    assert.deepEqual(auditShapeRatchet(head, base, BASELINE_PATH), [
      `${RULE}: ${FILE} sets a baseline count of 3, above the development count of 2.`,
    ]);
  });

  it("permits lowering and equal-total moves but refuses a higher total for a rule", () => {
    const base = { [RULE]: { [FILE]: 2 }, "vitest/no-focused-tests": { [FILE]: 1 } };
    assert.deepEqual(auditShapeRatchet({ [RULE]: { [FILE]: 1 } }, base, BASELINE_PATH), []);
    assert.deepEqual(auditShapeRatchet({ [RULE]: { [MOVED]: 2 } }, base, BASELINE_PATH), []);
    assert.deepEqual(auditShapeRatchet({ [RULE]: { [MOVED]: 3 } }, base, BASELINE_PATH), [
      `${RULE} baseline (${BASELINE_PATH}): total 3 exceeds the development total of 2.`,
    ]);
    assert.deepEqual(auditShapeRatchet({ "unicorn/filename-case": { [MOVED]: 1 } }, base, BASELINE_PATH), [
      `unicorn/filename-case baseline (${BASELINE_PATH}): total 1 exceeds the development total of 0.`,
    ]);
  });
});
