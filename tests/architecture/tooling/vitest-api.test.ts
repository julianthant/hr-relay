import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";

const artifactReads = new Map([["scripts/test/ci-files.ts", 2], ["scripts/test/past-cap-bug.ts", 4]]);
const runnerFields = new Set(["matchesGlob", "matchesTestGlob", "assertionResults", "testModules", "allTests",
  "onTestRunEnd", "experimental_getRunnerTask", "vitest/node"]);

function violations(file: string, source: string): string[] {
  const findings: string[] = [];
  let reads = 0;
  function inspect(node: ts.Node): void {
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) {
      if (node.text === "testResults") reads++;
      if (runnerFields.has(node.text)) findings.push(node.text);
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
