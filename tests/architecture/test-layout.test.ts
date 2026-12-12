import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { describe, it } from "vitest";
import ts from "typescript";
import { gitVisibleFiles, REPO_ROOT } from "./support/helpers/guard-files.js";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".css", ".html", ".sh"]);
const MAPPING_EXCEPTIONS = /^tests\/(?:architecture|mocks|perf|types|support)\//u;
const TEST_SUFFIX = /(?:^|\/)(?:test|spec)\.[^/]+$|[._-](?:tests?|spec)(?:-d)?\.[^/]+$/u;
const TEST_PREFIX = /(?:^|\/)(?:test|spec)[_-][^/]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/u;
const HELPER_ROOT = /^tests\/(?:support\/(?:helpers|fixtures)|architecture\/(?:[^/]+\/)*(?:helpers|fixtures))\//u;

function sourceStem(path: string): string {
  return path.replace(/^src\//u, "").slice(0, -extname(path).length);
}

function matchesModule(stem: string, module: string): boolean {
  return stem === module || (stem.startsWith(`${module}.`)
    && /^[\w-]+(?:\.[\w-]+)*$/u.test(stem.slice(module.length + 1)));
}

function declaresTests(path: string, content: string): boolean {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
  const bindings = new Set<string>();
  const namespaces = new Set<string>();
  const registrations = new Set(["it", "test", "describe", "suite"]);
  function isRegistration(element: ts.ImportSpecifier): boolean {
    return !element.isTypeOnly && registrations.has((element.propertyName ?? element.name).text);
  }
  function recordImport(statement: ts.Statement): void {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)
      || !["vitest", "node:test", "@playwright/test"].includes(statement.moduleSpecifier.text) || statement.importClause?.isTypeOnly) return;
    if (statement.importClause) recordBindings(statement.importClause, statement.moduleSpecifier.text);
  }
  function recordBindings(clause: ts.ImportClause, moduleName: string): void {
    if (moduleName === "node:test" && clause.name) bindings.add(clause.name.text);
    if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) namespaces.add(clause.namedBindings.name.text);
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements.filter(isRegistration)) bindings.add(element.name.text);
    }
  }
  source.statements.forEach(recordImport);
  let declared = false;
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      let expression = node.expression;
      let member: string | undefined;
      while (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)
        || ts.isCallExpression(expression)) {
        if (ts.isPropertyAccessExpression(expression)) member = expression.name.text;
        if (ts.isElementAccessExpression(expression) && expression.argumentExpression
          && ts.isStringLiteralLike(expression.argumentExpression)) member = expression.argumentExpression.text;
        expression = expression.expression;
      }
      if (ts.isIdentifier(expression) && (bindings.has(expression.text)
        || (namespaces.has(expression.text) && member !== undefined && registrations.has(member)))) declared = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return declared;
}

function testLocation(path: string, namedSuffix: boolean) {
  const canonical = path.endsWith(".test.ts") && !/(?:^|\/)test\.ts$/u.test(path);
  const integration = canonical ? path.endsWith(".integration.test.ts")
    : /\.integration\.(?:test|spec)(?:-d)?\.[^./]+$/u.test(path);
  const suffix = integration ? ".integration.test.ts" : ".test.ts";
  let stem = path.replace(/^tests\//u, "");
  stem = canonical ? stem.slice(0, -suffix.length)
    : stem.replace(/(?:\.integration)?[._-](?:tests?|spec)(?:-d)?\.[^./]+$/u, "").replace(/(^|\/)(test|spec)\.[^./]+$/u, "$1$2");
  if (!namedSuffix) stem = stem.replace(/(^|\/)(?:test|spec)[_-]([^/]+)\.[^./]+$/u, "$1$2");
  return { canonical, stem, suffix };
}

function isPrefixedTest(path: string, readTest: (path: string) => string): boolean {
  return TEST_PREFIX.test(path) && (!HELPER_ROOT.test(path) || declaresTests(path, readTest(path)));
}

function testLayoutViolations(
  tests: readonly string[], tracked: readonly string[],
  readTest: (path: string) => string = (path) => readFileSync(resolve(REPO_ROOT, path), "utf8"),
): string[] {
  const modules = tracked.filter((path) => !path.startsWith("tests/") && SOURCE_EXTENSIONS.has(extname(path)))
    .map(sourceStem).sort((left, right) => right.length - left.length || left.localeCompare(right));
  const violations: string[] = [];
  for (const path of tests) {
    const namedSuffix = TEST_SUFFIX.test(path);
    if (!namedSuffix && !isPrefixedTest(path, readTest)) continue;
    const { canonical, stem, suffix } = testLocation(path, namedSuffix);
    if (canonical && MAPPING_EXCEPTIONS.test(path)) continue;
    const module = modules.find((candidate) => matchesModule(stem, candidate));
    if (canonical && module !== undefined) continue;
    const movedStem = stem.replace(/^(?:unit|integration)\//u, "");
    const movedModule = modules.find((candidate) => matchesModule(movedStem, candidate));
    const owners = movedModule !== undefined ? [movedModule] : modules.filter((candidate) => matchesModule(basename(stem), basename(candidate))
      || candidate.startsWith(`${stem}.`));
    const expected = owners.length > 0
      ? owners.map((owner) => `tests/${owner}${suffix}`).join(" or ")
      : `tests/${stem}${suffix}`;
    violations.push(`${path}: expected ${expected}${owners.length === 0 && !MAPPING_EXCEPTIONS.test(path) ? " for an existing tracked source module" : ""}`);
  }
  return violations;
}

const TWIN_LINE_LIMIT = 400;
const UNTWINNED_LIST = "tests/architecture/support/helpers/untwinned-sources.json";
const TWIN_TAIL = /^(?:[\w-]+\.)?(?:integration\.)?test\.ts$/u;
const NAMED_TEST = /\btests\/[\w./-]+\.test\.ts\b/u;

function lineCount(text: string): number {
  return text.split("\n").length - Number(text.endsWith("\n") || text === "");
}

function hasTwin(source: string, tests: readonly string[]): boolean {
  const prefix = `tests/${sourceStem(source)}.`;
  return tests.some((path) => path.startsWith(prefix) && TWIN_TAIL.test(path.slice(prefix.length)));
}

function twinViolations(
  sources: ReadonlyMap<string, number>, tests: readonly string[], untwinned: Readonly<Record<string, string>>,
): string[] {
  const violations: string[] = [];
  for (const [path, lines] of sources) {
    if (lines <= TWIN_LINE_LIMIT || hasTwin(path, tests) || Object.hasOwn(untwinned, path)) continue;
    violations.push(`${path}: ${lines} lines with no test at tests/${sourceStem(path)}.test.ts and no entry in ${UNTWINNED_LIST}`);
  }
  for (const [path, reason] of Object.entries(untwinned)) {
    const lines = sources.get(path);
    if (lines === undefined) violations.push(`${path}: stale entry in ${UNTWINNED_LIST}; the source file is gone`);
    else if (lines <= TWIN_LINE_LIMIT) violations.push(`${path}: stale entry in ${UNTWINNED_LIST}; ${lines} lines is within ${TWIN_LINE_LIMIT}`);
    else if (hasTwin(path, tests)) violations.push(`${path}: stale entry in ${UNTWINNED_LIST}; it has a mirrored test`);
    const named = NAMED_TEST.exec(reason)?.[0];
    if (named === undefined || !tests.includes(named)) {
      violations.push(`${path}: entry in ${UNTWINNED_LIST} needs a reason naming the existing test file that covers it`);
    }
  }
  return violations;
}

const TRACKED_CANARY_SOURCES = [
  "src/backend/a/thing.ts", "src/backend/a/test-thing.ts", "src/backend/a/thing-test.ts",
  "src/backend/a/thing.test.detail.ts", "src/backend/a/thing.integration.test.detail.ts",
  "src/dashboard/ds/theme/tokens.css", "src/example.ts",
  "scripts/test/artifact-policy.ts", "fast-duo/src/sign-count.js", "vite.dashboard.config.ts",
  "src/example.detail.ts",
];

describe("test layout", () => {
  it("mirrors existing tracked modules and uses only canonical test filenames", () => {
    const tracked = execFileSync("git", ["ls-files", "--cached", "-z"], { cwd: REPO_ROOT, encoding: "utf8" })
      .split("\0").filter((path) => path !== "" && existsSync(resolve(REPO_ROOT, path)));
    assert.ok(tracked.includes("src/cli.ts"), "tracked source inventory must contain the CLI entry point");
    const tests = gitVisibleFiles(["tests"]);
    assert.ok(tests.some((path) => path === "tests/cli.integration.test.ts"), "test inventory must contain the CLI contract");
    assert.deepEqual(testLayoutViolations(tests, tracked), []);
  });

  it("gives every source file over 400 lines a mirrored test or a listed reason", () => {
    const untwinned = JSON.parse(readFileSync(resolve(REPO_ROOT, UNTWINNED_LIST), "utf8")) as Record<string, string>;
    const sources = new Map(gitVisibleFiles(["src"]).filter((path) => SOURCE_EXTENSIONS.has(extname(path)))
      .map((path) => [path, lineCount(readFileSync(resolve(REPO_ROOT, path), "utf8"))] as const));
    assert.ok((sources.get("src/cli.ts") ?? 0) > 0, "source inventory must contain the CLI entry point");
    assert.deepEqual(twinViolations(sources, gitVisibleFiles(["tests"]), untwinned), []);
  });

  it("accepts mirrored twins and rejects unlisted, empty, unnamed and stale entries", () => {
    const source = "src/backend/a/thing.ts";
    const covering = "tests/backend/b/other.integration.test.ts";
    const big = new Map([[source, 401]]);
    assert.equal(lineCount("a\nb\n"), 2);
    assert.deepEqual(twinViolations(new Map([[source, 400]]), [], {}), []);
    for (const twin of [
      "tests/backend/a/thing.test.ts", "tests/backend/a/thing.integration.test.ts",
      "tests/backend/a/thing.topic.test.ts", "tests/backend/a/thing.topic.integration.test.ts",
    ]) {
      assert.deepEqual(twinViolations(big, [twin], {}), []);
      assert.deepEqual(testLayoutViolations([twin], TRACKED_CANARY_SOURCES), []);
    }
    const css = "src/dashboard/ds/theme/tokens.css";
    assert.deepEqual(twinViolations(new Map([[css, 401]]), ["tests/dashboard/ds/theme/tokens.test.ts"], {}), []);
    assert.deepEqual(twinViolations(new Map([[css, 401]]), [], {}), [
      `${css}: 401 lines with no test at tests/dashboard/ds/theme/tokens.test.ts and no entry in ${UNTWINNED_LIST}`,
    ]);
    const missing = `${source}: 401 lines with no test at tests/backend/a/thing.test.ts and no entry in ${UNTWINNED_LIST}`;
    for (const near of [
      [], ["tests/backend/a/thing-other.test.ts"], ["tests/backend/a/thing/part.test.ts"],
      ["tests/a/thing.test.ts"], ["tests/backend/a/thing.helper.ts"],
      ["tests/backend/a/thing.a.b.test.ts"], ["tests/backend/a/thing.test.tsx"],
    ]) assert.deepEqual(twinViolations(big, near, {}), [missing]);
    assert.deepEqual(twinViolations(big, [covering], { [source]: `Covered by ${covering}.` }), []);
    const unnamed = `${source}: entry in ${UNTWINNED_LIST} needs a reason naming the existing test file that covers it`;
    for (const reason of ["", "   ", "Covered elsewhere.", "Covered by tests/backend/b/absent.test.ts."]) {
      assert.deepEqual(twinViolations(big, [covering], { [source]: reason }), [unnamed]);
    }
    const entry = { [source]: `Covered by ${covering}.` };
    assert.deepEqual(twinViolations(new Map(), [covering], entry), [`${source}: stale entry in ${UNTWINNED_LIST}; the source file is gone`]);
    assert.deepEqual(twinViolations(new Map([[source, 400]]), [covering], entry), [
      `${source}: stale entry in ${UNTWINNED_LIST}; 400 lines is within 400`,
    ]);
    assert.deepEqual(twinViolations(big, [covering, "tests/backend/a/thing.test.ts"], entry), [
      `${source}: stale entry in ${UNTWINNED_LIST}; it has a mirrored test`,
    ]);
  });

  it("accepts source paths, retained full paths, CSS and dotted module topics", () => {
    assert.deepEqual(testLayoutViolations([
      "tests/backend/a/thing.test.ts", "tests/backend/a/thing.integration.test.ts",
      "tests/backend/a/thing.local.test.ts", "tests/backend/a/thing.local.integration.test.ts",
      "tests/backend/a/thing.topic.test.ts", "tests/dashboard/ds/theme/tokens.test.ts",
      "tests/backend/a/test-thing.test.ts", "tests/backend/a/test-thing.topic.integration.test.ts",
      "tests/backend/a/thing-test.test.ts", "tests/backend/a/thing-test.topic.integration.test.ts",
      "tests/backend/a/thing.test.detail.test.ts", "tests/backend/a/thing.test.detail.topic.integration.test.ts",
      "tests/backend/a/thing.integration.test.detail.test.ts", "tests/backend/a/thing.integration.test.detail.topic.test.ts",
      "tests/scripts/test/artifact-policy.test.ts", "tests/fast-duo/src/sign-count.test.ts",
      "tests/vite.dashboard.config.test.ts", "tests/vite.dashboard.config.topic.integration.test.ts",
      "tests/example.detail.topic.test.ts",
    ], TRACKED_CANARY_SOURCES), []);
  });

  it("names the concrete mirror for misplaced source, script, Duo and CSS tests", () => {
    for (const [path, expected] of [
      ["tests/unit/backend/a/thing.test.ts", "tests/backend/a/thing.test.ts"],
      ["tests/integration/backend/a/thing.integration.test.ts", "tests/backend/a/thing.integration.test.ts"],
      ["tests/artifact-policy.test.ts", "tests/scripts/test/artifact-policy.test.ts"],
      ["tests/sign-count.test.ts", "tests/fast-duo/src/sign-count.test.ts"],
      ["tests/tokens.test.ts", "tests/dashboard/ds/theme/tokens.test.ts"],
      ["tests/unit/example.detail.topic.test.ts", "tests/example.detail.test.ts"],
      ["tests/unit/backend/a/thing-test.test.ts", "tests/backend/a/thing-test.test.ts"],
      ["tests/unit/backend/a/thing.test.detail.test.ts", "tests/backend/a/thing.test.detail.test.ts"],
      ["tests/unit/backend/a/thing.integration.test.detail.test.ts", "tests/backend/a/thing.integration.test.detail.test.ts"],
    ]) assert.deepEqual(testLayoutViolations([path], TRACKED_CANARY_SOURCES), [`${path}: expected ${expected}`]);
  });

  it("rejects absent source modules and truncated dotted config names", () => {
    assert.deepEqual(testLayoutViolations(["tests/vite.test.ts"], TRACKED_CANARY_SOURCES), [
      "tests/vite.test.ts: expected tests/vite.dashboard.config.test.ts",
    ]);
    for (const path of ["tests/phantom.test.ts", "tests/example..topic.test.ts"]) {
      assert.deepEqual(testLayoutViolations([path], TRACKED_CANARY_SOURCES), [
        `${path}: expected ${path} for an existing tracked source module`,
      ]);
    }
    assert.deepEqual(testLayoutViolations(["tests/backend/a/thing.test.ts"], ["src/backend/a/other.ts"]), [
      "tests/backend/a/thing.test.ts: expected tests/backend/a/thing.test.ts for an existing tracked source module",
    ]);
  });

  it("exempts only the exact guard, mocks, perf, type and support subtrees from mapping", () => {
    for (const subtree of ["architecture", "mocks", "perf", "types", "support"]) {
      assert.deepEqual(testLayoutViolations([`tests/${subtree}/unmapped.test.ts`], []), []);
      for (const path of [`tests/${subtree}-extra/unmapped.test.ts`, `tests/backend/${subtree}/unmapped.test.ts`]) {
        assert.deepEqual(testLayoutViolations([path], []), [`${path}: expected ${path} for an existing tracked source module`]);
      }
    }
  });

  it("rejects conventional alternate test filenames while allowing helpers with no test registration", () => {
    for (const [name, expected] of [
      ["thing.spec.ts", "thing.test.ts"], ["thing.test.tsx", "thing.test.ts"],
      ["thing.test.js", "thing.test.ts"], ["thing.spec.js", "thing.test.ts"], ["thing.spec.tsx", "thing.test.ts"],
      ["thing.integration.spec.ts", "thing.integration.test.ts"],
      ["thing-test.ts", "thing.test.ts"], ["thing_test.ts", "thing.test.ts"],
      ["thing.tests.ts", "thing.test.ts"], ["test-thing.ts", "thing.test.ts"],
      ["test-thing.mts", "thing.test.ts"], ["test-thing.cts", "thing.test.ts"],
      ["thing.test-d.ts", "thing.test.ts"], ["thing.spec-d.ts", "thing.test.ts"],
      ["test.ts", "test.test.ts"], ["spec.ts", "spec.test.ts"],
    ]) {
      const path = `tests/architecture/${name}`;
      assert.deepEqual(testLayoutViolations([path], []), [`${path}: expected tests/architecture/${expected}`]);
    }
    assert.deepEqual(testLayoutViolations(["tests/types/flow-graph.ts"], []), []);
    const helper = "tests/support/helpers/test-data/test-data-source.ts";
    assert.deepEqual(testLayoutViolations([helper], [], () => "export function testDataInputSource() {}"), []);
    assert.deepEqual(testLayoutViolations([helper], [], () => '// it("comment", () => {});'), []);
    assert.deepEqual(testLayoutViolations([helper], [], () => 'import * as testing from "vitest"; testing.vi.fn();'), []);
    for (const helperPath of ["tests/support/helpers/test-thing.ts", "tests/architecture/tooling/helpers/test-thing.ts"]) {
      for (const content of [
        'import { it as check } from "vitest"; check("case", () => {});',
        'import * as testing from "vitest"; testing.test("case", () => {});',
        'import check from "node:test"; check("case", () => {});',
        'import { test as check } from "@playwright/test"; check("case", () => {});',
        'import * as testing from "@playwright/test"; testing.test.describe("suite", () => {});',
      ]) assert.deepEqual(testLayoutViolations([helperPath], [], () => content), [
        `${helperPath}: expected ${helperPath.replace("test-thing.ts", "thing.test.ts")}`,
      ]);
    }
    assert.deepEqual(testLayoutViolations(["tests/backend/a/test-thing.spec.ts"], TRACKED_CANARY_SOURCES), [
      "tests/backend/a/test-thing.spec.ts: expected tests/backend/a/test-thing.test.ts",
    ]);
    for (const source of ["thing-test", "thing.test.detail", "thing.integration.test.detail"]) {
      assert.deepEqual(testLayoutViolations([`tests/backend/a/${source}.spec.ts`], TRACKED_CANARY_SOURCES), [
        `tests/backend/a/${source}.spec.ts: expected tests/backend/a/${source}.test.ts`,
      ]);
    }
    const alternate = "tests/examples/thing-test.ts";
    assert.deepEqual(testLayoutViolations([alternate], ["src/examples/thing.ts"]), [
      `${alternate}: expected tests/examples/thing.test.ts`,
    ]);
  });
});
