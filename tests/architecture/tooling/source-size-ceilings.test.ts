import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { z } from "zod";
import { DEVELOPMENT_REF, gitVisibleFiles } from "../support/helpers/guard-files.js";
import { auditRatchet, developmentRatchetTarget, git, readDevelopmentBaseline, trackedTypeScriptSourcesAt } from "./helpers/development-ratchet.js";
import { FUNCTION_LINE_BUDGET, measureSizes, type Measurements } from "./helpers/source-size-measurement.js";

const ROOTS = ["src", "scripts", "tests", "electron"];
const BASELINE_PATH = "tests/architecture/tooling/helpers/source-size-ceilings.json";
const KINDS = ["files", "functions", "classes"] as const;
type Kind = typeof KINDS[number];
const UNITS = { files: "lines", functions: "lines", classes: "methods" };

const countMap = z.record(z.string(), z.number().int().positive());
const ROLE_BUDGET_VERSION = 1;
const baselineSchema = z.strictObject({
  roleBudgetVersion: z.literal(ROLE_BUDGET_VERSION), files: countMap, functions: countMap, classes: countMap,
});
const developmentBaselineSchema = baselineSchema.partial({ roleBudgetVersion: true });
type Baseline = z.infer<typeof baselineSchema>;

const FILE_BUDGETS: readonly (readonly [RegExp, number])[] = [
  [/^(?:src\/models\/failures\/error-catalog|src\/backend\/storage\/sqlite\/migrations)\.ts$/u, 1500],
  [/\.integration\.test\.tsx?$/u, 600],
  [/\.test\.tsx?$/u, 400],
  [/^tests\/(?:.*\/)?fixtures\//u, 300],
  [/^tests\//u, 300],
  [/^src\/backend\/transports\//u, 250],
  [/^src\/(?:backend\/app\/composition\/|cli\.ts$)/u, 250],
  [/^src\/backend\/(?:storage|runs\/queries)\//u, 300],
  [/^src\/backend\//u, 400],
  [/^src\/workflow-kit\//u, 400],
  [/^src\/workflows\//u, 300],
  [/^src\/models\//u, 200],
  [/^src\/rules\//u, 200],
  [/^src\/dashboard\/(?:app|surfaces)\/.*\.tsx$/u, 250],
  [/^src\/dashboard\/.*\.tsx$/u, 200],
  [/^src\/dashboard\/.*\.ts$/u, 200],
  [/^(?:scripts|electron)\//u, 300],
];

const FIXTURE = readFileSync(new URL("./fixtures/source-size-ceilings/module.ts.txt", import.meta.url), "utf8");
const FILE = "src/backend/example.ts";
const FROZEN = `${FILE}#owner.frozen`;
const REMEDY = "Move the new lines into a module with its own interface or delete lines; do not raise a ceiling.";

function emptyBaseline(): Baseline {
  return { roleBudgetVersion: ROLE_BUDGET_VERSION, files: {}, functions: {}, classes: {} };
}

function isSourceFile(path: string): boolean {
  return /\.tsx?$/u.test(path);
}

function budget(kind: Kind, key: string): number {
  if (kind === "functions") return FUNCTION_LINE_BUDGET;
  if (kind === "classes") return 15;
  const row = FILE_BUDGETS.find(([pattern]) => pattern.test(key));
  if (row === undefined) throw new Error(`No source-size role matches ${key}`);
  return row[1];
}

function oversizedBaseline(measured: Measurements): Baseline {
  const baseline = emptyBaseline();
  for (const kind of KINDS) {
    baseline[kind] = Object.fromEntries([...measured[kind]].filter(([key, value]) => value > budget(kind, key)));
  }
  return baseline;
}

function auditSizes(measured: Measurements, baseline: Baseline): string[] {
  const violations: string[] = [];
  for (const kind of KINDS) {
    const units = UNITS[kind];
    for (const [key, value] of measured[kind]) {
      const ceiling = baseline[kind][key];
      const limit = budget(kind, key);
      if (value <= limit && ceiling === undefined) continue;
      if (value <= limit) {
        violations.push(`${key}: measured ${value} ${units}, within the budget of ${limit} ${units}. Remove the baseline entry. ${REMEDY}`);
      } else if (ceiling === undefined) {
        violations.push(`${key}: ${value} ${units} exceeds the budget of ${limit} ${units}. ${REMEDY}`);
      } else if (value !== ceiling) {
        const lower = value < ceiling ? ` Lower the baseline entry to ${value}.` : "";
        violations.push(`${key}: measured ${value} ${units}, frozen ceiling ${ceiling} ${units}.${lower} ${REMEDY}`);
      }
    }
    for (const [key, ceiling] of Object.entries(baseline[kind])) {
      if (!measured[kind].has(key)) {
        violations.push(`${key}: no item measured, frozen ceiling ${ceiling} ${units}. Remove the baseline entry. ${REMEDY}`);
      }
    }
  }
  return violations;
}

function auditSizeRatchet(head: Baseline, base: Pick<Baseline, Kind>, measured?: Baseline): string[] {
  return KINDS.flatMap(kind => {
    const units = UNITS[kind];
    const frozen = base[kind];
    const migration = kind === "functions" ? undefined : measured?.[kind];
    const violations = auditRatchet(head[kind], { ...migration, ...frozen }, {
      entry: (key, value, previous) => `${key}: baseline sets ${value} ${units}, above the development ceiling of ${previous} ${units}. ${REMEDY}`,
      total: (headTotal, baseTotal) => `${kind} baseline (${BASELINE_PATH}): total ${headTotal} ${units} exceeds the development ceiling of ${baseTotal} ${units}. ${REMEDY}`,
    });
    if (!migration) return violations;
    for (const [key, value] of Object.entries(head[kind])) {
      if (frozen[key] === undefined && migration[key] !== value) {
        violations.push(`${key}: only the size measured on development can be frozen in the role-budget transition. ${REMEDY}`);
      }
    }
    return violations;
  });
}

function auditDevelopmentRatchet(head: Baseline, readGit = git): string[] {
  const measure = (commit: string) => oversizedBaseline(measureSizes(trackedTypeScriptSourcesAt(commit, ROOTS, readGit)));
  return readDevelopmentBaseline(BASELINE_PATH, (source, commit) => {
    const base = developmentBaselineSchema.parse(JSON.parse(source));
    return auditSizeRatchet(head, base, base.roleBudgetVersion === undefined ? measure(commit) : undefined);
  }, commit => auditSizeRatchet(head, measure(commit)), readGit);
}

function auditTargetRatchet(
  baseline: Baseline,
  target = "development",
  audit = auditDevelopmentRatchet,
): string[] {
  return target === "development" ? audit(baseline) : [];
}

function* checkoutSources(): Generator<[string, string]> {
  for (const path of gitVisibleFiles(ROOTS).filter(isSourceFile)) {
    yield [path, readFileSync(path, "utf8")];
  }
}

function fixture(lines: number, functionLines = 200, methods = 15): string {
  const source = FIXTURE.replace("// FUNCTION_BODY\n", "    // body\n".repeat(functionLines - 2))
    .replace("// CLASS_METHODS\n", Array.from({ length: methods - 4 }, (_, i) => `  method${i}() {}\n`).join(""))
    .replace("// FILE_PADDING\n", "");
  return source + "// padding\n".repeat(lines - source.split("\n").length + 1);
}

describe("source-size ceilings", () => {
  it("keeps the checkout within its budgets and checks ceilings for development", () => {
    const baseline = baselineSchema.parse(JSON.parse(readFileSync(BASELINE_PATH, "utf8")));
    const target = developmentRatchetTarget();
    const violations = [
      ...auditSizes(measureSizes(checkoutSources(), baseline), baseline),
      ...auditTargetRatchet(baseline, target),
    ];
    assert.deepEqual(violations, [], violations.join("\n"));
  });

  it("rejects a 201-line function and a 16-method class", () => {
    const measured = measureSizes([[FILE, fixture(400, 201, 16)]]);
    const violations = auditSizes(measured, emptyBaseline());
    assert.ok(violations.includes(`${FROZEN}: 201 lines exceeds the budget of 200 lines. ${REMEDY}`));
    assert.ok(violations.includes(`${FILE}#Counter: 16 methods exceeds the budget of 15 methods. ${REMEDY}`));
  });

  it("admits the exact file, function and method budgets", () => {
    assert.deepEqual(auditSizes(measureSizes([[FILE, fixture(400, 197, 15)]]), emptyBaseline()), []);
  });

  it.each([
    "handler = () => 0;",
    "#handler = function () { return 0; };",
    "static handler = (() => 0) satisfies () => number;",
  ])("counts a callable class field as a method (%s)", (field) => {
    const source = fixture(399, 197, 15).replace("  method10() {}", `  data = 0;\n  method10() {} ${field}`);
    assert.deepEqual(auditSizes(measureSizes([[FILE, source]]), emptyBaseline()), [
      `${FILE}#Counter: 16 methods exceeds the budget of 15 methods. ${REMEDY}`,
    ]);
  });

  it.each([
    ["src/models/failures/error-catalog.ts", 1500],
    ["src/backend/storage/sqlite/migrations.ts", 1500],
    ["tests/fixtures/example.integration.test.tsx", 600],
    ["tests/fixtures/example.test.ts", 400],
    ["tests/architecture/example.test.ts", 400],
    ["tests/example/fixtures/data.ts", 300],
    ["tests/support/example.ts", 300],
    ["src/backend/transports/example.ts", 250],
    ["src/backend/app/composition/example.ts", 250],
    ["src/cli.ts", 250],
    ["src/backend/storage/example.ts", 300],
    ["src/backend/runs/queries/example.ts", 300],
    [FILE, 400],
    ["src/workflow-kit/example.ts", 400],
    ["src/workflows/example.ts", 300],
    ["src/models/example.ts", 200],
    ["src/rules/example.ts", 200],
    ["src/dashboard/app/example.tsx", 250],
    ["src/dashboard/surfaces/example.tsx", 250],
    ["src/dashboard/ds/example.tsx", 200],
    ["src/dashboard/app/example.ts", 200],
    ["scripts/example.ts", 300],
    ["electron/example.ts", 300],
  ] as const)("enforces the %s file budget of %i lines", (path, limit) => {
    const atLimit = "// padding\n".repeat(limit);
    assert.deepEqual(auditSizes(measureSizes([[path, atLimit]]), emptyBaseline()), []);
    assert.deepEqual(auditSizes(measureSizes([[path, atLimit + "// final line"]]), emptyBaseline()), [
      `${path}: ${limit + 1} lines exceeds the budget of ${limit} lines. ${REMEDY}`,
    ]);
  });

  it("reports a file with no assigned role", () => {
    const measured = measureSizes([["src/unclassified.ts", "export {};"]]);
    assert.throws(() => auditSizes(measured, emptyBaseline()), /No source-size role matches src\/unclassified\.ts/u);
  });

  it("checks test file budgets with test callbacks exempt from the function budget", () => {
    const path = "tests/example.test.ts";
    const source = `it("example", () => {\n${"  // test setup\n".repeat(399)}});\n`;
    assert.deepEqual(auditSizes(measureSizes([[path, source]]), emptyBaseline()), [
      `${path}: 401 lines exceeds the budget of 400 lines. ${REMEDY}`,
    ]);
  });

  it("checks class budgets for classes declared inside test callbacks", () => {
    const path = "tests/example.test.ts";
    const methods = Array.from({ length: 16 }, (_, index) => `method${index}() {}`).join("\n");
    const source = `it("example", () => { class Counter {\n${methods}\n} });`;
    assert.deepEqual(auditSizes(measureSizes([[path, source]]), emptyBaseline()), [
      `${path}#<anonymous>.Counter: 16 methods exceeds the budget of 15 methods. ${REMEDY}`,
    ]);
  });

  it("parses only files that can affect a class or function ceiling", () => {
    const baseline = { ...emptyBaseline(), functions: { "src/backend/shrunk.ts#shrunk": 201 } };
    const parsed: string[] = [];
    const measured = measureSizes([
      ["tests/dom.test.ts", 'const className = "example";'],
      ["tests/status.test.ts", 'const classification = "example";'],
      ["src/backend/small.ts", "function small() {}"],
      ["src/backend/counter.ts", "class Counter {}"],
      ["src/backend/shrunk.ts", "function shrunk() {}"],
      ["src/backend/cr-only.ts", `function oversized() {\r${"// body\r".repeat(199)}}`],
    ], baseline, (...args) => {
      parsed.push(args[0]);
      return ts.createSourceFile(...args);
    });
    assert.deepEqual(parsed, ["src/backend/counter.ts", "src/backend/shrunk.ts", "src/backend/cr-only.ts"]);
    assert.equal(measured.files.size, 6);
    assert.deepEqual(auditSizes(measured, baseline), [
      `src/backend/shrunk.ts#shrunk: measured 1 lines, within the budget of 200 lines. Remove the baseline entry. ${REMEDY}`,
      `src/backend/cr-only.ts#oversized: 201 lines exceeds the budget of 200 lines. ${REMEDY}`,
    ]);
  });

  it("requires a frozen size to equal the entry and drops entries at the budget", () => {
    const baseline = { ...emptyBaseline(), files: { [FILE]: 402 } };
    const audit = (lines: number) => auditSizes(measureSizes([[FILE, fixture(lines, 2)]]), baseline);
    assert.deepEqual(audit(402), []);
    assert.deepEqual(audit(403), [`${FILE}: measured 403 lines, frozen ceiling 402 lines. ${REMEDY}`]);
    assert.deepEqual(audit(401), [
      `${FILE}: measured 401 lines, frozen ceiling 402 lines. Lower the baseline entry to 401. ${REMEDY}`,
    ]);
    assert.deepEqual(audit(400), [
      `${FILE}: measured 400 lines, within the budget of 400 lines. Remove the baseline entry. ${REMEDY}`,
    ]);
    const lowered = { ...baseline, files: { [FILE]: 401 } };
    assert.deepEqual(auditSizes(measureSizes([[FILE, fixture(401, 2)]]), lowered), []);
  });

  it("blocks a raised entry even when another entry shrinks enough to offset it", () => {
    const base = { ...emptyBaseline(), files: { [FILE]: 810, "src/other.ts": 820 } };
    const head = { ...base, files: { [FILE]: 811, "src/other.ts": 819 } };
    assert.deepEqual(auditSizeRatchet(head, base), [
      `${FILE}: baseline sets 811 lines, above the development ceiling of 810 lines. ${REMEDY}`,
    ]);
  });

  it("admits measured file and class freezes only during the role-budget transition", () => {
    const base = { ...emptyBaseline(), files: { [FILE]: 800 } };
    const added = "src/backend/new-budget.ts";
    const measured = { ...base, files: { [FILE]: 801, [added]: 401 }, classes: { [`${added}#Counter`]: 16 } };
    const head = { ...measured, files: { ...measured.files, [FILE]: 800 } };
    assert.deepEqual(auditSizeRatchet(head, base, measured), []);
    assert.deepEqual(auditSizeRatchet(head, base), [
      `files baseline (${BASELINE_PATH}): total 1201 lines exceeds the development ceiling of 800 lines. ${REMEDY}`,
      `classes baseline (${BASELINE_PATH}): total 16 methods exceeds the development ceiling of 0 methods. ${REMEDY}`,
    ]);
    assert.deepEqual(auditSizeRatchet(measured, base, measured), [
      `${FILE}: baseline sets 801 lines, above the development ceiling of 800 lines. ${REMEDY}`,
      `files baseline (${BASELINE_PATH}): total 1202 lines exceeds the development ceiling of 1201 lines. ${REMEDY}`,
    ]);
    assert.deepEqual(auditSizeRatchet({ ...head, files: { [added]: 402 } }, base, measured), [
      `${added}: baseline sets 402 lines, above the development ceiling of 401 lines. ${REMEDY}`,
      `${added}: only the size measured on development can be frozen in the role-budget transition. ${REMEDY}`,
    ]);
  });

  it("enforces development ceilings for task pushes and development PRs", () => {
    const base = { ...emptyBaseline(), files: { [FILE]: 801 } };
    const head = { ...emptyBaseline(), files: { [FILE]: 802 } };
    for (const target of [undefined, "development"]) {
      assert.deepEqual(auditTargetRatchet(head, target, candidate => auditSizeRatchet(candidate, base)), [
        `${FILE}: baseline sets 802 lines, above the development ceiling of 801 lines. ${REMEDY}`,
        `files baseline (${BASELINE_PATH}): total 802 lines exceeds the development ceiling of 801 lines. ${REMEDY}`,
      ]);
    }
  });

  it("uses shared history for task branches and the first parent for development", () => {
    const cwd = mkdtempSync(join(tmpdir(), "relay-size-ceilings-"));
    const readGit: typeof git = (args, input) => execFileSync("git", args, { cwd, input });
    const baselinePath = join(cwd, BASELINE_PATH);
    const commit = (baseline: z.infer<typeof developmentBaselineSchema>) => {
      writeFileSync(baselinePath, JSON.stringify(baseline));
      readGit(["add", BASELINE_PATH]);
      readGit(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", "commit", "-qm", "Set size ceilings"]);
    };
    const base = { ...emptyBaseline(), files: { [FILE]: 810, "src/other.ts": 820 } };
    const lowered = { ...base, files: { ...base.files, "src/other.ts": 818 } };
    const task = { ...base, files: { ...base.files, [FILE]: 809 } };
    const raised = { ...base, files: { ...base.files, [FILE]: 811 } };
    const developmentRaise = { ...lowered, files: { ...lowered.files, [FILE]: 811 } };
    try {
      readGit(["init", "-q", "-b", "development"]);
      mkdirSync(dirname(baselinePath), { recursive: true });
      const added = "src/backend/new-budget.ts";
      mkdirSync(join(cwd, dirname(added)), { recursive: true });
      writeFileSync(join(cwd, added), fixture(401, 2, 16));
      readGit(["add", added]);
      commit({ files: base.files, functions: {}, classes: {} });
      const migrated = { ...base, files: { ...base.files, [added]: 401 }, classes: { [`${added}#Counter`]: 16 } };
      commit(migrated);
      assert.deepEqual(auditDevelopmentRatchet(migrated, readGit), []);
      commit(base);
      commit(lowered);
      assert.deepEqual(auditDevelopmentRatchet(migrated, readGit), [
        `files baseline (${BASELINE_PATH}): total 2031 lines exceeds the development ceiling of 1630 lines. ${REMEDY}`,
        `classes baseline (${BASELINE_PATH}): total 16 methods exceeds the development ceiling of 0 methods. ${REMEDY}`,
      ]);
      readGit(["update-ref", DEVELOPMENT_REF, "HEAD"]);
      readGit(["switch", "-q", "-c", "task", "HEAD^1"]);
      commit(task);
      assert.deepEqual(auditSizeRatchet(task, lowered), [
        `src/other.ts: baseline sets 820 lines, above the development ceiling of 818 lines. ${REMEDY}`,
        `files baseline (${BASELINE_PATH}): total 1629 lines exceeds the development ceiling of 1628 lines. ${REMEDY}`,
      ]);
      assert.deepEqual(auditDevelopmentRatchet(task, readGit), []);
      commit(raised);
      assert.deepEqual(auditDevelopmentRatchet(raised, readGit), [
        `${FILE}: baseline sets 811 lines, above the development ceiling of 810 lines. ${REMEDY}`,
        `files baseline (${BASELINE_PATH}): total 1631 lines exceeds the development ceiling of 1630 lines. ${REMEDY}`,
      ]);

      readGit(["switch", "-q", "development"]);
      commit(developmentRaise);
      readGit(["update-ref", DEVELOPMENT_REF, "HEAD"]);
      assert.deepEqual(auditDevelopmentRatchet(developmentRaise, readGit), [
        `${FILE}: baseline sets 811 lines, above the development ceiling of 810 lines. ${REMEDY}`,
        `files baseline (${BASELINE_PATH}): total 1629 lines exceeds the development ceiling of 1628 lines. ${REMEDY}`,
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each(["staging", "main"])("keeps checkout budgets without importing development ceilings on %s", (target) => {
    const baseline = { ...emptyBaseline(), files: { [FILE]: 802 } };
    assert.deepEqual(auditTargetRatchet(baseline, target, () => assert.fail("Release runs must not read development")), []);
    assert.deepEqual(auditSizes(measureSizes([[FILE, fixture(803, 197)]]), baseline), [
      `${FILE}: measured 803 lines, frozen ceiling 802 lines. ${REMEDY}`,
    ]);
  });

  it("lets a frozen function move at the same size and rejects a higher map total", () => {
    const original = measureSizes([[FILE, fixture(400, 201)]]);
    const moved = measureSizes([["src/backend/moved.ts", fixture(400, 201)]]);
    const base = oversizedBaseline(original);
    const head = oversizedBaseline(moved);
    assert.deepEqual(auditSizes(moved, head), []);
    assert.deepEqual(auditSizeRatchet(head, base), []);

    const grown = oversizedBaseline(measureSizes([["src/backend/moved.ts", fixture(400, 202)]]));
    assert.deepEqual(auditSizeRatchet(grown, base), [
      `functions baseline (tests/architecture/tooling/helpers/source-size-ceilings.json): total 407 lines exceeds the development ceiling of 405 lines. ${REMEDY}`,
    ]);
  });
});
