import { createHash } from "node:crypto";
import ts from "typescript";
import { resolveStaticStringExpression } from "./environment-strings.js";
import {
  clearBinding, cloneScope, isEnvironmentObject, literalPropertyName, registerBinding, registerStatements,
  type EnvironmentScope,
} from "./environment-scope.js";

type EnvironmentAccessKind = "exact" | "unresolved" | "bulk";
type EnvironmentOperation = "read" | "write" | "delete";

export interface EnvironmentAccessOccurrence {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly enclosingSymbol: string;
  readonly accessKind: EnvironmentAccessKind;
  readonly operation: EnvironmentOperation;
  readonly key?: string;
  readonly expressionFingerprint: string;
}

const SCRIPT_KINDS: Readonly<Record<string, ts.ScriptKind>> = {
  ".ts": ts.ScriptKind.TS,
  ".tsx": ts.ScriptKind.TSX,
  ".mts": ts.ScriptKind.TS,
  ".cts": ts.ScriptKind.TS,
  ".js": ts.ScriptKind.JS,
  ".mjs": ts.ScriptKind.JS,
  ".cjs": ts.ScriptKind.JS,
};

export const ENVIRONMENT_SOURCE_EXTENSIONS = Object.freeze(Object.keys(SCRIPT_KINDS));

function extension(path: string): string {
  const index = path.lastIndexOf(".");
  return index < 0 ? "" : path.slice(index);
}

function enclosingSymbol(node: ts.Node): string {
  for (let current = node.parent; current; current = current.parent) {
    if (ts.isFunctionDeclaration(current) || ts.isClassDeclaration(current)
      || ts.isMethodDeclaration(current) || ts.isGetAccessorDeclaration(current)
      || ts.isSetAccessorDeclaration(current)) {
      if (current.name && (ts.isIdentifier(current.name) || ts.isStringLiteralLike(current.name))) return current.name.text;
    }
    if ((ts.isFunctionExpression(current) || ts.isArrowFunction(current))
      && ts.isVariableDeclaration(current.parent) && ts.isIdentifier(current.parent.name)) {
      return current.parent.name.text;
    }
  }
  return "<module>";
}

function operationFor(node: ts.Node): EnvironmentOperation {
  const parent = node.parent;
  if (ts.isDeleteExpression(parent)) return "delete";
  if (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) return "write";
  if (ts.isBinaryExpression(parent) && parent.left === node && [
    ts.SyntaxKind.EqualsToken,
    ts.SyntaxKind.PlusEqualsToken,
    ts.SyntaxKind.MinusEqualsToken,
    ts.SyntaxKind.AsteriskEqualsToken,
    ts.SyntaxKind.SlashEqualsToken,
    ts.SyntaxKind.PercentEqualsToken,
    ts.SyntaxKind.AmpersandEqualsToken,
    ts.SyntaxKind.BarEqualsToken,
    ts.SyntaxKind.CaretEqualsToken,
    ts.SyntaxKind.LessThanLessThanEqualsToken,
    ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
    ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
    ts.SyntaxKind.BarBarEqualsToken,
    ts.SyntaxKind.AmpersandAmpersandEqualsToken,
    ts.SyntaxKind.QuestionQuestionEqualsToken,
  ].includes(parent.operatorToken.kind)) return "write";
  return "read";
}

function fingerprint(node: ts.Node, source: ts.SourceFile): string {
  const printer = ts.createPrinter({ removeComments: true });
  const normalized = printer.printNode(ts.EmitHint.Unspecified, node, source).replace(/\s+/g, "");
  return createHash("sha256").update(`${String(node.kind)}:${normalized}`).digest("hex");
}

interface Scan {
  path: string;
  source: ts.SourceFile;
  output: EnvironmentAccessOccurrence[];
}

function occurrence(
  { path, source }: Scan,
  node: ts.Node,
  accessKind: EnvironmentAccessKind,
  key?: string,
): EnvironmentAccessOccurrence {
  const operation = ts.isBindingElement(node) ? "read" : operationFor(node);
  const position = source.getLineAndCharacterOfPosition(node.getStart(source));
  return {
    path,
    line: position.line + 1,
    column: position.character + 1,
    enclosingSymbol: enclosingSymbol(node),
    accessKind,
    operation,
    ...(key === undefined ? {} : { key }),
    expressionFingerprint: fingerprint(node, source),
  };
}

function isAliasInitializer(node: ts.Expression, scope: EnvironmentScope): boolean {
  const parent = node.parent;
  if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent)) && parent.initializer === node) {
    return ts.isIdentifier(parent.name) && isEnvironmentObject(node, scope);
  }
  return false;
}

function isEnvironmentReceiver(node: ts.Expression, scope: EnvironmentScope): boolean {
  const parent = node.parent;
  return (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent))
    && parent.expression === node && isEnvironmentObject(node, scope);
}

function isDeclarationBinding(node: ts.Expression): boolean {
  const parent = node.parent;
  if (ts.isImportSpecifier(parent)) return true;
  if (ts.isBindingElement(parent)) return parent.name === node || parent.propertyName === node;
  return (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isImportClause(parent)
    || ts.isNamespaceImport(parent) || ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent))
    && parent.name === node;
}

function scanDestructure(
  scan: Scan,
  node: ts.VariableDeclaration | ts.ParameterDeclaration,
  scope: EnvironmentScope,
): void {
  if (!node.initializer || !ts.isObjectBindingPattern(node.name) || !isEnvironmentObject(node.initializer, scope)) return;
  for (const element of node.name.elements) {
    if (element.dotDotDotToken) {
      scan.output.push(occurrence(scan, element, "bulk"));
      continue;
    }
    const key = literalPropertyName(element.propertyName) ?? (ts.isIdentifier(element.name) ? element.name.text : undefined);
    if (key === undefined) scan.output.push(occurrence(scan, element, "unresolved"));
    else scan.output.push(occurrence(scan, element, "exact", key));
  }
}

function functionWithScope(node: ts.Node) {
  return ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node) || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node);
}

function scanAccess(node: ts.Node, scope: EnvironmentScope, scan: Scan): boolean {
  if (ts.isPropertyAccessExpression(node) && isEnvironmentObject(node.expression, scope)) {
    scan.output.push(occurrence(scan, node, "exact", node.name.text));
    return true;
  }
  if (ts.isElementAccessExpression(node) && isEnvironmentObject(node.expression, scope)) {
    const argument = node.argumentExpression;
    const resolved = argument && resolveStaticStringExpression(argument, scope.strings);
    if (resolved?.resolved && resolved.exactValue && resolved.values.length === 1) {
      scan.output.push(occurrence(scan, node, "exact", resolved.values[0]));
    } else {
      scan.output.push(occurrence(scan, node, "unresolved"));
    }
    return true;
  }

  return scanBulkAccess(node, scope, scan);
}

function scanBulkAccess(node: ts.Node, scope: EnvironmentScope, scan: Scan): boolean {
  if (ts.isExpression(node) && isEnvironmentObject(node, scope)) {
    const parent = node.parent;
    const destructureInitializer = (ts.isVariableDeclaration(parent) || ts.isParameter(parent))
      && parent.initializer === node && ts.isObjectBindingPattern(parent.name);
    if (!isDeclarationBinding(node) && !isEnvironmentReceiver(node, scope)
      && !isAliasInitializer(node, scope) && !destructureInitializer) {
      scan.output.push(occurrence(scan, node, "bulk"));
      return true;
    }
  }
  return false;
}

function visit(node: ts.Node, scope: EnvironmentScope, scan: Scan): void {
  if (ts.isSourceFile(node) || ts.isBlock(node) || ts.isModuleBlock(node)) {
    const child = cloneScope(scope);
    registerStatements(node.statements, child);
    for (const statement of node.statements) visit(statement, child, scan);
    return;
  }
  if (functionWithScope(node)) {
    const child = cloneScope(scope);
    for (const parameter of node.parameters) clearBinding(parameter.name, child);
    for (const parameter of node.parameters) {
      if (parameter.initializer) visit(parameter.initializer, child, scan);
      registerBinding(parameter.name, parameter.initializer, child, false);
      scanDestructure(scan, parameter, child);
    }
    if (node.body) visit(node.body, child, scan);
    return;
  }
  if (ts.isCatchClause(node)) {
    const child = cloneScope(scope);
    if (node.variableDeclaration) clearBinding(node.variableDeclaration.name, child);
    visit(node.block, child, scan);
    return;
  }

  if (ts.isVariableDeclaration(node)) scanDestructure(scan, node, scope);

  if (!scanAccess(node, scope, scan)) ts.forEachChild(node, (child) => visit(child, scope, scan));
}

export function inventoryEnvironmentAccesses(path: string, content: string): readonly EnvironmentAccessOccurrence[] {
  if (!content.includes("process") && !content.includes("globalThis") && !content.includes("\\")) return [];
  const source = ts.createSourceFile(
    path,
    content,
    ts.ScriptTarget.Latest,
    true,
    SCRIPT_KINDS[extension(path)] ?? ts.ScriptKind.TS,
  );
  const output: EnvironmentAccessOccurrence[] = [];

  visit(source, {
    strings: new Map(),
    processBindings: new Set(["process"]),
    globalBindings: new Set(["globalThis"]),
    environmentBindings: new Set(),
  }, { path, source, output });
  return output;
}
