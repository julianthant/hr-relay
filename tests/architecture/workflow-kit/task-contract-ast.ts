import ts from "typescript";

export const FACTORY_OWNER = "src/models/task/task-contract.ts";

function taskSymbol(checker: ts.TypeChecker, node: ts.Node, seen = new Set<ts.Symbol>()): ts.Symbol | undefined {
  let symbol = checker.getSymbolAtLocation(node);
  if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = checker.getAliasedSymbol(symbol);
  if (symbol === undefined || seen.has(symbol)) return undefined;
  seen.add(symbol);
  if (symbol.declarations?.some(declaration => declaration.getSourceFile().fileName.replaceAll("\\", "/").endsWith(`/${FACTORY_OWNER}`))) return symbol;
  for (const declaration of symbol.declarations ?? []) {
    if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
      const resolved = taskSymbol(checker, declaration.initializer, seen);
      if (resolved !== undefined) return resolved;
    }
  }
  return undefined;
}

function canonicalFactory(checker: ts.TypeChecker, node: ts.Node): boolean {
  return taskSymbol(checker, node)?.name === "defineTaskContract";
}

function objectExpression(node: ts.Expression): boolean {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return ts.isObjectLiteralExpression(node);
}

function contractType(type: ts.TypeNode, source: ts.SourceFile, checker: ts.TypeChecker): boolean {
  return /\b(?:Sealed\w*Contract|(?:Read|Prepare|Commit|Any)TaskContract)\b/u.test(type.getText(source))
    || type.getText(source).includes("__sealed")
    || ts.isTypeReferenceNode(type) && /Contract$/u.test(taskSymbol(checker, type.typeName)?.name ?? "");
}

function typedContractObject(node: ts.Node, source: ts.SourceFile, checker: ts.TypeChecker): boolean {
  if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
    return objectExpression(node.expression) && contractType(node.type, source, checker);
  }
  return ts.isVariableDeclaration(node) && node.initializer !== undefined && objectExpression(node.initializer)
    && node.type !== undefined && ts.isTypeReferenceNode(node.type)
    && /Contract$/u.test(taskSymbol(checker, node.type.typeName)?.name ?? "");
}

export function isContractSource(path: string, source: ts.SourceFile, checker: ts.TypeChecker): boolean {
  if (path === FACTORY_OWNER) return true;
  function visit(node: ts.Node): true | undefined {
    if (ts.isCallExpression(node) && canonicalFactory(checker, node.expression)) return true;
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === "__sealed") return true;
    if (typedContractObject(node, source, checker)) return true;
    if (ts.isObjectLiteralExpression(node)) {
      const names = new Set(node.properties.filter(ts.isPropertyAssignment).map(property => property.name.getText(source)));
      if (["id", "effect", "input", "output", "errorCodes"].every(name => names.has(name))) return true;
    }
    return ts.forEachChild(node, visit);
  }
  return visit(source) === true;
}

export function contractAstIssues(path: string, source: ts.SourceFile, checker: ts.TypeChecker): readonly string[] {
  const issues: string[] = [];
  const factoryOwner = path === FACTORY_OWNER;
  function inspectSeal(node: ts.Node): void {
    if (ts.isPropertyAssignment(node)
      && node.name.getText(source) === "__sealed" && node.initializer.kind === ts.SyntaxKind.TrueKeyword) {
      issues.push(`${path}: only defineTaskContract may mint a sealed contract`);
    }
    if (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) {
      const typeText = node.type.getText(source);
      if (/\b(?:Sealed\w*Contract|(?:Read|Prepare|Commit)TaskContract)\b/u.test(typeText)
        || typeText.includes("__sealed")) {
        issues.push(`${path}: structural cast cannot forge a sealed task contract`);
      }
    }
  }
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.expression.getText(source) === "z" && node.expression.name.text === "object") {
      issues.push(`${path}: task boundaries must use z.strictObject`);
    }
    if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ts.isIdentifier(node.expression) && node.expression.text === "require")) {
      issues.push(`${path}: contract modules cannot use dynamic imports or require`);
    }
    if (!factoryOwner) inspectSeal(node);
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!factoryOwner) inspectMints(path, source, checker, issues);
  return issues;
}

function inspectMints(path: string, source: ts.SourceFile, checker: ts.TypeChecker, issues: string[]): void {
  function minted(expression: ts.Expression, seen = new Set<ts.Symbol>()): boolean {
    while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression) || ts.isSatisfiesExpression(expression)) expression = expression.expression;
    if (ts.isCallExpression(expression)) return canonicalFactory(checker, expression.expression);
    if (!ts.isIdentifier(expression)) return false;
    let symbol = checker.getSymbolAtLocation(expression);
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = checker.getAliasedSymbol(symbol);
    if (symbol === undefined || seen.has(symbol)) return false;
    seen.add(symbol);
    return symbol.declarations?.some(declaration => ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined && minted(declaration.initializer, seen)) === true;
  }
  function inspectObject(node: ts.ObjectLiteralExpression): void {
    const names = new Set(node.properties.filter(ts.isPropertyAssignment).map(property => property.name.getText(source)));
    if (names.has("__sealed") || ["id", "effect", "input", "output", "errorCodes"].every(name => names.has(name))) {
      let argument: ts.Node = node;
      while (ts.isParenthesizedExpression(argument.parent) || ts.isAsExpression(argument.parent) || ts.isTypeAssertionExpression(argument.parent) || ts.isSatisfiesExpression(argument.parent)) argument = argument.parent;
      if (!ts.isCallExpression(argument.parent) || !canonicalFactory(checker, argument.parent.expression)) issues.push(`${path}: task declaration has no canonical defineTaskContract mint`);
    }
  }
  function inspect(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.initializer !== undefined && node.type !== undefined
      && contractType(node.type, source, checker) && !minted(node.initializer)) issues.push(`${path}: task declaration has no canonical defineTaskContract mint`);
    if ((ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node))
      && contractType(node.type, source, checker) && !minted(node.expression)) issues.push(`${path}: task declaration has no canonical defineTaskContract mint`);
    if (ts.isObjectLiteralExpression(node)) inspectObject(node);
    ts.forEachChild(node, inspect);
  }
  inspect(source);
}
