import ts from "typescript";
import { resolveStaticStringExpression, type StaticResolution } from "./environment-strings.js";

export interface EnvironmentScope {
  readonly strings: Map<string, StaticResolution>;
  readonly processBindings: Set<string>;
  readonly globalBindings: Set<string>;
  readonly environmentBindings: Set<string>;
}

export function cloneScope(scope: EnvironmentScope): EnvironmentScope {
  return {
    strings: new Map(scope.strings),
    processBindings: new Set(scope.processBindings),
    globalBindings: new Set(scope.globalBindings),
    environmentBindings: new Set(scope.environmentBindings),
  };
}

function unwrap(expression: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)
    || ts.isTypeAssertionExpression(expression) || ts.isSatisfiesExpression(expression)
    || ts.isNonNullExpression(expression)) return unwrap(expression.expression);
  return expression;
}

export function literalPropertyName(node: ts.Expression | ts.PropertyName | undefined): string | undefined {
  if (!node) return undefined;
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) return node.text;
  return undefined;
}

function isGlobalObject(expression: ts.Expression, scope: EnvironmentScope): boolean {
  const value = unwrap(expression);
  return ts.isIdentifier(value) && scope.globalBindings.has(value.text);
}

function isProcessObject(expression: ts.Expression, scope: EnvironmentScope): boolean {
  const value = unwrap(expression);
  if (ts.isIdentifier(value)) return scope.processBindings.has(value.text);
  if (ts.isPropertyAccessExpression(value)) {
    return value.name.text === "process" && isGlobalObject(value.expression, scope);
  }
  return ts.isElementAccessExpression(value)
    && literalPropertyName(value.argumentExpression) === "process"
    && isGlobalObject(value.expression, scope);
}

export function isEnvironmentObject(expression: ts.Expression, scope: EnvironmentScope): boolean {
  const value = unwrap(expression);
  if (ts.isIdentifier(value)) return scope.environmentBindings.has(value.text);
  if (ts.isPropertyAccessExpression(value)) {
    return value.name.text === "env" && isProcessObject(value.expression, scope);
  }
  return ts.isElementAccessExpression(value)
    && literalPropertyName(value.argumentExpression) === "env"
    && isProcessObject(value.expression, scope);
}

export function clearBinding(name: ts.BindingName, scope: EnvironmentScope): void {
  if (ts.isIdentifier(name)) {
    scope.strings.delete(name.text);
    scope.processBindings.delete(name.text);
    scope.globalBindings.delete(name.text);
    scope.environmentBindings.delete(name.text);
    return;
  }
  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element)) clearBinding(element.name, scope);
  }
}

function registerImport(statement: ts.ImportDeclaration, scope: EnvironmentScope): void {
  if (!ts.isStringLiteral(statement.moduleSpecifier)
    || !["node:process", "process"].includes(statement.moduleSpecifier.text)
    || statement.importClause?.isTypeOnly) return;
  const clause = statement.importClause;
  if (clause?.name) scope.processBindings.add(clause.name.text);
  const bindings = clause?.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) scope.processBindings.add(bindings.name.text);
  if (!bindings || !ts.isNamedImports(bindings)) return;
  registerEnvironmentImports(bindings, scope);
}

function registerEnvironmentImports(bindings: ts.NamedImports, scope: EnvironmentScope): void {
  for (const element of bindings.elements) {
    if (element.isTypeOnly) continue;
    const imported = element.propertyName?.text ?? element.name.text;
    if (imported === "env") scope.environmentBindings.add(element.name.text);
  }
}

export function registerBinding(
  name: ts.BindingName,
  initializer: ts.Expression | undefined,
  scope: EnvironmentScope,
  allowStaticStrings: boolean,
): void {
  if (!initializer) return;
  if (ts.isIdentifier(name)) {
    if (isEnvironmentObject(initializer, scope)) scope.environmentBindings.add(name.text);
    if (isProcessObject(initializer, scope)) scope.processBindings.add(name.text);
    if (isGlobalObject(initializer, scope)) scope.globalBindings.add(name.text);
    if (allowStaticStrings) {
      const resolved = resolveStaticStringExpression(initializer, scope.strings);
      if (resolved.resolved && resolved.values.length > 0) scope.strings.set(name.text, resolved);
    }
    return;
  }
  if (ts.isObjectBindingPattern(name) && isProcessObject(initializer, scope)) registerProcessBindings(name, scope);
}

function registerProcessBindings(name: ts.ObjectBindingPattern, scope: EnvironmentScope): void {
  for (const element of name.elements) {
    if (!ts.isIdentifier(element.name)) continue;
    if ((literalPropertyName(element.propertyName) ?? element.name.text) === "env") {
      scope.environmentBindings.add(element.name.text);
    }
  }
}

function clearImport(statement: ts.ImportDeclaration, scope: EnvironmentScope): void {
  if (statement.importClause?.name) clearBinding(statement.importClause.name, scope);
  const bindings = statement.importClause?.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) clearBinding(bindings.name, scope);
  if (bindings && ts.isNamedImports(bindings)) {
    for (const element of bindings.elements) clearBinding(element.name, scope);
  }
}

export function registerStatements(statements: readonly ts.Statement[], scope: EnvironmentScope): void {
  for (const statement of statements) {
    if (ts.isImportDeclaration(statement)) {
      clearImport(statement, scope);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) clearBinding(declaration.name, scope);
    } else if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) && statement.name) {
      clearBinding(statement.name, scope);
    }
  }
  for (const statement of statements) {
    if (ts.isImportDeclaration(statement)) registerImport(statement, scope);
  }
  for (let pass = 0; pass <= statements.length; pass += 1) {
    const before = scope.strings.size + scope.processBindings.size + scope.environmentBindings.size;
    for (const statement of statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const declaration of statement.declarationList.declarations) {
        registerBinding(declaration.name, declaration.initializer, scope, isConst);
      }
    }
    if (before === scope.strings.size + scope.processBindings.size + scope.environmentBindings.size) break;
  }
}
