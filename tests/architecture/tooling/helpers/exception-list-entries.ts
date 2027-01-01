import ts from "typescript";

function unwrapListInput(node: ts.Expression): ts.Expression {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isNonNullExpression(node)) return unwrapListInput(node.expression);
  if (ts.isCallExpression(node) && node.expression.getText() === "Object.freeze" && node.arguments.length === 1) {
    return unwrapListInput(node.arguments[0]);
  }
  return node;
}

type ListEntries = {
  print: (node: ts.Node) => string;
  record(owner: readonly string[], entry: ts.Node): void;
};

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

type ListMapper = ts.ArrowFunction | ts.FunctionExpression;
type ListMapping = { method: "map" | "flatMap"; source: ts.Expression; mapper: ts.Expression; call: ts.CallExpression };

function listMapping(node: ts.Node): ListMapping | undefined {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return undefined;
  const { name, expression } = node.expression;
  const [mapper] = node.arguments;
  const method = name.text, source = unwrapListInput(expression);
  if ((method !== "map" && method !== "flatMap") || mapper === undefined) return undefined;
  if (!ts.isArrayLiteralExpression(source) && !ts.isConditionalExpression(source) && !ts.isIdentifier(source)) return undefined;
  return { method, source, mapper: unwrapListInput(mapper), call: node };
}

function hasLiteralListSource(node: ts.Expression): boolean {
  const input = unwrapListInput(node);
  return ts.isArrayLiteralExpression(input)
    || (ts.isConditionalExpression(input) && (hasLiteralListSource(input.whenTrue) || hasLiteralListSource(input.whenFalse)));
}

function readsIndex(node: ts.Node, index: string): boolean {
  if (ts.isTypeNode(node)) return false;
  if (ts.isIdentifier(node) && (node.text === index || node.text === "eval")) {
    const parent = node.parent;
    if ((ts.isPropertyAccessExpression(parent) || ts.isPropertyAssignment(parent)) && parent.name === node) return false;
    return true;
  }
  return ts.forEachChild(node, child => readsIndex(child, index)) === true;
}

function usesPosition(mapper: ListMapper): boolean {
  const [value, index] = mapper.parameters;
  if (index === undefined) return false;
  if (!ts.isIdentifier(index.name)) return true;
  return readsIndex(mapper.body, index.name.text) || (value.initializer !== undefined && readsIndex(value.initializer, index.name.text));
}

function isArrayOutput(node: ts.Expression): boolean {
  const input = unwrapListInput(node);
  if (ts.isConditionalExpression(input)) return isArrayOutput(input.whenTrue) && isArrayOutput(input.whenFalse);
  return ts.isArrayLiteralExpression(input) || listMapping(input) !== undefined;
}

function returnedArray(mapper: ListMapper) {
  if (!ts.isBlock(mapper.body)) return isArrayOutput(mapper.body) ? { body: mapper.body, prefix: [] } : undefined;
  const statements = mapper.body.statements, last = statements.at(-1), prefix = statements.slice(0, -1);
  if (last === undefined || !ts.isReturnStatement(last) || last.expression === undefined || !isArrayOutput(last.expression)
    || !prefix.every(statement => ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const) !== 0)) return undefined;
  return { body: last.expression, prefix };
}

function visitPositionalInput(node: ts.Expression, owner: readonly string[], entries: ListEntries): void {
  const input = unwrapListInput(node);
  if (ts.isConditionalExpression(input)) return visitConditional(input, owner, entries, visitPositionalInput);
  if (!ts.isArrayLiteralExpression(input) || input.elements.some(ts.isSpreadElement)) return entries.record([...owner, "<iterable>"], input);
  for (const [index, member] of input.elements.entries()) {
    if (!ts.isOmittedExpression(member)) entries.record([...owner, "<index " + index + ">"], member);
  }
}

function visitMapping(mapping: ListMapping, owner: readonly string[], entries: ListEntries) {
  const { source, mapper, call, method } = mapping;
  if ((!ts.isArrowFunction(mapper) && !ts.isFunctionExpression(mapper)) || mapper.modifiers?.length
    || mapper.parameters.length > 2 || mapper.parameters.some(parameter => parameter.dotDotDotToken)
    || (ts.isFunctionExpression(mapper) && (mapper.asteriskToken || readsIndex(mapper.body, "arguments")))) {
    return entries.record([...owner, "<iterable>"], call);
  }
  const visitSource = usesPosition(mapper) ? visitPositionalInput : visitIterableInput;
  const result = method === "flatMap" ? returnedArray(mapper) : undefined;
  if (result === undefined) return visitSource(source, [...owner, "<" + method + ">", ...call.arguments.map(entries.print)], entries);
  const mapOwner = [...owner, "<flatMap>", JSON.stringify({
    parameters: mapper.parameters.map(entries.print), prefix: result.prefix.map(entries.print), context: call.arguments.slice(1).map(entries.print),
  })];
  visitSource(source, mapOwner, { ...entries, record(sourceOwner, member) {
    visitIterableInput(result.body, [...sourceOwner, "<member>", entries.print(member)], entries);
  } });
}

function visitIterableInput(node: ts.Expression, owner: readonly string[], entries: ListEntries): void {
  const input = unwrapListInput(node);
  if (ts.isConditionalExpression(input)) return visitConditional(input, owner, entries, visitIterableInput);
  if (ts.isArrayLiteralExpression(input) || isSet(input)) return visitList(input, owner, entries);
  const mapping = listMapping(input);
  if (mapping !== undefined) return visitMapping(mapping, owner, entries);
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
    const mapping = listMapping(node);
    if (mapping !== undefined && hasLiteralListSource(mapping.source)) return visitMapping(mapping, owner, entries);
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
