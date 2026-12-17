import ts from "typescript";

export const MEMBER = ".";

export function calledName(callee: ts.Expression): string | undefined {
  if (ts.isIdentifier(callee)) return callee.text;
  return ts.isPropertyAccessExpression(callee) ? `${MEMBER}${callee.name.text}` : undefined;
}

interface ModuleNames { readonly functions: Set<string>; readonly locals: Set<string>; readonly namespaces: Set<string>; readonly aliases: Map<string, ts.Expression>;
  readonly dynamic: Map<string, readonly [ts.Expression, string]> }

function dynamicSpecifier(value: ts.Expression | undefined): ts.Expression | undefined {
  const call = value !== undefined && ts.isAwaitExpression(value) ? value.expression : value;
  return call !== undefined && ts.isCallExpression(call) && call.expression.kind === ts.SyntaxKind.ImportKeyword ? call.arguments[0] : undefined;
}

function collectImport(clause: ts.ImportClause, names: ModuleNames): void {
  if (clause.isTypeOnly) return;
  if (clause.name !== undefined) names.functions.add(clause.name.text);
  const bindings = clause.namedBindings;
  if (bindings !== undefined && ts.isNamespaceImport(bindings)) names.namespaces.add(bindings.name.text);
  for (const binding of bindings !== undefined && ts.isNamedImports(bindings) ? bindings.elements : []) {
    if (!binding.isTypeOnly) names.functions.add(binding.name.text);
  }
}

function namespaceMember(value: ts.Expression, names: ModuleNames): boolean {
  return ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) && names.namespaces.has(value.expression.text);
}

function collectVariable(name: ts.Identifier, value: ts.Expression | undefined, names: ModuleNames): void {
  if (value !== undefined && (ts.isArrowFunction(value) || ts.isFunctionExpression(value) || ts.isClassExpression(value))) names.functions.add(name.text);
  else if (value !== undefined && (ts.isIdentifier(value) || namespaceMember(value, names))) names.aliases.set(name.text, value);
  else names.locals.add(name.text);
}

function collectBinding(node: ts.BindingElement, name: ts.Identifier, names: ModuleNames): void {
  const declaration = node.parent.parent;
  const source = ts.isVariableDeclaration(declaration) ? declaration.initializer : undefined;
  const exported = node.propertyName !== undefined && ts.isIdentifier(node.propertyName) ? node.propertyName.text : name.text;
  const specifier = dynamicSpecifier(source);
  if (specifier !== undefined) {
    names.functions.add(name.text);
    names.dynamic.set(name.text, [specifier, exported]);
    return;
  }
  if (source === undefined || !ts.isIdentifier(source) || !names.namespaces.has(source.text)) {
    if (!ts.isParameter(declaration)) names.locals.add(name.text);
    return;
  }
  names.aliases.set(name.text, node.propertyName !== undefined && ts.isIdentifier(node.propertyName) ? node.propertyName : name);
}

export function moduleScope(source: ts.SourceFile) {
  const names: ModuleNames = { functions: new Set(), locals: new Set(), namespaces: new Set(), aliases: new Map(), dynamic: new Map() };
  const collect = (node: ts.Node): void => {
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name !== undefined) names.functions.add(node.name.text);
    else if (ts.isImportClause(node)) collectImport(node, names);
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) collectVariable(node.name, node.initializer, names);
    else if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) collectBinding(node, node.name, names);
    ts.forEachChild(node, collect);
  };
  collect(source);
  const resolve = (name: string, seen: ReadonlySet<string> = new Set()): string | undefined => {
    if (names.functions.has(name)) return name;
    const alias = names.aliases.get(name);
    if (alias !== undefined && !seen.has(name)) return ts.isIdentifier(alias) && alias.text !== name ? resolve(alias.text, new Set([...seen, name])) : calledName(alias);
    return names.locals.has(name) ? undefined : name;
  };
  return { resolve, dynamic: names.dynamic, declares: (name: string) => names.functions.has(name) || names.aliases.has(name) };
}
