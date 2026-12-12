import ts from "typescript";

type TimerKind = "setInterval" | "setTimeout";

function timerName(name: string | undefined): TimerKind | undefined { return name === "setInterval" || name === "setTimeout" ? name : undefined; }

function timersModule(node: ts.Expression): boolean {
  return ts.isStringLiteral(node) && /^(?:node:)?timers(?:\/promises)?$/u.test(node.text);
}

export function declarationOf(expression: ts.Expression, checker: ts.TypeChecker): ts.Declaration | undefined {
  const reference = ts.isPropertyAccessExpression(expression) ? expression.name : expression;
  const symbol = checker.getSymbolAtLocation(reference);
  return symbol?.valueDeclaration ?? symbol?.declarations?.[0];
}

function isGlobalReceiver(expression: ts.Expression): boolean {
  return ts.isIdentifier(expression) && ["globalThis", "global", "window"].includes(expression.text);
}

export function registrationKind(expression: ts.Expression, checker: ts.TypeChecker, seen = new Set<ts.Node>()): TimerKind | undefined {
  if (seen.has(expression)) return undefined;
  seen.add(expression);
  if (ts.isIdentifier(expression)) return identifierTimer(expression, checker, seen);
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    const member = ts.isPropertyAccessExpression(expression) ? expression.name : expression.argumentExpression;
    if (!ts.isIdentifier(member) && !ts.isStringLiteral(member)) return undefined;
    const receiver = expression.expression;
    if (ts.isIdentifier(receiver) && timerReceiver(receiver, checker)) return timerName(member.text);
  }
  return undefined;
}

function timerReceiver(receiver: ts.Identifier, checker: ts.TypeChecker): boolean {
  const binding = checker.getSymbolAtLocation(receiver)?.declarations?.[0];
  return isGlobalReceiver(receiver) || (binding !== undefined && (
    ts.isNamespaceImport(binding) && timersModule(binding.parent.parent.moduleSpecifier)
    || ts.isImportClause(binding) && timersModule(binding.parent.moduleSpecifier)
  ));
}

function identifierTimer(expression: ts.Identifier, checker: ts.TypeChecker, seen: Set<ts.Node>): TimerKind | undefined {
  const declaration = declarationOf(expression, checker);
  if (declaration === undefined || declaration.getSourceFile().isDeclarationFile) return timerName(expression.text);
  if (ts.isImportSpecifier(declaration) && timersModule(declaration.parent.parent.parent.moduleSpecifier)) {
    return timerName((declaration.propertyName ?? declaration.name).text);
  }
  if ((ts.isVariableDeclaration(declaration) || ts.isParameter(declaration)) && declaration.initializer !== undefined) {
    return registrationKind(declaration.initializer, checker, seen);
  }
  return destructuredTimer(declaration);
}

function destructuredTimer(declaration: ts.Declaration): TimerKind | undefined {
  if (ts.isBindingElement(declaration) && ts.isObjectBindingPattern(declaration.parent)
    && ts.isVariableDeclaration(declaration.parent.parent)) {
    const initializer = declaration.parent.parent.initializer;
    const member = declaration.propertyName ?? declaration.name;
    if (initializer !== undefined && isGlobalReceiver(initializer)
      && (ts.isIdentifier(member) || ts.isStringLiteral(member))) return timerName(member.text);
  }
  return undefined;
}

export function timerSite(call: ts.CallExpression): string {
  for (let node: ts.Node | undefined = call.parent; node !== undefined; node = node.parent) {
    if (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)
      || ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) {
      if (node.name !== undefined) return node.name.getText();
    }
  }
  return "<module>";
}

export function isLoop(node: ts.Node): boolean {
  return ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node)
    || ts.isWhileStatement(node) || ts.isDoStatement(node);
}

function forwardingParameter(call: ts.CallExpression, index: number, checker: ts.TypeChecker): ts.ParameterDeclaration | undefined {
  const callback = call.arguments[index];
  const parameter = callback === undefined ? undefined : declarationOf(callback, checker);
  if (parameter === undefined || !ts.isParameter(parameter)) return undefined;
  const wrapper = parameter.parent;
  if (!isForwardingWrapper(wrapper)) return undefined;
  for (let node: ts.Node = call.parent; !ts.isSourceFile(node); node = node.parent) {
    if (ts.isFunctionLike(node)) return node === wrapper ? parameter : undefined;
    if (isLoop(node)) return undefined;
  }
  return undefined;
}

function isForwardingWrapper(wrapper: ts.Node): boolean {
  return ts.isFunctionDeclaration(wrapper) || ts.isMethodDeclaration(wrapper)
    || ((ts.isArrowFunction(wrapper) || ts.isFunctionExpression(wrapper))
      && (ts.isVariableDeclaration(wrapper.parent) || ts.isPropertyAssignment(wrapper.parent)
        || ts.isPropertyDeclaration(wrapper.parent)));
}

export function includeForwardingSites(
  timeouts: Map<ts.CallExpression, number>,
  callers: ReadonlyMap<ts.Node, readonly ts.CallExpression[]>,
  checker: ts.TypeChecker,
): void {
  const backingCalls = new Set<ts.CallExpression>();

  for (const [call, callbackIndex] of timeouts) {
    const parameter = forwardingParameter(call, callbackIndex, checker);
    if (parameter === undefined) continue;
    const sites = callers.get(parameter.parent);
    if (sites === undefined || sites.includes(call)) continue;
    backingCalls.add(call);
    const index = parameter.parent.parameters.indexOf(parameter);
    for (const site of sites) if (!timeouts.has(site)) timeouts.set(site, index);
  }
  for (const call of backingCalls) timeouts.delete(call);
}

export function callable(expression: ts.Expression, checker: ts.TypeChecker, seen = new Set<ts.Node>()): ts.FunctionLikeDeclaration | undefined {
  if (seen.has(expression)) return undefined;
  seen.add(expression);
  if (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression)) return expression;
  if (ts.isCallExpression(expression) && ts.isPropertyAccessExpression(expression.expression)
    && expression.expression.name.text === "bind") return callable(expression.expression.expression, checker, seen);
  const declaration = declarationOf(expression, checker);
  if (declaration === undefined || declaration.getSourceFile() !== expression.getSourceFile()) return undefined;
  if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) return declaration;
  const initializer = callbackInitializer(declaration);
  return initializer === undefined ? undefined : callable(initializer, checker, seen);
}

function callbackInitializer(declaration: ts.Declaration): ts.Expression | undefined {
  if (ts.isVariableDeclaration(declaration) || ts.isPropertyDeclaration(declaration) || ts.isPropertyAssignment(declaration)) {
    return declaration.initializer;
  }
  return undefined;
}

function walkExecution(
  entry: ts.Node,
  checker: ts.TypeChecker,
  onCall: (call: ts.CallExpression) => void,
  onFollow?: (fn: ts.FunctionLikeDeclaration) => void,
): void {
  const seen = new Set<ts.Node>();
  const followed = new Set<ts.Expression>();
  const follow = (expression: ts.Expression): void => {
    if (followed.has(expression)) return;
    followed.add(expression);
    const fn = callable(expression, checker);
    if (fn?.body !== undefined) {
      onFollow?.(fn);
      visit(fn.body);
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionLike(node)) {
      if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) follow(node);
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);
    if (ts.isCallExpression(node)) {
      onCall(node);
      follow(node.expression);
      for (const argument of node.arguments) follow(argument);
    }
    ts.forEachChild(node, visit);
  };
  if (ts.isExpression(entry)) follow(entry);
  visit(entry);
}

function timeoutHandle(call: ts.CallExpression, checker: ts.TypeChecker): ts.Symbol | undefined {
  const owner = call.parent;
  if (ts.isVariableDeclaration(owner) && owner.initializer === call) return checker.getSymbolAtLocation(owner.name);
  if (ts.isBinaryExpression(owner) && owner.operatorToken.kind === ts.SyntaxKind.EqualsToken && owner.right === call) {
    return checker.getSymbolAtLocation(owner.left);
  }
  return undefined;
}

export function findRepeatedTimeouts(
  timeouts: ReadonlyMap<ts.CallExpression, number>,
  loops: readonly ts.Node[],
  checker: ts.TypeChecker,
): ReadonlySet<ts.CallExpression> {
  const repeated = new Set<ts.CallExpression>();
  for (const loop of loops) {
    walkExecution(loop, checker, call => { if (timeouts.has(call)) repeated.add(call); });
  }
  const recursion = new Map<ts.Node, ReadonlySet<ts.CallExpression>>();
  for (const [timeout, callbackIndex] of timeouts) {
    const callback = timeout.arguments[callbackIndex];
    const handle = timeoutHandle(timeout, checker);
    if (callback !== undefined) {
      walkExecution(callback, checker, call => {
        const target = call.expression;
        if (call === timeout || (handle !== undefined && ts.isPropertyAccessExpression(target)
          && target.name.text === "refresh" && checker.getSymbolAtLocation(target.expression) === handle)) {
          repeated.add(timeout);
        }
      });
    }
    if (repeated.has(timeout)) continue;
    for (let node: ts.Node | undefined = timeout.parent; node !== undefined; node = node.parent) {
      if (!ts.isFunctionLike(node) || !("body" in node) || node.body === undefined) continue;
      if (!recursion.has(node)) {
        const reached = new Set<ts.CallExpression>();
        let recursive = false;
        walkExecution(node.body, checker, call => { if (timeouts.has(call)) reached.add(call); }, fn => {
          if (fn === node) recursive = true;
        });
        recursion.set(node, recursive ? reached : new Set());
      }
      if (recursion.get(node)?.has(timeout)) {
        repeated.add(timeout);
        break;
      }
    }
  }
  return repeated;
}
