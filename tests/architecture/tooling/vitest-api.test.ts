import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";

const artifactReads = new Map([["scripts/test/ci-files.ts", 2], ["scripts/test/past-cap-bug.ts", 4]]);
const runnerFields = new Set(["matchesGlob", "matchesTestGlob", "assertionResults", "testModules", "allTests",
  "onTestRunEnd", "experimental_getRunnerTask", "vitest/node"]);

const summaryCount = /^num(?:Failed|Passed|Pending|Todo|Total)(?:Tests|TestSuites)$/u;

function parsedJson(node: ts.Expression, bindings: Set<string>): boolean {
  if (ts.isIdentifier(node)) return bindings.has(node.text);
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node)) {
    return parsedJson(node.expression, bindings);
  }
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "JSON"
    && node.expression.name.text === "parse";
}

function readsSuccess(node: ts.Node, bindings: Set<string>): boolean {
  if (ts.isVariableDeclaration(node) && node.initializer && parsedJson(node.initializer, bindings)) {
    if (ts.isIdentifier(node.name)) bindings.add(node.name.text);
    if (ts.isObjectBindingPattern(node.name)) return node.name.elements.some(element => {
      const key = element.propertyName ?? element.name;
      return (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) && key.text === "success";
    });
  }
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "success" && parsedJson(node.expression, bindings);
  if (!ts.isElementAccessExpression(node) || !ts.isStringLiteralLike(node.argumentExpression)) return false;
  return node.argumentExpression.text === "success" && parsedJson(node.expression, bindings);
}

function violations(file: string, source: string): string[] {
  const findings: string[] = [];
  const bindings = new Set<string>();
  let reads = 0;
  function inspect(node: ts.Node): void {
    if (readsSuccess(node, bindings)) findings.push("success");
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      if (node.text === "testResults") reads++;
      if (runnerFields.has(node.text) || summaryCount.test(node.text)) findings.push(node.text);
    }
    ts.forEachChild(node, inspect);
  }
  ts.forEachChild(ts.createSourceFile(file, source, ts.ScriptTarget.Latest), inspect);
  if (reads > (artifactReads.get(file) ?? 0)) findings.push("testResults");
  return findings.map(field => `${file}: ${field}`);
}

it("keeps Vitest discovery and result interpretation in the runner adapter", () => {
  const file = "scripts/test/check.ts";
  for (const source of [
    'import { matchesGlob as match } from "node:path";',
    'path.matchesGlob(name, glob)',
    'const { testResults: rows } = JSON.parse(raw)',
    'report["assertionResults"]',
    'JSON.parse(raw).numFailedTests',
    'JSON.parse(raw).success',
    'const { success: passed } = JSON.parse(raw)',
    'const report = JSON.parse(raw); report["success"]',
    'JSON.parse(raw).numPendingTestSuites',
    'project.matchesTestGlob(name)',
    'run.testModules',
  ]) expect(violations(file, source)).toHaveLength(1);
  expect(violations(file, 'import { projectFor } from "./vitest-api.js"; projectFor(runner, path);')).toEqual([]);
  expect(violations(file, 'const config = JSON.parse(raw); config.project; schema.safeParse(config).success')).toEqual([]);
  const files = gitVisibleFiles(["scripts/test"]).filter(path => /\.[cm]?[jt]sx?$/u.test(path) && path !== "scripts/test/vitest-api.ts");
  expect(files.flatMap(path => violations(path, readFileSync(path, "utf8")))).toEqual([]);
});
