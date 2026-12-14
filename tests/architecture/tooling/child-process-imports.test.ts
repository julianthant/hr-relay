import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";
import baseline from "./helpers/child-process-imports-baseline.json" with { type: "json" };
import { walkSource } from "./helpers/runner-source-ast.js";

const helper = "tests/support/helpers/owned-child.ts";
const planted = "tests/nested/new.test.ts";
const direct = 'import { spawn } from "node:child_process"';

function moduleName(node: ts.Node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === "require"))) return node.arguments[0];
  return undefined;
}

function audit(path: string, text: string, limits: Readonly<Record<string, number>>) {
  if (path === helper) return [];
  const limit = limits[path] ?? 0;
  if (!limit && !text.includes("child_process") && !text.includes("\\")) return [];
  let count = 0;
  walkSource(ts.createSourceFile(path, text, ts.ScriptTarget.Latest), node => {
    const name = moduleName(node);
    if (name && ts.isStringLiteralLike(name) && /^(?:node:)?child_process$/u.test(name.text)) count++;
  });
  if (count < limit) return [`${path}: lower the child process import count from ${limit} to ${count}.`];
  return count > limit ? [`${path}: child process import count ${count} exceeds ${limit}. Use ${helper}.`] : [];
}

function auditFiles(files: string[], limits: Readonly<Record<string, number>>) {
  const present = new Set(files);
  const missing = Object.keys(limits).filter(path => !present.has(path));
  return [
    ...missing.map(path => `${path}: remove the deleted file from the child process baseline.`),
    ...files.flatMap(path => audit(path, readFileSync(path, "utf8"), limits)),
  ];
}

it.each([
  direct,
  String.raw`import "node:child\u005fprocess"`,
  'export * from "child_process"',
  'const child = await import("node:child_process")',
  'const child = require("child_process")',
  'import child = require("node:child_process")',
  'type Child = import("node:child_process").ChildProcess',
])("points new test imports at the owned child helper for %s", source => {
  expect(audit(planted, source, {})).toEqual([`${planted}: child process import count 1 exceeds 0. Use ${helper}.`]);
});

it("requires the exact reduced count and rejects reintroduction", () => {
  const limits = { [planted]: 1 };
  expect(audit(helper, direct, {})).toEqual([]);
  expect(audit(planted, `const fixture = '${direct}'`, {})).toEqual([]);
  expect(audit(planted, direct, limits)).toEqual([]);
  expect(audit(planted, "", limits)).toHaveLength(1);
  expect(audit(planted, direct, { [planted]: 2 })).toHaveLength(1);
  expect(audit(planted, "", {})).toEqual([]);
  expect(auditFiles([], limits)).toHaveLength(1);
  expect(auditFiles([], {})).toEqual([]);
  expect(audit(planted, `${direct}; import "child_process"`, limits)).toHaveLength(1);
});

it("limits direct child process imports in each test file", () => {
  const files = gitVisibleFiles(["tests"]).filter(path => /\.[cm]?[jt]sx?$/u.test(path));
  expect(files).toContain(helper);
  expect(auditFiles(files, baseline)).toEqual([]);
});
