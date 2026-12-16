import ts from "typescript";

export function bindingName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression
    && ts.isStringLiteralLike(expression.argumentExpression)) return expression.argumentExpression.text;
  if (ts.isNonNullExpression(expression) || ts.isParenthesizedExpression(expression)
    || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) return bindingName(expression.expression);
  if (ts.isCallExpression(expression)) return bindingName(expression.expression);
  if (ts.isBinaryExpression(expression)
    && expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return bindingName(expression.left);
  return undefined;
}

interface AliasBinding {
  readonly name: string;
  readonly node: ts.Node;
  readonly scope: ts.Node;
  readonly sourceExpression?: ts.Expression;
  readonly sourceName?: string;
}

function returnedExpression(
  declaration: ts.FunctionDeclaration,
): ts.Expression | undefined {
  const statements = declaration.body?.statements;
  if (statements === undefined || statements.length !== 1) return undefined;
  const [statement] = statements;
  return statement !== undefined && ts.isReturnStatement(statement)
    ? statement.expression
    : undefined;
}

function lexicalScope(node: ts.Node): ts.Node {
  let ancestor: ts.Node | undefined = node.parent;
  while (ancestor !== undefined && !ts.isSourceFile(ancestor)) {
    if (ts.isFunctionLike(ancestor) || ts.isBlock(ancestor)) return ancestor;
    ancestor = ancestor.parent;
  }
  return ancestor ?? node.getSourceFile();
}

function destructuredBinding(node: ts.BindingElement, name: ts.Identifier): AliasBinding {
  const property = node.propertyName;
  const pattern = node.parent;
  const declaration = ts.isObjectBindingPattern(pattern) && ts.isVariableDeclaration(pattern.parent)
    ? pattern.parent
    : undefined;
  return {
    name: name.text,
    node,
    scope: lexicalScope(node),
    ...(declaration?.initializer === undefined ? {} : { sourceExpression: declaration.initializer }),
    sourceName: property !== undefined
      && (ts.isIdentifier(property) || ts.isStringLiteralLike(property))
      ? property.text
      : name.text,
  };
}

export function aliasBindings(source: ts.SourceFile): readonly AliasBinding[] {
  const bindings: AliasBinding[] = [];
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      bindings.push({
        name: node.name.text,
        node,
        scope: lexicalScope(node),
        ...(node.initializer === undefined ? {} : { sourceExpression: node.initializer }),
      });
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      bindings.push({ name: node.name.text, node, scope: lexicalScope(node) });
    } else if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      const expression = returnedExpression(node);
      bindings.push({
        name: node.name.text,
        node,
        scope: lexicalScope(node),
        ...(expression === undefined ? {} : { sourceExpression: expression }),
      });
    } else if (ts.isBinaryExpression(node)
      && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isIdentifier(node.left)) {
      bindings.push({
        name: node.left.text,
        node,
        scope: lexicalScope(node),
        sourceExpression: node.right,
      });
    } else if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      bindings.push(destructuredBinding(node, node.name));
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return bindings;
}

export function bindingForIdentifier(
  identifier: ts.Identifier,
  bindings: readonly AliasBinding[],
): AliasBinding | undefined {
  const position = identifier.getStart();
  return bindings
    .filter((binding) => binding.name === identifier.text
      && binding.node.getStart() <= position
      && binding.scope.getStart() <= position
      && binding.scope.end >= identifier.end)
    .sort((left, right) => {
      const leftWidth = left.scope.end - left.scope.getStart();
      const rightWidth = right.scope.end - right.scope.getStart();
      return leftWidth - rightWidth || right.node.getStart() - left.node.getStart();
    })[0];
}

export function unwrapExpression(raw: ts.Expression): ts.Expression {
  return ts.isNonNullExpression(raw) || ts.isParenthesizedExpression(raw)
    || ts.isAsExpression(raw) || ts.isSatisfiesExpression(raw) ? raw.expression : raw;
}

export interface BindingContext {
  bindings: readonly AliasBinding[];
  staticText: (expression: ts.Expression) => string | undefined;
}

export function objectValues(
  expression: ts.ObjectLiteralExpression,
  property: string | undefined,
  staticText: BindingContext["staticText"],
  spread: (expression: ts.Expression) => readonly ts.Expression[],
): ts.Expression[] {
  const values: ts.Expression[] = [];
  for (const member of expression.properties) {
    if (ts.isSpreadAssignment(member)) {
      values.push(...spread(member.expression));
    } else if (ts.isPropertyAssignment(member)) {
      const memberName = propertyNameText(member.name, staticText);
      if (property === undefined || memberName === undefined || memberName === property) values.push(member.initializer);
    } else if (ts.isShorthandPropertyAssignment(member) && (property === undefined || member.name.text === property)) {
      values.push(member.name);
    }
  }
  return values;
}

export function objectPropertyValues(
  raw: ts.Expression,
  property: string,
  context: BindingContext,
  resolving: ReadonlySet<ts.Node>,
): readonly ts.Expression[] | undefined {
  const expression = unwrapExpression(raw);
  if (ts.isObjectLiteralExpression(expression)) {
    const values = objectValues(expression, property, context.staticText, (spread) =>
      objectPropertyValues(spread, property, context, resolving) ?? []);
    return values.length === 0 ? undefined : values;
  }
  if (!ts.isIdentifier(expression)) return undefined;
  const binding = bindingForIdentifier(expression, context.bindings);
  if (binding?.sourceExpression === undefined || resolving.has(binding.node)) return undefined;
  return objectPropertyValues(binding.sourceExpression, property, context, new Set([...resolving, binding.node]));
}

export function diagnosticContextAliases(source: ts.SourceFile): ReadonlySet<string> {
  const aliases = new Set(["ctx"]);
  let changed = true;
  while (changed) {
    changed = false;
    function visit(node: ts.Node): void {
      const addAlias = (name: ts.Identifier, expression: ts.Expression): void => {
        const sourceName = bindingName(expression);
        if (sourceName !== undefined && aliases.has(sourceName) && !aliases.has(name.text)) {
          aliases.add(name.text);
          changed = true;
        }
      };
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
        && node.initializer !== undefined) addAlias(node.name, node.initializer);
      if (ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isIdentifier(node.left)) addAlias(node.left, node.right);
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return aliases;
}

export function propertyNameText(
  name: ts.PropertyName,
  staticText?: (expression: ts.Expression) => string | undefined,
): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) return name.text;
  if (!ts.isComputedPropertyName(name)) return undefined;
  const expression = name.expression;
  return ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression)
    ? expression.text
    : staticText?.(expression);
}
