import ts from "typescript";
import { propertyText, unwrapped, walkSource } from "./runner-source-ast.js";

type StaticSpecifier = (expression: ts.Expression) => string | undefined;

interface PackedBindingSource {
  readonly node: ts.Node;
  readonly expression: ts.Expression;
}

interface PackedBindings {
  readonly bindings: Map<string, PackedBindingSource[]>;
  readonly assignments: Map<string, Map<string, PackedBindingSource[]>>;
}

function addPackedBinding(packed: PackedBindings, name: string, binding: PackedBindingSource): void {
  const current = packed.bindings.get(name) ?? [];
  current.push(binding);
  packed.bindings.set(name, current);
}

function addPackedAssignment(
  packed: PackedBindings,
  name: string,
  property: string,
  binding: PackedBindingSource,
): void {
  const properties = packed.assignments.get(name) ?? new Map<string, PackedBindingSource[]>();
  const current = properties.get(property) ?? [];
  current.push(binding);
  properties.set(property, current);
  packed.assignments.set(name, properties);
}

function collectPackedBindings(source: ts.SourceFile, staticSpecifier: StaticSpecifier): PackedBindings {
  const packed: PackedBindings = { bindings: new Map(), assignments: new Map() };
  walkSource(source, (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer !== undefined) {
      addPackedBinding(packed, node.name.text, { node, expression: node.initializer });
    }
    if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
    const { left, right: expression } = node;
    if (ts.isIdentifier(left)) {
      addPackedBinding(packed, left.text, { node, expression });
    } else if ((ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left))
      && ts.isIdentifier(left.expression)) {
      const property = propertyText(left, staticSpecifier);
      if (property !== undefined) addPackedAssignment(packed, left.expression.text, property, { node, expression });
    }
  });
  return packed;
}

export function packedPropertyName(name: ts.PropertyName, staticSpecifier: StaticSpecifier): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return ts.isComputedPropertyName(name) ? staticSpecifier(name.expression) : undefined;
}

interface PackedQuery {
  readonly packed: PackedBindings;
  readonly staticSpecifier: StaticSpecifier;
  readonly activeProperties: Map<ts.Expression, Set<string>>;
  readonly completePropertyQueries: Map<ts.Expression, Map<string, readonly ts.Expression[]>>;
}

export function createPackedQuery(source: ts.SourceFile, staticSpecifier: StaticSpecifier): PackedQuery {
  return {
    packed: collectPackedBindings(source, staticSpecifier),
    staticSpecifier,
    activeProperties: new Map(),
    completePropertyQueries: new Map(),
  };
}

export function packedPropertyValues(
  state: PackedQuery,
  raw: ts.Expression,
  property: string,
  resolving: ReadonlySet<ts.Node>,
): readonly ts.Expression[] {
  const expression = unwrapped(raw);
  const complete = resolving.size === 0 && state.activeProperties.size === 0;
  if (complete) {
    const cached = state.completePropertyQueries.get(expression)?.get(property);
    if (cached !== undefined) return cached;
  }
  const values = resolvePackedProperty(state, expression, property, resolving);
  if (complete) {
    const queries = state.completePropertyQueries.get(expression) ?? new Map<string, readonly ts.Expression[]>();
    queries.set(property, values);
    state.completePropertyQueries.set(expression, queries);
  }
  return values;
}

function resolvePackedProperty(
  state: PackedQuery,
  expression: ts.Expression,
  property: string,
  resolving: ReadonlySet<ts.Node>,
): readonly ts.Expression[] {
  const active = state.activeProperties.get(expression) ?? new Set<string>();
  if (active.has(property)) return [];
  active.add(property);
  state.activeProperties.set(expression, active);
  try {
    return computePackedPropertyValues(state, expression, property, resolving);
  } finally {
    active.delete(property);
    if (active.size === 0) state.activeProperties.delete(expression);
  }
}

function objectPropertyValues(
  state: PackedQuery,
  expression: ts.ObjectLiteralExpression,
  property: string,
  resolving: ReadonlySet<ts.Node>,
): readonly ts.Expression[] {
  const values: ts.Expression[] = [];
  for (const member of expression.properties) {
    if (ts.isSpreadAssignment(member)) {
      values.push(...packedPropertyValues(state, member.expression, property, resolving));
    } else if (ts.isPropertyAssignment(member)) {
      const memberName = packedPropertyName(member.name, state.staticSpecifier);
      if (memberName === undefined || memberName === property) {
        values.push(member.initializer);
      }
    } else if (ts.isShorthandPropertyAssignment(member)
      && member.name.text === property) {
      values.push(member.name);
    }
  }
  return values;
}

function arrayPropertyValues(expression: ts.ArrayLiteralExpression, property: string): readonly ts.Expression[] {
  const target = Number(property);
  if (expression.elements.some((element) => ts.isSpreadElement(element))) {
    return expression.elements.map((element) => ts.isSpreadElement(element)
      ? element.expression
      : element);
  }
  const selected = expression.elements[target];
  return selected !== undefined && ts.isExpression(selected) ? [selected] : [];
}

function identifierPropertyValues(
  state: PackedQuery,
  expression: ts.Identifier,
  property: string,
  resolving: ReadonlySet<ts.Node>,
): readonly ts.Expression[] {
  const values: ts.Expression[] = [];
  for (const sourceBinding of state.packed.bindings.get(expression.text) ?? []) {
    if (resolving.has(sourceBinding.node)) continue;
    values.push(...packedPropertyValues(
      state,
      sourceBinding.expression,
      property,
      new Set([...resolving, sourceBinding.node]),
    ));
  }
  for (const assignment of state.packed.assignments.get(expression.text)?.get(property) ?? []) {
    if (!resolving.has(assignment.node)) values.push(assignment.expression);
  }
  return values;
}

function computePackedPropertyValues(
  state: PackedQuery,
  expression: ts.Expression,
  property: string,
  resolving: ReadonlySet<ts.Node>,
): readonly ts.Expression[] {
  if (ts.isObjectLiteralExpression(expression)) return objectPropertyValues(state, expression, property, resolving);
  if (ts.isArrayLiteralExpression(expression) && /^\d+$/u.test(property)) return arrayPropertyValues(expression, property);
  if (ts.isIdentifier(expression)) return identifierPropertyValues(state, expression, property, resolving);
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    const receiverProperty = propertyText(expression, state.staticSpecifier);
    if (receiverProperty === undefined) return [];
    return packedPropertyValues(state, expression.expression, receiverProperty, resolving)
      .flatMap((value) => packedPropertyValues(state, value, property, resolving));
  }
  if (ts.isConditionalExpression(expression)) {
    return [
      ...packedPropertyValues(state, expression.whenTrue, property, resolving),
      ...packedPropertyValues(state, expression.whenFalse, property, resolving),
    ];
  }
  return [];
}

function identifierValues(state: PackedQuery, expression: ts.Identifier, resolving: ReadonlySet<ts.Node>): readonly ts.Expression[] {
  const values: ts.Expression[] = [];
  for (const sourceBinding of state.packed.bindings.get(expression.text) ?? []) {
    if (resolving.has(sourceBinding.node)) continue;
    values.push(...packedAllValues(
      state,
      sourceBinding.expression,
      new Set([...resolving, sourceBinding.node]),
    ));
  }
  for (const assignments of state.packed.assignments.get(expression.text)?.values() ?? []) {
    for (const assignment of assignments) {
      if (!resolving.has(assignment.node)) values.push(assignment.expression);
    }
  }
  return values;
}

export function packedAllValues(
  state: PackedQuery,
  raw: ts.Expression,
  resolving: ReadonlySet<ts.Node>,
): readonly ts.Expression[] {
  const expression = unwrapped(raw);
  if (ts.isObjectLiteralExpression(expression)) {
    return expression.properties.flatMap((member) => {
      if (ts.isSpreadAssignment(member)) return packedAllValues(state, member.expression, resolving);
      if (ts.isPropertyAssignment(member)) return [member.initializer];
      if (ts.isShorthandPropertyAssignment(member)) return [member.name];
      return [];
    });
  }
  if (ts.isArrayLiteralExpression(expression)) {
    return expression.elements.flatMap((element) => ts.isSpreadElement(element)
      ? packedAllValues(state, element.expression, resolving)
      : ts.isExpression(element) ? [element] : []);
  }
  if (ts.isIdentifier(expression)) return identifierValues(state, expression, resolving);
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    const property = propertyText(expression, state.staticSpecifier);
    if (property === undefined) return packedAllValues(state, expression.expression, resolving);
    return packedPropertyValues(state, expression.expression, property, resolving);
  }
  if (ts.isConditionalExpression(expression)) {
    return [
      ...packedAllValues(state, expression.whenTrue, resolving),
      ...packedAllValues(state, expression.whenFalse, resolving),
    ];
  }
  return [expression];
}
