import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { gitVisibleFiles } from "../support/helpers/guard-files.js";
import baseline from "./helpers/text-parsing-baseline.json" with { type: "json" };

it.each([
  'text.split("\\n")',
  'text["split"]("\\r\\n")',
  'text.split(/\\r?\\n/u)',
  'text.split(`\\n  ${key}:\\n`)',
  '/^heading$/gmu.test(text)',
  'new RegExp("^heading", "mu")',
  'RegExp(pattern, "m")',
])("directs new line parsing to the Markdown tree for %s", source => {
  const file = "scripts/ci/planted.ts";
  expect(violations(new Map([[file, source]]), {})).toEqual([
    expect.stringContaining("scripts/ci/planted.ts: 1 unapproved use(s). Use scripts/ci/markdown-tree.ts"),
  ]);
});

it("ignores sample source, unrelated splits and ordinary regular expressions", () => {
  const source = String.raw`const example = 'text.split("\n")'; path.split("/"); /item/gu.test(text);`;
  expect(violations(new Map([["scripts/test/control.ts", source]]), {})).toEqual([]);
});

it("holds each script and architecture guard to its exact parsing count", () => {
  const files = gitVisibleFiles(["scripts/ci", "scripts/test", "tests/architecture"]).filter(path => /\.[cm]?[jt]sx?$/u.test(path));
  expect(files.length).toBeGreaterThan(0);
  expect(violations(new Map(files.map(path => [path, readFileSync(path, "utf8")])), baseline)).toEqual([]);
});

function splitsLines(node: ts.CallExpression): boolean {
  const callee = node.expression;
  const name = ts.isPropertyAccessExpression(callee) ? callee.name : ts.isElementAccessExpression(callee) ? callee.argumentExpression : undefined;
  const separator = node.arguments[0];
  if (!name || !(ts.isIdentifier(name) || ts.isStringLiteralLike(name)) || name.text !== "split" || !separator) return false;
  if (ts.isStringLiteralLike(separator)) return /[\r\n]/u.test(separator.text);
  if (ts.isTemplateExpression(separator)) {
    return [separator.head, ...separator.templateSpans.map(span => span.literal)].some(part => /[\r\n]/u.test(part.text));
  }
  return ts.isRegularExpressionLiteral(separator) && /\\(?:[nr]|x0[ad]|u000[ad])/iu.test(separator.text);
}

function multiline(node: ts.Node): boolean {
  if (ts.isRegularExpressionLiteral(node)) return node.text.slice(node.text.lastIndexOf("/") + 1).includes("m");
  if (!(ts.isNewExpression(node) || ts.isCallExpression(node))) return false;
  const flags = node.arguments?.[1];
  return ts.isIdentifier(node.expression) && node.expression.text === "RegExp"
    && !!flags && ts.isStringLiteralLike(flags) && flags.text.includes("m");
}

function violations(files: ReadonlyMap<string, string>, pins: Readonly<Record<string, number>>): string[] {
  const errors: string[] = [];
  for (const [file, source] of files) {
    let count = 0;
    function visit(node: ts.Node): void {
      if (multiline(node) || (ts.isCallExpression(node) && splitsLines(node))) count++;
      ts.forEachChild(node, visit);
    }
    visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
    const expected = pins[file] ?? 0;
    if (count > expected) errors.push(`${file}: ${count - expected} unapproved use(s). Use scripts/ci/markdown-tree.ts`);
    if (count < expected) errors.push(`${file}: reduce the text parsing baseline from ${expected} to ${count}`);
  }
  for (const file of Object.keys(pins)) {
    if (!files.has(file)) errors.push(`${file}: remove the stale text parsing baseline entry`);
  }
  return errors;
}
