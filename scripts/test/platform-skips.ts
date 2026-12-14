import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { z } from "zod";

const skipListSchema = z.array(z.strictObject({
  file: z.string().startsWith("tests/"), title: z.string().min(1), platform: z.enum(["darwin", "linux", "win32"]),
}));
type SkipEntry = z.infer<typeof skipListSchema>[number];
export type SkipList = ReadonlyMap<string, ReadonlyMap<string, string>>;

const suiteNames = new Set(["describe", "suite"]);
const testNames = new Set(["it", "test"]);
const modifierNames = new Set(["runIf", "skipIf", "each", "for"]);

export function readSkipEntries(root: string): SkipEntry[] {
  return skipListSchema.parse(JSON.parse(readFileSync(join(root, "scripts/test/platform-skips.json"), "utf8")));
}

export function readSkipList(root: string): SkipList {
  const list = new Map<string, Map<string, string>>();
  for (const { file, title, platform } of readSkipEntries(root)) {
    let titles = list.get(file);
    if (!titles) list.set(file, titles = new Map<typeof title, typeof platform>());
    if (titles.has(title)) throw new Error(`Duplicate platform skip: ${file}: ${title}`);
    titles.set(title, platform);
  }
  return list;
}

type Declaration = { suite: boolean; rows: ts.Expression | undefined };

function declarationOf(call: ts.CallExpression): Declaration | undefined {
  let callee: ts.Expression = call.expression;
  if (ts.isPropertyAccessExpression(callee) && modifierNames.has(callee.name.text)) return undefined;
  let rows: ts.Expression | undefined;
  if (ts.isCallExpression(callee)) {
    const modifier = callee.expression;
    if (!ts.isPropertyAccessExpression(modifier) || !modifierNames.has(modifier.name.text)) return undefined;
    if (modifier.name.text === "each" || modifier.name.text === "for") {
      rows = callee.arguments[0];
      if (!rows) return undefined;
    }
    callee = modifier.expression;
  }
  while (ts.isPropertyAccessExpression(callee)) callee = callee.expression;
  if (!ts.isIdentifier(callee)) return undefined;
  if (suiteNames.has(callee.text)) return { suite: true, rows };
  return testNames.has(callee.text) ? { suite: false, rows } : undefined;
}

type Value = string | boolean;
type Bindings = ReadonlyMap<string, Value>;

function valueOf(node: ts.Expression, bindings: Bindings): Value | undefined {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isIdentifier(node)) return bindings.get(node.text);
  if (ts.isConditionalExpression(node)) {
    const condition = valueOf(node.condition, bindings);
    if (condition !== undefined) return valueOf(condition ? node.whenTrue : node.whenFalse, bindings);
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    const left = valueOf(node.left, bindings);
    if (left !== undefined) return left || valueOf(node.right, bindings);
  }
  return undefined;
}

function titleOf(node: ts.Expression, bindings: Bindings): string | undefined {
  if (!ts.isTemplateExpression(node)) {
    const value = valueOf(node, bindings);
    return typeof value === "string" ? value : undefined;
  }
  let title = node.head.text;
  for (const span of node.templateSpans) {
    const value = valueOf(span.expression, bindings);
    if (value === undefined) return undefined;
    title += String(value) + span.literal.text;
  }
  return title;
}

function declaredTitles(call: ts.CallExpression, declaration: Declaration, bindings: Bindings): string[] {
  const title = call.arguments[0] && titleOf(call.arguments[0], bindings);
  if (title === undefined) return [];
  if (!declaration.rows) return [title];
  if (!ts.isArrayLiteralExpression(declaration.rows) || !/^[^%$]*%s[^%$]*$/u.test(title)) return [];
  return declaration.rows.elements.flatMap(row => {
    const value = valueOf(row, bindings);
    return value === undefined ? [] : [title.replace("%s", () => String(value))];
  });
}

function* loopBindings(node: ts.ForOfStatement, bindings: Bindings): Generator<Bindings> {
  if (!ts.isVariableDeclarationList(node.initializer) || !ts.isArrayLiteralExpression(node.expression)) return;
  const name = node.initializer.declarations[0]?.name;
  if (!name || !ts.isIdentifier(name)) return;
  for (const element of node.expression.elements) {
    const value = valueOf(element, bindings);
    if (value !== undefined) yield new Map(bindings).set(name.text, value);
  }
}

function collectedTitles(file: string, source: string): Set<string> {
  const titles = new Set<string>();
  function visit(node: ts.Node, prefix: string, bindings: Bindings): void {
    if (ts.isForOfStatement(node)) {
      for (const row of loopBindings(node, bindings)) visit(node.statement, prefix, row);
      return;
    }
    if (ts.isSourceFile(node) || ts.isBlock(node)) {
      for (const statement of node.statements) visit(statement, prefix, bindings);
      return;
    }
    const call = ts.isExpressionStatement(node) ? node.expression : node;
    if (!ts.isCallExpression(call)) return;
    const declaration = declarationOf(call);
    if (!declaration) return;
    const body = call.arguments.find(argument => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));
    for (const title of declaredTitles(call, declaration, bindings)) {
      if (!declaration.suite) titles.add(prefix + title);
      else if (body) visit(body.body, prefix + title + " > ", bindings);
    }
  }
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false, kind), "", new Map());
  return titles;
}

export function unmatchedSkips(entries: readonly SkipEntry[], read: (file: string) => string | undefined): string[] {
  const titles = new Map<string, Set<string> | undefined>();
  return entries.flatMap(({ file, title }) => {
    if (!titles.has(file)) {
      const source = read(file);
      titles.set(file, source === undefined ? undefined : collectedTitles(file, source));
    }
    const declared = titles.get(file);
    if (!declared) return [`${file}: file not found`];
    return declared.has(title) ? [] : [`${file}: ${title}: matches no test`];
  });
}
