import ts from "typescript";
import { createPackedQuery, packedAllValues, packedPropertyName, packedPropertyValues } from "./runner-packed-bindings.js";
import { importModule, propertyText, resolvedModule, staticSpecifierResolver, unwrapped, walkSource } from "./runner-source-ast.js";

export const RUNNERS = [
  { module: "src/cli.ts", exportName: "runCli" },
  { module: "scripts/verify/test-target-document-number.ts", exportName: "runTestTargetDocumentNumberSmoke" },
] as const;

export type RunnerName = typeof RUNNERS[number]["exportName"];
type Origin = `module:${string}` | `runner:${RunnerName}` | "admission" | "runtime-admission";
type AddOrigins = (name: string, origins: Iterable<Origin>) => boolean;

interface OriginState {
  readonly path: string;
  readonly origins: Map<string, ReadonlySet<Origin>>;
  readonly staticSpecifier: ReturnType<typeof staticSpecifierResolver>;
  readonly packed: ReturnType<typeof createPackedQuery>;
}

const ADMISSION_BINDINGS: Readonly<Record<string, { readonly name: string; readonly origin: Origin }>> = {
  "src/models/config/secrets.ts": { name: "assertNoMigratedEnvironmentKeys", origin: "admission" },
  "src/backend/storage/admission/bootstrap-admission.ts": { name: "acquireEntrypointAdmission", origin: "runtime-admission" },
  "src/backend/storage/admission/admission.ts": { name: "acquireExclusiveRuntimeAdmission", origin: "runtime-admission" },
};

function runnerFor(module: string, exportName: string): RunnerName | undefined {
  return RUNNERS.find((runner) => runner.module === module && runner.exportName === exportName)?.exportName;
}

function moduleProperty(origin: Origin, property: string | undefined): Origin | undefined {
  if (!origin.startsWith("module:") || property === undefined) return undefined;
  const runner = runnerFor(origin.slice("module:".length), property);
  return runner === undefined ? undefined : `runner:${runner}`;
}

function addAll(target: Set<Origin>, origins: Iterable<Origin>): void {
  for (const origin of origins) target.add(origin);
}

function recordNamedImports(
  bindings: ts.NamedImports,
  module: string,
  addOrigins: AddOrigins,
  runnerImports: ts.Node[],
): void {
  const admission = ADMISSION_BINDINGS[module];
  for (const element of bindings.elements) {
    if (element.isTypeOnly) continue;
    const imported = element.propertyName?.text ?? element.name.text;
    if (admission?.name === imported) addOrigins(element.name.text, [admission.origin]);
    const runner = runnerFor(module, imported);
    if (runner === undefined) continue;
    addOrigins(element.name.text, [`runner:${runner}`]);
    runnerImports.push(element);
  }
}

function recordImport(
  statement: ts.ImportDeclaration,
  path: string,
  addOrigins: AddOrigins,
  runnerImports: ts.Node[],
): void {
  if (statement.importClause?.isTypeOnly || !ts.isStringLiteral(statement.moduleSpecifier)) return;
  const module = resolvedModule(path, statement.moduleSpecifier.text);
  if (module === undefined) return;
  const bindings = statement.importClause?.namedBindings;
  if (bindings === undefined) return;
  if (ts.isNamespaceImport(bindings) && RUNNERS.some((runner) => runner.module === module)) {
    addOrigins(bindings.name.text, [`module:${module}`]);
    runnerImports.push(statement);
  }
  if (ts.isNamedImports(bindings)) recordNamedImports(bindings, module, addOrigins, runnerImports);
}

function runnerReexports(statement: ts.ExportDeclaration, path: string): readonly ts.Node[] {
  if (statement.moduleSpecifier === undefined || !ts.isStringLiteral(statement.moduleSpecifier) || statement.isTypeOnly) return [];
  const module = resolvedModule(path, statement.moduleSpecifier.text);
  if (module === undefined || !RUNNERS.some((runner) => runner.module === module)) return [];
  const clause = statement.exportClause;
  if (clause === undefined || ts.isNamespaceExport(clause)) return [statement];
  return clause.elements.filter((element) =>
    !element.isTypeOnly && runnerFor(module, element.propertyName?.text ?? element.name.text) !== undefined);
}

function propertyOrigins(
  state: OriginState,
  expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  resolving: ReadonlySet<ts.Expression>,
): ReadonlySet<Origin> {
  const receiver = expressionOrigins(state, expression.expression, resolving);
  const property = propertyText(expression, state.staticSpecifier);
  const output = new Set<Origin>();
  for (const origin of receiver) {
    const runner = moduleProperty(origin, property);
    if (runner !== undefined) output.add(runner);
    if (origin.startsWith("runner:") && (property === "call" || property === "apply" || property === "bind")) {
      output.add(origin);
    }
  }
  if (property === undefined) return output;
  for (const value of packedPropertyValues(state.packed, expression.expression, property, new Set())) {
    addAll(output, expressionOrigins(state, value, resolving));
  }
  return output;
}

function expressionOrigins(
  state: OriginState,
  raw: ts.Expression,
  resolvingExpressions: ReadonlySet<ts.Expression> = new Set(),
): ReadonlySet<Origin> {
  const expression = unwrapped(raw);
  if (resolvingExpressions.has(expression)) return new Set();
  const resolving = new Set([...resolvingExpressions, expression]);
  if (ts.isIdentifier(expression)) return state.origins.get(expression.text) ?? new Set();
  const imported = importModule(expression, state.path, state.staticSpecifier);
  if (imported !== undefined) return new Set<Origin>([`module:${imported}`]);
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    return propertyOrigins(state, expression, resolving);
  }
  if (ts.isBinaryExpression(expression)) {
    return new Set([
      ...expressionOrigins(state, expression.left, resolving),
      ...expressionOrigins(state, expression.right, resolving),
    ]);
  }
  if (ts.isConditionalExpression(expression)) {
    return new Set([
      ...expressionOrigins(state, expression.whenTrue, resolving),
      ...expressionOrigins(state, expression.whenFalse, resolving),
    ]);
  }
  if (ts.isCallExpression(expression)) {
    const callee = expressionOrigins(state, expression.expression, resolving);
    return new Set([...callee].filter((origin) => origin.startsWith("runner:")));
  }
  return new Set();
}

function addBindingOrigins(name: ts.BindingName, origins: Iterable<Origin>, add: AddOrigins): void {
  if (ts.isIdentifier(name)) {
    add(name.text, origins);
    return;
  }
  for (const nested of name.elements) {
    if (ts.isBindingElement(nested)) addBindingOrigins(nested.name, origins, add);
  }
}

function packedOrigins(
  state: OriginState,
  initializer: ts.Expression,
  property: string | undefined,
): Set<Origin> {
  const values = property === undefined
    ? packedAllValues(state.packed, initializer, new Set())
    : packedPropertyValues(state.packed, initializer, property, new Set());
  return new Set(values.flatMap((value) => [...expressionOrigins(state, value)]));
}

function recordVariable(
  state: OriginState,
  name: ts.BindingName,
  initializer: ts.Expression,
  add: AddOrigins,
): void {
  if (ts.isIdentifier(name)) {
    add(name.text, expressionOrigins(state, initializer));
    return;
  }
  if (ts.isArrayBindingPattern(name)) {
    for (const [index, element] of name.elements.entries()) {
      if (!ts.isBindingElement(element)) continue;
      const property = element.dotDotDotToken === undefined ? String(index) : undefined;
      addBindingOrigins(element.name, packedOrigins(state, initializer, property), add);
    }
    return;
  }
  const receiver = expressionOrigins(state, initializer);
  for (const element of name.elements) {
    const propertyName = element.propertyName ?? (ts.isIdentifier(element.name) ? element.name : undefined);
    const property = element.dotDotDotToken === undefined && propertyName !== undefined
      ? packedPropertyName(propertyName, state.staticSpecifier)
      : undefined;
    const selected = new Set<Origin>();
    for (const origin of receiver) {
      const runner = moduleProperty(origin, property);
      if (runner !== undefined) selected.add(runner);
    }
    addAll(selected, packedOrigins(state, initializer, property));
    addBindingOrigins(element.name, selected, add);
  }
}

function recordCallbackParameter(name: ts.BindingName, origin: Origin, add: AddOrigins): void {
  if (ts.isIdentifier(name)) {
    add(name.text, [origin]);
    return;
  }
  if (!ts.isObjectBindingPattern(name)) return;
  for (const element of name.elements) {
    if (!ts.isIdentifier(element.name)) continue;
    const property = element.propertyName !== undefined
      && (ts.isIdentifier(element.propertyName) || ts.isStringLiteralLike(element.propertyName))
      ? element.propertyName.text
      : element.name.text;
    const runner = moduleProperty(origin, property);
    if (runner !== undefined) add(element.name.text, [runner]);
  }
}

function recordThen(state: OriginState, node: ts.CallExpression, add: AddOrigins): void {
  if (!ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== "then") return;
  const receiver = expressionOrigins(state, node.expression.expression);
  const [callback] = node.arguments;
  if (callback === undefined || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))) return;
  const [parameter] = callback.parameters;
  if (parameter === undefined) return;
  for (const origin of receiver) {
    if (origin.startsWith("module:")) recordCallbackParameter(parameter.name, origin, add);
  }
}

function recordBindings(source: ts.SourceFile, state: OriginState, addOrigins: AddOrigins): void {
  let changed = true;
  const add: AddOrigins = (name, origins) => {
    const added = addOrigins(name, origins);
    changed = added || changed;
    return added;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
      recordVariable(state, node.name, node.initializer, add);
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      add(node.left.text, expressionOrigins(state, node.right));
    }
    if (ts.isCallExpression(node)) recordThen(state, node, add);
  };
  while (changed) {
    changed = false;
    walkSource(source, visit);
  }
}

export function traceRunnerBindings(source: ts.SourceFile, path: string) {
  const origins = new Map<string, ReadonlySet<Origin>>();
  const addOrigins: AddOrigins = (name, added) => {
    const current = new Set(origins.get(name) ?? []);
    const size = current.size;
    addAll(current, added);
    origins.set(name, current);
    return current.size !== size;
  };
  const runnerImports: ts.Node[] = [];
  const reexports: ts.Node[] = [];
  for (const runner of RUNNERS) {
    if (path === runner.module) addOrigins(runner.exportName, [`runner:${runner.exportName}`]);
  }
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement)) recordImport(statement, path, addOrigins, runnerImports);
    if (ts.isExportDeclaration(statement)) reexports.push(...runnerReexports(statement, path));
  }
  const staticSpecifier = staticSpecifierResolver(source);
  const state: OriginState = { path, origins, staticSpecifier, packed: createPackedQuery(source, staticSpecifier) };
  recordBindings(source, state, addOrigins);
  return { runnerImports, reexports, staticSpecifier, expressionOrigins: (expression: ts.Expression) => expressionOrigins(state, expression) };
}
