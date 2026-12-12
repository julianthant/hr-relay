import ts from "typescript";

export interface StaticResolution {
  readonly values: readonly string[];
  readonly resolved: boolean;
  readonly exactValue: boolean;
}

interface StaticEnvironment {
  readonly strings: ReadonlyMap<string, StaticResolution>;
}

function callName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression
    && ts.isStringLiteralLike(expression.argumentExpression)) return expression.argumentExpression.text;
  if (ts.isParenthesizedExpression(expression)) return callName(expression.expression);
  return undefined;
}

function staticResolution(node: ts.Node, environment: StaticEnvironment): StaticResolution {
  if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) {
    return { values: [node.text], resolved: true, exactValue: true };
  }
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword
    || node.kind === ts.SyntaxKind.NullKeyword) {
    return { values: [node.getText()], resolved: true, exactValue: true };
  }
  if (ts.isIdentifier(node)) {
    return environment.strings.get(node.text) ?? { values: [], resolved: false, exactValue: false };
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)
    || ts.isNonNullExpression(node)) return staticResolution(node.expression, environment);
  return compoundResolution(node, environment);
}

function compoundResolution(node: ts.Node, environment: StaticEnvironment): StaticResolution {
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticResolution(node.left, environment);
    const right = staticResolution(node.right, environment);
    return left.resolved && right.resolved && left.values.length === 1 && right.values.length === 1
      ? { values: [`${left.values[0]}${right.values[0]}`], resolved: true, exactValue: true }
      : { values: [...left.values, ...right.values], resolved: false, exactValue: false };
  }
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text;
    const known: string[] = [];
    for (const span of node.templateSpans) {
      const expression = staticResolution(span.expression, environment);
      known.push(...expression.values);
      if (!expression.resolved || expression.values.length !== 1) {
        return { values: known, resolved: false, exactValue: false };
      }
      value += expression.values[0] + span.literal.text;
    }
    return { values: [value], resolved: true, exactValue: true };
  }
  return aggregateResolution(node, environment);
}

function aggregateResolution(node: ts.Node, environment: StaticEnvironment): StaticResolution {
  if (ts.isArrayLiteralExpression(node)) {
    const parts = node.elements.map((element) => staticResolution(element, environment));
    return {
      values: parts.flatMap(({ values }) => values),
      resolved: parts.every(({ resolved }) => resolved),
      exactValue: false,
    };
  }
  if (ts.isObjectLiteralExpression(node)) {
    const parts = node.properties.map((property): StaticResolution => {
      if (ts.isPropertyAssignment(property)) return staticResolution(property.initializer, environment);
      if (ts.isShorthandPropertyAssignment(property)) return staticResolution(property.name, environment);
      return { values: [], resolved: false, exactValue: false };
    });
    return {
      values: parts.flatMap(({ values }) => values),
      resolved: parts.every(({ resolved }) => resolved),
      exactValue: parts.every(({ resolved }) => resolved),
    };
  }
  if (ts.isCallExpression(node)) {
    const name = callName(node.expression);
    if (name === "join" && ts.isPropertyAccessExpression(node.expression)) {
      const receiver = staticResolution(node.expression.expression, environment);
      const separator = node.arguments[0]
        ? staticResolution(node.arguments[0], environment)
        : { values: [","], resolved: true, exactValue: true };
      if (receiver.resolved && separator.resolved && separator.values.length === 1) {
        return { values: [receiver.values.join(separator.values[0])], resolved: true, exactValue: true };
      }
      return { values: [...receiver.values, ...separator.values], resolved: false, exactValue: false };
    }
    const parts = node.arguments.map((argument) => staticResolution(argument, environment));
    return { values: parts.flatMap(({ values }) => values), resolved: false, exactValue: false };
  }
  return { values: [], resolved: false, exactValue: false };
}

export function resolveStaticStringExpression(
  node: ts.Node,
  strings: ReadonlyMap<string, StaticResolution>,
): StaticResolution {
  return staticResolution(node, { strings });
}
