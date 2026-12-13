import ts from "typescript";
import type { RunnerTask, TestCase, TestModule, TestSuite } from "./vitest-api.js";

const platformGate = /^(it|test|describe|suite)\.(skipIf|runIf)\(\s*process\.platform\s*(===|!==)\s*["'](win32|darwin|linux)["']\s*\)$/u;
const registrar = /^(it|test|describe|suite)$/u;
const watchedNames = new Set(["it", "test", "describe", "suite", "process"]);
const localScopes = new WeakMap<ts.SourceFile, Map<string, ts.Node[]>>();

function enabledCallback(args: readonly ts.Expression[]): boolean {
  const [, second, third] = args;
  if (args.length < 2 || args.length > 3) return false;
  if (ts.isArrowFunction(second) || ts.isFunctionExpression(second)) return !third || ts.isNumericLiteral(third);
  return args.length === 3 && (ts.isArrowFunction(third) || ts.isFunctionExpression(third)) && ts.isObjectLiteralExpression(second)
    && second.properties.every(p => ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "timeout");
}

const declarationKinds = new Set([
  ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.Parameter, ts.SyntaxKind.BindingElement, ts.SyntaxKind.FunctionDeclaration,
  ts.SyntaxKind.FunctionExpression, ts.SyntaxKind.ClassDeclaration, ts.SyntaxKind.ClassExpression, ts.SyntaxKind.EnumDeclaration,
  ts.SyntaxKind.ImportSpecifier, ts.SyntaxKind.ImportClause, ts.SyntaxKind.NamespaceImport, ts.SyntaxKind.ImportEqualsDeclaration,
]);

function declares(node: ts.Node, name: ts.Identifier): boolean {
  return declarationKinds.has(node.kind) && "name" in node && node.name === name;
}

function vitestImport(node: ts.Node): boolean {
  if (!ts.isImportSpecifier(node) || node.isTypeOnly || (node.propertyName ?? node.name).text !== node.name.text) return false;
  const clause = node.parent.parent;
  const specifier = clause.parent.moduleSpecifier;
  return !clause.isTypeOnly && ts.isStringLiteral(specifier) && specifier.text === "vitest";
}

function blockScope(node: ts.Node): boolean {
  return ts.isBlock(node) || ts.isModuleBlock(node) || ts.isCaseBlock(node) || ts.isForStatement(node)
    || ts.isForInStatement(node) || ts.isForOfStatement(node);
}

function scopeOf(declaration: ts.Node): ts.Node {
  let owner = declaration;
  while (ts.isBindingElement(owner) || ts.isObjectBindingPattern(owner) || ts.isArrayBindingPattern(owner)) owner = owner.parent;
  if (ts.isFunctionExpression(owner) || ts.isClassExpression(owner)) return owner;
  if (ts.isParameter(owner)) return owner.parent;
  const functionScoped = ts.isVariableDeclaration(owner) && !(ts.getCombinedNodeFlags(owner) & ts.NodeFlags.BlockScoped);
  let node = owner.parent;
  while (!ts.isSourceFile(node) && !ts.isFunctionLike(node) && (functionScoped || !blockScope(node))) node = node.parent;
  return node;
}

function shadowingScopes(source: ts.SourceFile): Map<string, ts.Node[]> {
  const cached = localScopes.get(source);
  if (cached) return cached;
  const scopes = new Map<string, ts.Node[]>();
  function visit(node: ts.Node): void {
    if (ts.isIdentifier(node) && watchedNames.has(node.text) && declares(node.parent, node) && !vitestImport(node.parent)) {
      const known = scopes.get(node.text);
      if (known) known.push(scopeOf(node.parent));
      else scopes.set(node.text, [scopeOf(node.parent)]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  localScopes.set(source, scopes);
  return scopes;
}

function shadowed(source: ts.SourceFile, use: ts.Node, name: string): boolean {
  const scopes = shadowingScopes(source).get(name);
  return scopes !== undefined && scopes.some(scope => use.pos >= scope.pos && use.end <= scope.end);
}

function rootName(callee: ts.Expression): string | undefined {
  let node = callee;
  while (ts.isCallExpression(node) || ts.isPropertyAccessExpression(node)) node = node.expression;
  return ts.isIdentifier(node) ? node.text : undefined;
}

function declaredCall(source: ts.SourceFile, item: TestCase | TestSuite): ts.CallExpression | undefined {
  if (!item.location) return undefined;
  const offset = source.getLineStarts()[item.location.line - 1] + item.location.column - 1;
  function find(node: ts.Node): ts.CallExpression | undefined {
    if (offset < node.pos || offset > node.end) return undefined;
    if (ts.isCallExpression(node) && offset >= node.getStart(source) && offset <= node.expression.end) return node;
    return ts.forEachChild(node, find);
  }
  return find(source);
}

function declaration(source: ts.SourceFile, item: TestCase | TestSuite): string | undefined {
  const call = declaredCall(source, item);
  if (!call || !enabledCallback(call.arguments)) return undefined;
  const callee = call.expression;
  const text = ts.isCallExpression(callee) && ts.isPropertyAccessExpression(callee.expression) && callee.expression.name.text === "each"
    ? callee.expression.expression.getText(source) : callee.getText(source);
  const root = rootName(callee);
  if (!root || !registrar.test(root) || shadowed(source, call, root)) return undefined;
  return platformGate.test(text) && shadowed(source, call, "process") ? undefined : text;
}

function activeGate(callee: string): boolean {
  const gate = platformGate.exec(callee);
  if (!gate) return false;
  const matches = (process.platform === gate[4]) === (gate[3] === "===");
  return matches === (gate[2] === "skipIf");
}

export function platformSkipped(test: TestCase, task: RunnerTask, parse: () => ts.SourceFile): boolean {
  const state = test.result().state;
  if ((state !== "skipped" && state !== "pending") || task(test).result?.attempts?.length) return false;
  const source = parse();
  let gated = false;
  let skippedSuite = false;
  let item: TestCase | TestSuite | TestModule = test;
  while (item.type !== "module") {
    const callee = declaration(source, item);
    if (!callee || (!registrar.test(callee) && !platformGate.test(callee))) return false;
    if (activeGate(callee)) {
      gated = true;
      if (item.type === "suite" && task(item).mode === "skip") skippedSuite = true;
    }
    item = item.parent;
  }
  return state === "pending" ? skippedSuite : gated;
}
