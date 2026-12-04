import ts from "typescript";

export const FUNCTION_LINE_BUDGET = 200;
export type Measurements = Record<"files" | "functions" | "classes", Map<string, number>>;

interface FrozenDeclarations {
  readonly functions: Readonly<Record<string, number>>;
  readonly classes: Readonly<Record<string, number>>;
}

type Method = ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.SetAccessorDeclaration | ts.ConstructorDeclaration;

function isMethod(node: ts.Node): node is Method {
  return ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) || ts.isConstructorDeclaration(node);
}

function isCallableField(node: ts.Node): node is ts.PropertyDeclaration {
  if (!ts.isPropertyDeclaration(node)) return false;
  let value = node.initializer;
  while (value && (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) ||
    ts.isTypeAssertionExpression(value) || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value))) {
    value = value.expression;
  }
  return value !== undefined && (ts.isArrowFunction(value) || ts.isFunctionExpression(value));
}

function methodName(node: Method | ts.PropertyDeclaration, source: ts.SourceFile): string {
  if (ts.isConstructorDeclaration(node)) return "constructor";
  const prefix = ts.isGetAccessorDeclaration(node) ? "get " : ts.isSetAccessorDeclaration(node) ? "set " : "";
  const qualifier = node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.StaticKeyword) ? "static " : "";
  return qualifier + prefix + node.name.getText(source);
}

function declarationName(
  node: ts.ClassLikeDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.FunctionDeclaration,
  parent: ts.Node,
  source: ts.SourceFile,
): string {
  if (node.name) return node.name.getText(source);
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
    return parent.name.getText(source);
  }
  return "<anonymous>";
}

function measureDeclarations(
  source: ts.SourceFile,
  path: string,
  measureFunctions: boolean,
  measured: Measurements,
): void {
  const labels = new Map<string, number>();
  let scope = "";
  let parent: ts.Node = source;

  function qualify(scope: string, name: string): string {
    const key = scope ? `${scope}.${name}` : `${path}#${name}`;
    const occurrence = (labels.get(key) ?? 0) + 1;
    labels.set(key, occurrence);
    return occurrence === 1 ? key : `${key}[${occurrence}]`;
  }

  function visit(node: ts.Node): void {
    const enclosingScope = scope;
    const enclosingNode = parent;
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      scope = qualify(scope, declarationName(node, parent, source));
      const methods = new Set(node.members.filter(member => isMethod(member) || isCallableField(member))
        .map(member => methodName(member, source)));
      measured.classes.set(scope, methods.size);
    } else if ((isMethod(node) || ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)) && node.body) {
      const name = isMethod(node) ? methodName(node, source) : declarationName(node, parent, source);
      scope = qualify(scope, name);
      if (measureFunctions) {
        const first = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
        const last = source.getLineAndCharacterOfPosition(node.getEnd() - 1).line;
        measured.functions.set(scope, last - first + 1);
      }
    }
    parent = node;
    ts.forEachChild(node, visit);
    scope = enclosingScope;
    parent = enclosingNode;
  }
  visit(source);
}

export function measureSizes(
  sources: Iterable<readonly [string, string]>,
  baseline?: FrozenDeclarations,
  parseSource = ts.createSourceFile,
): Measurements {
  const measured: Measurements = { files: new Map(), functions: new Map(), classes: new Map() };
  const frozenDeclarations = baseline ? [...Object.keys(baseline.functions), ...Object.keys(baseline.classes)] : [];
  for (const [path, text] of sources) {
    const lines = text.split("\n").length - Number(text.endsWith("\n") || text === "");
    measured.files.set(path, lines);
    const measureFunctions = /^(?:src|scripts)\//u.test(path);
    // TypeScript can count line breaks that do not contribute to the file's physical line total.
    const canExceedFunctionBudget = measureFunctions && (lines > FUNCTION_LINE_BUDGET || /[\r\u2028\u2029]/u.test(text));
    const declarationPrefix = `${path}#`;
    if (!canExceedFunctionBudget && !/\bclass\b/u.test(text) && !text.includes("\\u") &&
      !frozenDeclarations.some(key => key.startsWith(declarationPrefix))) continue;
    const source = parseSource(path, text, ts.ScriptTarget.Latest, false);
    measureDeclarations(source, path, measureFunctions, measured);
  }
  return measured;
}
