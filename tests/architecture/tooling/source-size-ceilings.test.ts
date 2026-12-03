import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { z } from "zod";
import { developmentRatchetBase, DEVELOPMENT_REF, gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const ROOTS = ["src", "scripts", "tests"];
const BASELINE_PATH = "tests/architecture/tooling/helpers/source-size-ceilings.json";
const KINDS = ["files", "functions", "classes"] as const;
type Kind = typeof KINDS[number];
const UNITS = { files: "lines", functions: "lines", classes: "methods" };

const countMap = z.record(z.string(), z.number().int().positive());
const baselineSchema = z.strictObject({ files: countMap, functions: countMap, classes: countMap });
type Baseline = z.infer<typeof baselineSchema>;
type Measurements = Record<Kind, Map<string, number>>;

const FLAT_CATALOGS = new Map([
  ["src/models/failures/error-catalog.ts", "Keeps failure codes and operator-facing descriptions together."],
  ["src/backend/storage/sqlite/migrations.ts", "Keeps versioned migration statements and their ordering together."],
]);

const FIXTURE = readFileSync(new URL("./fixtures/source-size-ceilings/module.ts.txt", import.meta.url), "utf8");
const FILE = "src/example.ts";
const FROZEN = `${FILE}#owner.frozen`;
const REMEDY = "Move the new lines into a module with its own interface or delete lines; do not raise a ceiling.";

function emptyBaseline(): Baseline {
  return { files: {}, functions: {}, classes: {} };
}

function isSourceFile(path: string): boolean {
  return /\.tsx?$/u.test(path);
}

function budget(kind: Kind, key: string): number {
  if (kind === "functions") return 200;
  if (kind === "classes") return 35;
  if (FLAT_CATALOGS.has(key)) return 1500;
  if (key.startsWith("src/backend/app/composition/") ||
    (/^src\/dashboard\/(app|surfaces)\//u.test(key) && key.endsWith(".tsx"))) return 400;
  return 800;
}

type Method = ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration | ts.ConstructorDeclaration;

function isMethod(node: ts.Node): node is Method {
  return ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) || ts.isConstructorDeclaration(node);
}

function isCallableField(node: ts.Node): node is ts.PropertyDeclaration {
  if (!ts.isPropertyDeclaration(node)) return false;
  let value = node.initializer;
  while (value && (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) ||
    ts.isTypeAssertionExpression(value) || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value))) {
    value = value.expression;
  }
  return value !== undefined && (ts.isArrowFunction(value) || ts.isFunctionExpression(value));
}

function methodName(node: Method | ts.PropertyDeclaration, source: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  const prefix = ts.isGetAccessorDeclaration(node) ? "get " : ts.isSetAccessorDeclaration(node) ? "set " : "";
  const qualifier = node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword) ? "static " : "";
  return qualifier + prefix + node.name.getText(source);
}

function declarationName(
  node: ts.ClassLikeDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.FunctionDeclaration,
  parent: ts.Node,
  source: ts.SourceFile,
): string {
  if (node.name) return node.name.getText(source);
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
    return parent.name.getText(source);
  }
  return "<anonymous>";
}

function measureSizes(
  sources: Iterable<readonly [string, string]>,
  baseline = emptyBaseline(),
  parseSource = ts.createSourceFile,
): Measurements {
  const measured: Measurements = { files: new Map(), functions: new Map(), classes: new Map() };
  const frozenDeclarations = [...Object.keys(baseline.functions), ...Object.keys(baseline.classes)];
  for (const [path, text] of sources) {
    const lines = text.split("\n").length - Number(text.endsWith("\n") || text === "");
    measured.files.set(path, lines);
    const measureFunctions = !path.startsWith("tests/");
    // TypeScript can count line breaks that do not contribute to the file's physical line total.
    const canExceedFunctionBudget = measureFunctions && (lines > budget("functions", path) || /[\r\u2028\u2029]/u.test(text));
    const declarationPrefix = `${path}#`;
    if (!canExceedFunctionBudget && !/\bclass\b/u.test(text) && !text.includes("\\u") &&
      !frozenDeclarations.some(key => key.startsWith(declarationPrefix))) continue;
    const source = parseSource(path, text, ts.ScriptTarget.Latest, false);
    const labels = new Map<string, number>();
    let scope = "";
    let parent: ts.Node = source;

    function qualify(scope: string, name: string): string {
      const key = scope ? `${scope}.${name}` : `${path}#${name}`;
      const occurrence = (labels.get(key) ?? 0) + 1;
      labels.set(key, occurrence);
      return occurrence === 1 ? key : `${key}[${occurrence}]`;
    }

    function visit(node: ts.Node): void {
      const enclosingScope = scope;
      const enclosingNode = parent;
      if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        scope = qualify(scope, declarationName(node, parent, source));
        const methods = new Set(node.members.filter(member => isMethod(member) || isCallableField(member))
          .map(member => methodName(member, source)));
        measured.classes.set(scope, methods.size);
      } else if ((isMethod(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node)) && node.body) {
        const name = isMethod(node) ? methodName(node, source) : declarationName(node, parent, source);
        scope = qualify(scope, name);
        if (measureFunctions) {
          const first = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
          const last = source.getLineAndCharacterOfPosition(node.getEnd() - 1).line;
          measured.functions.set(scope, last - first + 1);
        }
      }
      parent = node;
      ts.forEachChild(node, visit);
      scope = enclosingScope;
      parent = enclosingNode;
    }
    visit(source);
  }
  return measured;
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
      if (value <= limit) {
        if (ceiling !== undefined) {
          violations.push(`${key}: measured ${value} ${units}, within the budget of ${limit} ${units}. Remove the baseline entry. ${REMEDY}`);
        }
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

function auditRatchet(head: Baseline, base: Baseline): string[] {
  const violations: string[] = [];
  for (const kind of KINDS) {
    const units = UNITS[kind];
    for (const [key, value] of Object.entries(head[kind])) {
      const previous = base[kind][key];
      if (previous !== undefined && value > previous) {
        violations.push(`${key}: baseline sets ${value} ${units}, above the development ceiling of ${previous} ${units}. ${REMEDY}`);
      }
    }
    const sum = (counts: Record<string, number>) => Object.values(counts).reduce((total, value) => total + value, 0);
    const headTotal = sum(head[kind]);
    const baseTotal = sum(base[kind]);
    if (headTotal > baseTotal) {
      violations.push(`${kind} baseline (${BASELINE_PATH}): total ${headTotal} ${units} exceeds the development ceiling of ${baseTotal} ${units}. ${REMEDY}`);
    }
  }
  return violations;
}

function git(args: string[], input?: string): Buffer {
  return execFileSync("git", args, { cwd: REPO_ROOT, input, maxBuffer: 128 * 1024 * 1024 });
}

function* sourceAt(commit: string, readGit: typeof git): Generator<[string, string]> {
  const entries = readGit(["ls-tree", "-rz", commit, "--", ...ROOTS]).toString("utf8").split("\0");
  const blobs = entries.flatMap(entry => {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    return entry.startsWith("100") && isSourceFile(path) ? [{ path, oid: entry.slice(12, tab) }] : [];
  });
  const data = readGit(["cat-file", "--batch"], blobs.map(({ oid }) => `${oid}\n`).join(""));
  let offset = 0;
  for (const { path, oid } of blobs) {
    const newline = data.indexOf(10, offset);
    const header = data.toString("utf8", offset, newline).match(/^(\S+) blob (\d+)$/u);
    const end = newline + 1 + Number(header?.[2]);
    if (header?.[1] !== oid || data[end] !== 10) throw new Error(`Cannot read ${path} from ${commit}`);
    yield [path, data.toString("utf8", newline + 1, end)];
    offset = end + 1;
  }
}

function developmentBaseline(readGit = git): Baseline {
  const commit = developmentRatchetBase(readGit);
  if (readGit(["ls-tree", "--name-only", commit, "--", BASELINE_PATH]).length > 0) {
    return baselineSchema.parse(JSON.parse(readGit(["show", `${commit}:${BASELINE_PATH}`]).toString("utf8")));
  }
  // The introducing branch starts with the actual offenders on development.
  return oversizedBaseline(measureSizes(sourceAt(commit, readGit)));
}

function auditTargetRatchet(
  baseline: Baseline,
  target = "development",
  readDevelopmentBaseline = developmentBaseline,
): string[] {
  return target === "development" ? auditRatchet(baseline, readDevelopmentBaseline()) : [];
}

function* checkoutSources(): Generator<[string, string]> {
  for (const path of gitVisibleFiles(ROOTS).filter(isSourceFile)) {
    yield [path, readFileSync(path, "utf8")];
  }
}

function fixture(lines: number, functionLines = 200, methods = 35): string {
  const source = FIXTURE.replace("// FUNCTION_BODY\n", "    // body\n".repeat(functionLines - 2))
    .replace("// CLASS_METHODS\n", Array.from({ length: methods - 4 }, (_, i) => `  method${i}() {}\n`).join(""))
    .replace("// FILE_PADDING\n", "");
  return source + "// padding\n".repeat(lines - source.split("\n").length + 1);
}

describe("source-size ceilings", () => {
  it("keeps the checkout within its budgets and checks ceilings for development", () => {
    const baseline = baselineSchema.parse(JSON.parse(readFileSync(BASELINE_PATH, "utf8")));
    const target = git(["config", "--local", "--default", "development", "--get", "relay.sizeCeilingsBase"])
      .toString("utf8").trim();
    const violations = [
      ...auditSizes(measureSizes(checkoutSources(), baseline), baseline),
      ...auditTargetRatchet(baseline, target),
    ];
    assert.deepEqual(violations, [], violations.join("\n"));
  });

  it("rejects a new 801-line file, 201-line function and 36-method class", () => {
    const measured = measureSizes([[FILE, fixture(801, 201, 36)]]);
    const violations = auditSizes(measured, emptyBaseline());
    for (const diagnostic of [
      `${FILE}: 801 lines exceeds the budget of 800 lines.`,
      `${FROZEN}: 201 lines exceeds the budget of 200 lines.`,
      `${FILE}#Counter: 36 methods exceeds the budget of 35 methods.`,
    ]) {
      assert.ok(violations.includes(`${diagnostic} ${REMEDY}`));
    }
  });

  it("admits the exact file, function and method budgets", () => {
    assert.deepEqual(auditSizes(measureSizes([[FILE, fixture(800, 197)]]), emptyBaseline()), []);
  });

  it.each([
    "handler = () => 0;",
    "#handler = function () { return 0; };",
    "static handler = (() => 0) satisfies () => number;",
  ])("counts a callable class field as a method (%s)", (field) => {
    const source = fixture(799, 197).replace("  method30() {}", `  data = 0;\n  method30() {} ${field}`);
    assert.deepEqual(auditSizes(measureSizes([[FILE, source]]), emptyBaseline()), [
      `${FILE}#Counter: 36 methods exceeds the budget of 35 methods. ${REMEDY}`,
    ]);
  });

  it("applies the file budgets for composition, views and the named catalogs", () => {
    const files = [
      { path: "src/backend/app/composition/example.ts", limit: 400 },
      { path: "src/dashboard/app/example.tsx", limit: 400 },
      { path: "src/dashboard/surfaces/example.tsx", limit: 400 },
      { path: "src/dashboard/app/example.ts", limit: 800 },
      { path: "tests/example.test.ts", limit: 800 },
      { path: "src/models/failures/error-catalog.ts", limit: 1500 },
      { path: "src/backend/storage/sqlite/migrations.ts", limit: 1500 },
    ];
    for (const { path, limit } of files) {
      const atLimit = "// padding\n".repeat(limit);
      assert.deepEqual(auditSizes(measureSizes([[path, atLimit]]), emptyBaseline()), []);
      assert.deepEqual(auditSizes(measureSizes([[path, atLimit + "// final line"]]), emptyBaseline()), [
        `${path}: ${limit + 1} lines exceeds the budget of ${limit} lines. ${REMEDY}`,
      ]);
    }
  });

  it("checks test file budgets with test callbacks exempt from the function budget", () => {
    const path = "tests/example.test.ts";
    const source = `it("example", () => {\n${"  // test setup\n".repeat(799)}});\n`;
    assert.deepEqual(auditSizes(measureSizes([[path, source]]), emptyBaseline()), [
      `${path}: 801 lines exceeds the budget of 800 lines. ${REMEDY}`,
    ]);
  });

  it("checks class budgets for classes declared inside test callbacks", () => {
    const path = "tests/example.test.ts";
    const methods = Array.from({ length: 36 }, (_, index) => `method${index}() {}`).join("\n");
    const source = `it("example", () => { class Counter {\n${methods}\n} });`;
    assert.deepEqual(auditSizes(measureSizes([[path, source]]), emptyBaseline()), [
      `${path}#<anonymous>.Counter: 36 methods exceeds the budget of 35 methods. ${REMEDY}`,
    ]);
  });

  it("parses only files that can affect a class or function ceiling", () => {
    const baseline = { ...emptyBaseline(), functions: { "src/shrunk.ts#shrunk": 201 } };
    const parsed: string[] = [];
    const measured = measureSizes([
      ["tests/dom.test.ts", 'const className = "example";'],
      ["tests/status.test.ts", 'const classification = "example";'],
      ["src/small.ts", "function small() {}"],
      ["src/counter.ts", "class Counter {}"],
      ["src/shrunk.ts", "function shrunk() {}"],
      ["src/cr-only.ts", `function oversized() {\r${"// body\r".repeat(199)}}`],
    ], baseline, (...args) => {
      parsed.push(args[0]);
      return ts.createSourceFile(...args);
    });
    assert.deepEqual(parsed, ["src/counter.ts", "src/shrunk.ts", "src/cr-only.ts"]);
    assert.equal(measured.files.size, 6);
    assert.deepEqual(auditSizes(measured, baseline), [
      `src/shrunk.ts#shrunk: measured 1 lines, within the budget of 200 lines. Remove the baseline entry. ${REMEDY}`,
      `src/cr-only.ts#oversized: 201 lines exceeds the budget of 200 lines. ${REMEDY}`,
    ]);
  });

  it("requires a frozen size to equal the entry and drops entries at the budget", () => {
    const baseline = { ...emptyBaseline(), files: { [FILE]: 802 } };
    const audit = (lines: number) => auditSizes(measureSizes([[FILE, fixture(lines, 2)]]), baseline);
    assert.deepEqual(audit(802), []);
    assert.deepEqual(audit(803), [`${FILE}: measured 803 lines, frozen ceiling 802 lines. ${REMEDY}`]);
    assert.deepEqual(audit(801), [
      `${FILE}: measured 801 lines, frozen ceiling 802 lines. Lower the baseline entry to 801. ${REMEDY}`,
    ]);
    assert.deepEqual(audit(800), [
      `${FILE}: measured 800 lines, within the budget of 800 lines. Remove the baseline entry. ${REMEDY}`,
    ]);
    const lowered = { ...baseline, files: { [FILE]: 801 } };
    assert.deepEqual(auditSizes(measureSizes([[FILE, fixture(801, 2)]]), lowered), []);
  });

  it("blocks a raised entry even when another entry shrinks enough to offset it", () => {
    const base = { ...emptyBaseline(), files: { [FILE]: 810, "src/other.ts": 820 } };
    const head = { ...base, files: { [FILE]: 811, "src/other.ts": 819 } };
    assert.deepEqual(auditRatchet(head, base), [
      `${FILE}: baseline sets 811 lines, above the development ceiling of 810 lines. ${REMEDY}`,
    ]);
  });

  it("enforces development ceilings for task pushes and development PRs", () => {
    const base = { ...emptyBaseline(), files: { [FILE]: 801 } };
    const head = { ...emptyBaseline(), files: { [FILE]: 802 } };
    for (const target of [undefined, "development"]) {
      assert.deepEqual(auditTargetRatchet(head, target, () => base), [
        `${FILE}: baseline sets 802 lines, above the development ceiling of 801 lines. ${REMEDY}`,
        `files baseline (${BASELINE_PATH}): total 802 lines exceeds the development ceiling of 801 lines. ${REMEDY}`,
      ]);
    }
  });

  it("uses shared history for task branches and the first parent for development", () => {
    const cwd = mkdtempSync(join(tmpdir(), "relay-size-ceilings-"));
    const readGit: typeof git = (args, input) => execFileSync("git", args, { cwd, input });
    const baselinePath = join(cwd, BASELINE_PATH);
    const commit = (baseline: Baseline) => {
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
      commit(base);
      commit(lowered);
      readGit(["update-ref", DEVELOPMENT_REF, "HEAD"]);
      readGit(["switch", "-q", "-c", "task", "HEAD^1"]);
      commit(task);
      assert.deepEqual(auditRatchet(task, lowered), [
        `src/other.ts: baseline sets 820 lines, above the development ceiling of 818 lines. ${REMEDY}`,
        `files baseline (${BASELINE_PATH}): total 1629 lines exceeds the development ceiling of 1628 lines. ${REMEDY}`,
      ]);
      assert.deepEqual(auditRatchet(task, developmentBaseline(readGit)), []);
      commit(raised);
      assert.deepEqual(auditRatchet(raised, developmentBaseline(readGit)), [
        `${FILE}: baseline sets 811 lines, above the development ceiling of 810 lines. ${REMEDY}`,
        `files baseline (${BASELINE_PATH}): total 1631 lines exceeds the development ceiling of 1630 lines. ${REMEDY}`,
      ]);

      readGit(["switch", "-q", "development"]);
      commit(developmentRaise);
      readGit(["update-ref", DEVELOPMENT_REF, "HEAD"]);
      assert.deepEqual(auditRatchet(developmentRaise, developmentBaseline(readGit)), [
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
    const original = measureSizes([[FILE, fixture(800, 201)]]);
    const moved = measureSizes([["src/moved.ts", fixture(800, 201)]]);
    const base = oversizedBaseline(original);
    const head = oversizedBaseline(moved);
    assert.deepEqual(auditSizes(moved, head), []);
    assert.deepEqual(auditRatchet(head, base), []);

    const grown = oversizedBaseline(measureSizes([["src/moved.ts", fixture(800, 202)]]));
    assert.deepEqual(auditRatchet(grown, base), [
      `functions baseline (tests/architecture/tooling/helpers/source-size-ceilings.json): total 407 lines exceeds the development ceiling of 405 lines. ${REMEDY}`,
    ]);
  });
});
