import ts from "typescript";

export function expressionPath(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (expression.kind === ts.SyntaxKind.ThisKeyword) return "this";
  if (!ts.isPropertyAccessExpression(expression)) return undefined;
  const parent = expressionPath(expression.expression);
  return parent === undefined ? undefined : `${parent}.${expression.name.text}`;
}

export function findNodes<T extends ts.Node>(root: ts.Node, isMatch: (node: ts.Node) => node is T): T[] {
  const found: T[] = [];
  const visit = (node: ts.Node): void => {
    if (isMatch(node)) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

export function callSites(root: ts.Node, path: string): ts.CallExpression[] {
  return findNodes(root, (node): node is ts.CallExpression => ts.isCallExpression(node) && expressionPath(node.expression) === path);
}

function callHasArguments(call: ts.CallExpression, args: readonly string[]): boolean {
  return call.arguments.length === args.length && args.every((arg, index) => call.arguments[index]?.getText() === arg);
}

export function methodNamed(root: ts.Node, name: string): ts.MethodDeclaration | undefined {
  return findNodes(root, (node): node is ts.MethodDeclaration => ts.isMethodDeclaration(node)
    && ts.isIdentifier(node.name) && node.name.text === name)[0];
}

function propertyValue(expression: ts.Expression | undefined, name: string): ts.Expression | undefined {
  if (expression === undefined || !ts.isObjectLiteralExpression(expression)) return undefined;
  const property = expression.properties.find((entry) => ts.isPropertyAssignment(entry)
    && ((ts.isIdentifier(entry.name) || ts.isStringLiteralLike(entry.name)) && entry.name.text === name));
  return property !== undefined && ts.isPropertyAssignment(property) ? property.initializer : undefined;
}

function returnKind(statement: ts.ReturnStatement): string | undefined {
  if (statement.expression === undefined) return undefined;
  const kind = propertyValue(statement.expression, "kind");
  return kind !== undefined && ts.isStringLiteralLike(kind) ? kind.text : undefined;
}

export function isDescendant(node: ts.Node, ancestor: ts.Node): boolean {
  for (let current: ts.Node | undefined = node; current !== undefined; current = current.parent) {
    if (current === ancestor) return true;
  }
  return false;
}

export function hasCheckedSingleSettlement(dispatch: ts.Node): boolean {
  const calls = callSites(dispatch, "options.scope.client.executeCommand");
  return calls.length === 1 && calls.every((call) => {
    if (!callHasArguments(call, ["request"]) || !ts.isAwaitExpression(call.parent)) return false;
    const checked = call.parent.parent;
    if (!ts.isCallExpression(checked) || expressionPath(checked.expression) !== "checkedCommandResult"
      || checked.arguments[0]?.getText() !== "request" || checked.arguments[1] !== call.parent) return false;
    const settled = checked.parent;
    return ts.isCallExpression(settled) && expressionPath(settled.expression) === "this.settle"
      && callHasArguments(settled, ["request", checked.getText(), "options"])
      && ts.isAwaitExpression(settled.parent);
  });
}

export function hasOrderedBulkSettlement(dispatch: ts.Node): boolean {
  const calls = callSites(dispatch, "options.scope.client.executeBulkCommand");
  if (calls.length !== 1) return false;
  const call = calls[0];
  if (!callHasArguments(call, ["request"]) || !ts.isAwaitExpression(call.parent)) return false;
  const checked = call.parent.parent;
  if (!ts.isCallExpression(checked) || expressionPath(checked.expression) !== "checkedBulkCommandResult"
    || checked.arguments[0]?.getText() !== "request" || checked.arguments[1] !== call.parent) return false;
  const reply = findNodes(dispatch, (node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node)
    && ts.isIdentifier(node.name) && node.name.text === "reply" && node.initializer === checked)[0];
  if (reply === undefined) return false;
  return findNodes(dispatch, ts.isForOfStatement).some(settlesBulkEntries);
}

function settlesBulkEntries(loop: ts.ForOfStatement): boolean {
  if (!ts.isVariableDeclarationList(loop.initializer) || !ts.isCallExpression(loop.expression)
    || expressionPath(loop.expression.expression) !== "commands.entries" || loop.expression.arguments.length !== 0) return false;
  const binding = loop.initializer.declarations[0]?.name;
  if (binding === undefined || !ts.isArrayBindingPattern(binding)) return false;
  const index = binding.elements[0];
  const command = binding.elements[1];
  if (index === undefined || command === undefined || !ts.isBindingElement(index) || !ts.isBindingElement(command)
    || !ts.isIdentifier(index.name) || !ts.isIdentifier(command.name)) return false;
  const indexName = index.name.text;
  const commandName = command.name.text;
  return settlesChild(loop.statement, indexName, commandName);
}

function settlesChild(statement: ts.Statement, indexName: string, commandName: string): boolean {
  const child = findNodes(statement, (node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node)
    && ts.isIdentifier(node.name) && node.name.text === "child" && node.initializer !== undefined
    && ts.isElementAccessExpression(node.initializer) && expressionPath(node.initializer.expression) === "reply.results"
    && node.initializer.argumentExpression?.getText() === indexName)[0];
  if (child === undefined) return false;
  return callSites(statement, "outcomes.push").some((push) => {
    const result = push.arguments[0];
    if (result === undefined || !ts.isConditionalExpression(result)
      || result.condition.getText() !== `${child.name.getText()} === undefined`) return false;
    const refusal = result.whenTrue;
    const settled = result.whenFalse;
    if (!ts.isCallExpression(refusal) || expressionPath(refusal.expression) !== "this.refuse"
      || !callHasArguments(refusal, [`${commandName}.commandId`, '"not-attempted"'])
      || !ts.isAwaitExpression(settled) || !ts.isCallExpression(settled.expression)
      || expressionPath(settled.expression.expression) !== "this.settle") return false;
    return callHasArguments(settled.expression, [commandName, child.name.getText(), "options"]);
  });
}

function isStateComparison(expression: ts.Expression, state: string): expression is ts.BinaryExpression {
  return ts.isBinaryExpression(expression)
    && expression.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
    && expressionPath(expression.left) === "readback.state"
    && ts.isStringLiteralLike(expression.right) && expression.right.text === state;
}

export function hasRequiredReadbackSettlement(settle: ts.Node): boolean {
  const readbacks = callSites(settle, "options.readback");
  const awaitedReadback = readbacks.find((call) => callHasArguments(call, ["request", "reply", "options.scope"])
    && ts.isAwaitExpression(call.parent)
    && ts.isVariableDeclaration(call.parent.parent)
    && ts.isIdentifier(call.parent.parent.name) && call.parent.parent.name.text === "readback");
  if (readbacks.length !== 1 || awaitedReadback === undefined) return false;
  const declaration = awaitedReadback.parent.parent;
  if (!ts.isVariableDeclaration(declaration) || !ts.isVariableStatement(declaration.parent.parent)) return false;
  const statement = declaration.parent.parent;
  const tryBlocks = findNodes(settle, (node): node is ts.TryStatement => ts.isTryStatement(node)
    && isDescendant(statement, node.tryBlock));
  if (tryBlocks.length !== 1 || statement.parent !== tryBlocks[0].tryBlock) return false;
  return checksReadbackBranches(settle, tryBlocks[0].tryBlock, statement);
}

function checksReadbackBranches(settle: ts.Node, readbackBlock: ts.Block, statement: ts.VariableStatement): boolean {
  const branches = readbackBlock.statements.filter((node): node is ts.IfStatement => ts.isIfStatement(node));
  const matched = branches.filter((node) => isStateComparison(node.expression, "matched"));
  const conflicts = branches.filter((node) => isStateComparison(node.expression, "conflict"));
  if (matched.length !== 1 || conflicts.length !== 1) return false;
  const matchedBranch = matched[0];
  const conflictBranch = conflicts[0];
  const statements = readbackBlock.statements;
  if (statements.indexOf(matchedBranch) <= statements.indexOf(statement)
    || statements.indexOf(conflictBranch) <= statements.indexOf(statement)) return false;
  return checksReadbackReturns(settle, readbackBlock, matchedBranch, conflictBranch);
}

function checksReadbackReturns(
  settle: ts.Node, readbackBlock: ts.Block, matchedBranch: ts.IfStatement, conflictBranch: ts.IfStatement,
): boolean {
  const returns = findNodes(settle, (node): node is ts.ReturnStatement => ts.isReturnStatement(node));
  const confirmed = returns.filter((statement) => returnKind(statement) === "confirmed");
  const conflictReturns = findNodes(conflictBranch.thenStatement, (node): node is ts.ReturnStatement => ts.isReturnStatement(node))
    .filter((statement) => returnKind(statement) === "conflict");
  const readbackReturns = findNodes(readbackBlock, (node): node is ts.ReturnStatement => ts.isReturnStatement(node));
  const uncertain = readbackReturns.filter((statement) => returnKind(statement) === "uncertain");
  return confirmed.length === 1 && isDescendant(confirmed[0], matchedBranch.thenStatement)
    && propertyValue(confirmed[0].expression, "readback")?.getText() === "readback.evidence"
    && conflictReturns.length === 1 && isDescendant(conflictReturns[0], conflictBranch.thenStatement)
    && propertyValue(conflictReturns[0].expression, "readback")?.getText() === "readback.evidence"
    && uncertain.length === 1 && !isDescendant(uncertain[0], matchedBranch.thenStatement)
    && !isDescendant(uncertain[0], conflictBranch.thenStatement);
}

export function isRunBindingDelegation(source: ts.SourceFile): boolean {
  const submit = methodNamed(source, "submit");
  const binding = submit?.parameters[1];
  const bindingType = binding?.type;
  if (submit === undefined || binding === undefined || !ts.isIdentifier(binding.name)
    || bindingType === undefined || !ts.isTypeReferenceNode(bindingType) || !ts.isIdentifier(bindingType.typeName)
    || bindingType.typeName.text !== "DashboardCommandBinding") return false;
  return delegatesSubmit(submit);
}

function delegatesSubmit(submit: ts.MethodDeclaration): boolean {
  const options = findNodes(submit, (node): node is ts.VariableDeclaration => ts.isVariableDeclaration(node)
    && ts.isIdentifier(node.name) && node.name.text === "options" && node.initializer !== undefined
    && ts.isObjectLiteralExpression(node.initializer))[0];
  if (options === undefined || options.initializer === undefined || !ts.isObjectLiteralExpression(options.initializer)) return false;
  const scope = propertyValue(options.initializer, "scope");
  if (scope === undefined || expressionPath(scope) !== "binding.scope") return false;
  const readback = propertyValue(options.initializer, "readback");
  if (readback === undefined || !ts.isArrowFunction(readback)
    || !callSites(readback, "verifyRunLaunchReadback").some((call) => callHasArguments(call, ["client", "request", "reply", "plan"]))) return false;
  const hasRetainedLookup = callSites(submit, "binding.executor.retainedAttempts").length === 1;
  const delegated = findNodes(submit, (node): node is ts.ConditionalExpression => ts.isConditionalExpression(node)).some((choice) => {
    if (choice.condition.getText() !== "retained === undefined" || !ts.isCallExpression(choice.whenTrue)
      || !ts.isCallExpression(choice.whenFalse) || expressionPath(choice.whenTrue.expression) !== "binding.executor.execute"
      || expressionPath(choice.whenFalse.expression) !== "binding.executor.replay") return false;
    return callHasArguments(choice.whenTrue, ["command", "options"])
      && callHasArguments(choice.whenFalse, ["command.commandId", "options"]);
  });
  return hasRetainedLookup && delegated;
}
