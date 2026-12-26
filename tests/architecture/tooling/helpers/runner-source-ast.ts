import { dirname, join, normalize as normalizePath } from "node:path";
import ts from "typescript";

export interface RunnerSource {
  readonly path: string;
  readonly content: string;
}

export function normalized(path: string): string {
  return normalizePath(path).replaceAll("\\", "/");
}

export function resolvedModule(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const raw = normalized(join(dirname(from), specifier));
  return raw.replace(/\.(?:js|mjs|cjs)$/u, ".ts");
}

export function sourceFile(source: RunnerSource): ts.SourceFile {
  return ts.createSourceFile(
    source.path,
    source.content,
    ts.ScriptTarget.Latest,
    true,
    source.path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

export function importModule(
  expression: ts.Expression,
  path: string,
  staticSpecifier: (expression: ts.Expression) => string | undefined,
): string | undefined {
  if (!ts.isCallExpression(expression)
    || expression.expression.kind !== ts.SyntaxKind.ImportKeyword) return undefined;
  const [argument] = expression.arguments;
  const specifier = argument === undefined ? undefined : staticSpecifier(argument);
  return specifier === undefined ? undefined : resolvedModule(path, specifier);
}

export function unwrapped(expression: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)
    || ts.isSatisfiesExpression(expression) || ts.isNonNullExpression(expression)
    || ts.isAwaitExpression(expression)) return unwrapped(expression.expression);
  return expression;
}

export function staticSpecifierResolver(source?: ts.SourceFile): (expression: ts.Expression) => string | undefined {
  const specifiers = new Map<string, ReadonlySet<string>>();
  const staticSpecifier = (raw: ts.Expression): string | undefined => {
    const expression = unwrapped(raw);
    if (ts.isStringLiteralLike(expression)) return expression.text;
    if (ts.isIdentifier(expression)) {
      const values = specifiers.get(expression.text);
      return values?.size === 1 ? [...values][0] : undefined;
    }
    if (ts.isBinaryExpression(expression)
      && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticSpecifier(expression.left);
      const right = staticSpecifier(expression.right);
      return left === undefined || right === undefined ? undefined : `${left}${right}`;
    }
    return undefined;
  };

  if (!source) return staticSpecifier;
  const addSpecifier = (name: ts.Identifier, expression: ts.Expression): boolean => {
    const value = staticSpecifier(expression);
    if (value === undefined) return false;
    const values = new Set(specifiers.get(name.text) ?? []);
    if (values.has(value)) return false;
    values.add(value);
    specifiers.set(name.text, values);
    return true;
  };

  let changedSpecifiers = true;
  while (changedSpecifiers) {
    changedSpecifiers = false;
    walkSource(source, (node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
        && node.initializer !== undefined) {
        changedSpecifiers = addSpecifier(node.name, node.initializer) || changedSpecifiers;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isIdentifier(node.left)) {
        changedSpecifiers = addSpecifier(node.left, node.right) || changedSpecifiers;
      }
    });
  }
  return staticSpecifier;
}

export function propertyText(
  expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  staticText?: (expression: ts.Expression) => string | undefined,
): string | undefined {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  const argument = expression.argumentExpression;
  if (argument === undefined) return undefined;
  if (ts.isStringLiteralLike(argument) || ts.isNumericLiteral(argument)) return argument.text;
  return staticText?.(argument);
}

export function walkSource(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walkSource(child, visit));
}
