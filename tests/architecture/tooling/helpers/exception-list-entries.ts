import ts from "typescript";

function unwrapListInput(node: ts.Expression): ts.Expression {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) return unwrapListInput(node.expression);
  if (ts.isCallExpression(node) && node.expression.getText() === "Object.freeze" && node.arguments.length === 1) {
    return unwrapListInput(node.arguments[0]);
  }
  return node;
}

type ListEntries = { print(node: ts.Node): string; record(owner: readonly string[], entry: ts.Node): void };

function bindingNames(name: ts.BindingName): string[] {
  return ts.isIdentifier(name) ? [name.text] : name.elements.flatMap(element => ts.isBindingElement(element) ? bindingNames(element.name) : []);
}

function visitConditional(node: ts.ConditionalExpression, owner: readonly string[], entries: ListEntries,
  visitArm: (node: ts.Expression, owner: readonly string[], entries: ListEntries) => void): void {
  const condition = unwrapListInput(node.condition);
  const guard = entries.print(condition);
  visitList(condition, [...owner, "<condition>"], entries);
  visitArm(node.whenTrue, [...owner, "<when " + guard + ">"], entries);
  visitArm(node.whenFalse, [...owner, "<unless " + guard + ">"], entries);
}

function isSet(node: ts.Node): node is ts.NewExpression {
  return ts.isNewExpression(node) && node.expression.getText() === "Set";
}

function visitIterableInput(node: ts.Expression, owner: readonly string[], entries: ListEntries): void {
  const input = unwrapListInput(node);
  if (ts.isConditionalExpression(input)) return visitConditional(input, owner, entries, visitIterableInput);
  if (ts.isArrayLiteralExpression(input) || isSet(input)) return visitList(input, owner, entries);
  entries.record([...owner, "<iterable>"], input);
}

function visitArray(node: ts.ArrayLiteralExpression, owner: readonly string[], entries: ListEntries) {
  for (const element of node.elements) {
    if (ts.isSpreadElement(element)) visitIterableInput(element.expression, owner, entries);
    else entries.record(owner, element);
  }
}

function visitBinding({ name, propertyName, initializer }: ts.BindingElement, owner: readonly string[], entries: ListEntries) {
  const binding = [...owner, ...bindingNames(name)];
  if (propertyName && ts.isComputedPropertyName(propertyName)) visitList(propertyName.expression, [...binding, "<computed name>"], entries);
  visitList(name, binding, entries);
  if (initializer) visitList(initializer, [...binding, "<default>"], entries);
}

function visitList(node: ts.Node, owner: readonly string[], entries: ListEntries): void {
  if (ts.isFunctionLike(node) || ts.isClassLike(node)) return;
  if (ts.isBindingElement(node)) return visitBinding(node, owner, entries);
  if (ts.isPropertyAssignment(node)) {
    if (ts.isComputedPropertyName(node.name)) visitList(node.name.expression, [...owner, "<computed name>"], entries);
    return visitList(node.initializer, [...owner, node.name.getText()], entries);
  }
  if (ts.isArrayLiteralExpression(node)) return visitArray(node, owner, entries);
  if (isSet(node)) {
    for (const arg of node.arguments ?? []) visitIterableInput(arg, owner, entries);
    return;
  }
  if (ts.isCallExpression(node) && unwrapListInput(node) === node) {
    visitList(node.expression, [...owner, "<callee>"], entries);
    node.arguments.forEach((arg, index) => visitList(arg, [...owner, "<argument " + (index + 1) + ">"], entries));
    return;
  }
  if (ts.isConditionalExpression(node)) return visitConditional(node, owner, entries, visitList);
  ts.forEachChild(node, child => visitList(child, owner, entries));
}

export function listEntries(path: string, source: string) {
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const counts = new Map<string, number>();
  const printer = ts.createPrinter({ removeComments: true });
  const print = (node: ts.Node) => printer.printNode(ts.EmitHint.Unspecified, node, tree);
  const entries: ListEntries = { print, record(owner, entry) {
    const key = JSON.stringify(["list", ...owner, print(entry)]);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  } };
  for (const statement of tree.statements) {
    if (ts.isExportAssignment(statement)) visitList(statement.expression, ["default"], entries);
    if (!ts.isVariableStatement(statement)) continue;
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (ts.isIdentifier(name) && path.endsWith("/reviewed-catch-defaults.ts") && name.text === "REVIEWED_CATCH_DEFAULTS") continue;
      const owner = ts.isIdentifier(name) ? [name.text] : ["<binding value>", ...bindingNames(name)];
      if (!ts.isIdentifier(name)) visitList(name, ["<binding defaults>"], entries);
      if (initializer) visitList(initializer, owner, entries);
    }
  }
  return counts;
}
