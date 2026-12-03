import { normalize as normalizePath } from "node:path";
import ts from "typescript";

/** The name an expression would be reported under, or undefined when it has none. */
export function bindingName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && expression.argumentExpression
    && ts.isStringLiteralLike(expression.argumentExpression)) return expression.argumentExpression.text;
  if (ts.isNonNullExpression(expression) || ts.isParenthesizedExpression(expression)
    || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) return bindingName(expression.expression);
  if (ts.isCallExpression(expression)) return bindingName(expression.expression);
  // `dependency.secretNames ?? []` still describes `secretNames`.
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
      const property = node.propertyName;
      const pattern = node.parent;
      const declaration = ts.isObjectBindingPattern(pattern) && ts.isVariableDeclaration(pattern.parent)
        ? pattern.parent
        : undefined;
      bindings.push({
        name: node.name.text,
        node,
        scope: lexicalScope(node),
        ...(declaration?.initializer === undefined ? {} : { sourceExpression: declaration.initializer }),
        sourceName: property !== undefined
          && (ts.isIdentifier(property) || ts.isStringLiteralLike(property))
          ? property.text
          : node.name.text,
      });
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


export function objectPropertyValues(
  raw: ts.Expression,
  property: string,
  bindings: readonly AliasBinding[],
  resolving: ReadonlySet<ts.Node>,
  staticText?: (expression: ts.Expression) => string | undefined,
): readonly ts.Expression[] | undefined {
  const expression = ts.isNonNullExpression(raw) || ts.isParenthesizedExpression(raw)
    || ts.isAsExpression(raw) || ts.isSatisfiesExpression(raw)
    ? raw.expression
    : raw;
  if (ts.isObjectLiteralExpression(expression)) {
    const values: ts.Expression[] = [];
    for (const member of expression.properties) {
      if (ts.isSpreadAssignment(member)) {
        const spreadValues = objectPropertyValues(
          member.expression,
          property,
          bindings,
          resolving,
          staticText,
        );
        if (spreadValues !== undefined) values.push(...spreadValues);
      } else if (ts.isPropertyAssignment(member)) {
        const memberName = propertyNameText(member.name, staticText);
        if (memberName === undefined || memberName === property) values.push(member.initializer);
      } else if (ts.isShorthandPropertyAssignment(member)
        && member.name.text === property) {
        values.push(member.name);
      }
    }
    return values.length === 0 ? undefined : values;
  }
  if (!ts.isIdentifier(expression)) return undefined;
  const binding = bindingForIdentifier(expression, bindings);
  if (binding?.sourceExpression === undefined || resolving.has(binding.node)) return undefined;
  const next = new Set(resolving);
  next.add(binding.node);
  return objectPropertyValues(binding.sourceExpression, property, bindings, next, staticText);
}

type DiagnosticSinkKind = "all-arguments" | "second-argument";
const DIAGNOSTIC_SINK_WRAPPERS = new Set(["call", "apply", "bind"]);

function sinkMemberName(
  expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
): string | undefined {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  const argument = expression.argumentExpression;
  return argument !== undefined && (ts.isStringLiteralLike(argument) || ts.isNumericLiteral(argument))
    ? argument.text
    : undefined;
}

function directDiagnosticSinkKind(
  expression: ts.Expression,
  contextAliases: ReadonlySet<string>,
  sinkContainers: ReadonlySet<string>,
  debugFactories: ReadonlySet<string>,
): DiagnosticSinkKind | undefined {
  if (ts.isIdentifier(expression) && expression.text === "Error") return "all-arguments";
  if (!ts.isPropertyAccessExpression(expression) && !ts.isElementAccessExpression(expression)) {
    return undefined;
  }
  const receiver = expression.expression;
  if (ts.isIdentifier(receiver) && sinkContainers.has(receiver.text)
    || ts.isPropertyAccessExpression(receiver) && sinkContainers.has(receiver.name.text)) {
    return "all-arguments";
  }
  const receiverName = bindingName(receiver);
  if (sinkMemberName(expression) === "reportError"
    || sinkMemberName(expression) === "emit" && (receiverName === "debugEvents"
      || ts.isCallExpression(receiver) && receiverName !== undefined && debugFactories.has(receiverName))) return "all-arguments";
  if (sinkMemberName(expression) === "fail" && receiverName !== undefined
    && contextAliases.has(receiverName)) return "second-argument";
  return undefined;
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

export function diagnosticSinkAliases(
  source: ts.SourceFile,
  contextAliases: ReadonlySet<string>,
  bindings: readonly AliasBinding[],
  staticText: (expression: ts.Expression) => string | undefined,
  debugFactories: ReadonlySet<string>,
): (expression: ts.Expression) => DiagnosticSinkKind | undefined {
  const aliases = new Map<ts.Symbol | string, DiagnosticSinkKind>();
  const containers = new Set(["log", "console", "logger"]);
  let checker: ts.TypeChecker | undefined;
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [] };
  const bindingKey = (name: ts.Identifier): ts.Symbol | string => {
    const sourceChecker = checker ??= ts.createProgram([source.fileName], options, {
      ...ts.createCompilerHost(options),
      getSourceFile: (file) => normalizePath(file) === normalizePath(source.fileName) ? source : undefined,
    }).getTypeChecker();
    const symbol = ts.isShorthandPropertyAssignment(name.parent) && name.parent.name === name
      ? sourceChecker.getShorthandAssignmentValueSymbol(name.parent) : sourceChecker.getSymbolAtLocation(name);
    return symbol ?? name.text;
  };
  const unpackedValues = (
    raw: ts.Expression,
    property: string | undefined,
    resolving: ReadonlySet<ts.Node>,
  ): readonly ts.Expression[] => {
    const expression = ts.isNonNullExpression(raw) || ts.isParenthesizedExpression(raw)
      || ts.isAsExpression(raw) || ts.isSatisfiesExpression(raw)
      ? raw.expression
      : raw;
    if (ts.isObjectLiteralExpression(expression)) {
      const values: ts.Expression[] = [];
      for (const member of expression.properties) {
        if (ts.isSpreadAssignment(member)) {
          values.push(...unpackedValues(member.expression, property, resolving));
        } else if (ts.isPropertyAssignment(member)) {
          const memberName = propertyNameText(member.name, staticText);
          if (property === undefined || memberName === undefined || memberName === property) {
            values.push(member.initializer);
          }
        } else if (ts.isShorthandPropertyAssignment(member)
          && (property === undefined || member.name.text === property)) {
          values.push(member.name);
        }
      }
      return values;
    }
    if (ts.isArrayLiteralExpression(expression)) {
      if (property !== undefined && /^\d+$/u.test(property)
        && !expression.elements.some((element) => ts.isSpreadElement(element))) {
        const selected = expression.elements[Number(property)];
        return selected !== undefined && ts.isExpression(selected) ? [selected] : [];
      }
      return expression.elements.flatMap((element) => ts.isSpreadElement(element)
        ? unpackedValues(element.expression, undefined, resolving)
        : ts.isExpression(element) ? [element] : []);
    }
    if (ts.isIdentifier(expression)) {
      const binding = bindingForIdentifier(expression, bindings);
      if (binding?.sourceExpression === undefined || resolving.has(binding.node)) return [];
      return unpackedValues(
        binding.sourceExpression,
        property,
        new Set([...resolving, binding.node]),
      );
    }
    if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
      const receiverProperty = ts.isPropertyAccessExpression(expression)
        ? expression.name.text
        : expression.argumentExpression === undefined
          ? undefined
          : staticText(expression.argumentExpression);
      const receivers = unpackedValues(expression.expression, receiverProperty, resolving);
      return property === undefined
        ? receivers
        : receivers.flatMap((receiver) => unpackedValues(receiver, property, resolving));
    }
    if (ts.isConditionalExpression(expression)) {
      return [
        ...unpackedValues(expression.whenTrue, property, resolving),
        ...unpackedValues(expression.whenFalse, property, resolving),
      ];
    }
    return property === undefined ? [expression] : [];
  };
  const mergeKinds = (
    expressions: readonly ts.Expression[],
    resolving: ReadonlySet<ts.Expression>,
  ): DiagnosticSinkKind | undefined => {
    const kinds = expressions.map((expression) => resolveKind(expression, resolving))
      .filter((kind): kind is DiagnosticSinkKind => kind !== undefined);
    if (kinds.includes("all-arguments")) return "all-arguments";
    return kinds.includes("second-argument") ? "second-argument" : undefined;
  };
  const resolveKind = (
    raw: ts.Expression,
    resolvingExpressions: ReadonlySet<ts.Expression> = new Set(),
  ): DiagnosticSinkKind | undefined => {
    const expression = ts.isNonNullExpression(raw) || ts.isParenthesizedExpression(raw)
      || ts.isAsExpression(raw) || ts.isSatisfiesExpression(raw)
      ? raw.expression
      : raw;
    if (resolvingExpressions.has(expression)) return undefined;
    const resolving = new Set([...resolvingExpressions, expression]);
    const direct = directDiagnosticSinkKind(expression, contextAliases, containers, debugFactories)
      ?? (ts.isIdentifier(expression) && aliases.size > 0 ? aliases.get(bindingKey(expression)) : undefined);
    if (direct !== undefined) return direct;
    if ((ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
      && DIAGNOSTIC_SINK_WRAPPERS.has(sinkMemberName(expression) ?? "")) {
      return resolveKind(expression.expression, resolving) === undefined
        ? undefined
        : "all-arguments";
    }
    if (ts.isCallExpression(expression)
      && (ts.isPropertyAccessExpression(expression.expression)
        || ts.isElementAccessExpression(expression.expression))
      && sinkMemberName(expression.expression) === "bind") {
      return resolveKind(expression.expression.expression, resolving) === undefined
        ? undefined
        : "all-arguments";
    }
    if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
      const property = ts.isPropertyAccessExpression(expression)
        ? expression.name.text
        : expression.argumentExpression === undefined
          ? undefined
          : staticText(expression.argumentExpression);
      return mergeKinds(unpackedValues(expression.expression, property, new Set()), resolving);
    }
    if (ts.isIdentifier(expression)) {
      const binding = bindingForIdentifier(expression, bindings);
      if (binding?.sourceExpression !== undefined) {
        const values = binding.sourceName === undefined
          ? [binding.sourceExpression]
          : unpackedValues(binding.sourceExpression, binding.sourceName, new Set([binding.node]));
        return mergeKinds(values, resolving);
      }
    }
    if (ts.isConditionalExpression(expression)) {
      return mergeKinds([expression.whenTrue, expression.whenFalse], resolving);
    }
    return undefined;
  };
  let changed = true;
  const remember = (name: ts.Identifier, kind: DiagnosticSinkKind | undefined): void => {
    if (kind === undefined) return;
    const key = bindingKey(name);
    const previous = aliases.get(key);
    if (previous === kind || previous === "all-arguments") return;
    aliases.set(key, kind);
    changed = true;
  };
  while (changed) {
    changed = false;
    function visit(node: ts.Node): void {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
        && node.initializer !== undefined) {
        if (ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression)
          && debugFactories.has(node.initializer.expression.text) && !containers.has(node.name.text)) {
          containers.add(node.name.text);
          changed = true;
        }
        const sourceName = bindingName(node.initializer);
        if (sourceName !== undefined && containers.has(sourceName)
          && !containers.has(node.name.text)) {
          containers.add(node.name.text);
          changed = true;
        }
        remember(node.name, resolveKind(node.initializer));
      }
      if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name)
        && node.initializer !== undefined) {
        const sourceName = bindingName(node.initializer);
        for (const element of node.name.elements) {
          if (!ts.isIdentifier(element.name) || element.dotDotDotToken !== undefined) continue;
          const property = element.propertyName === undefined
            ? element.name.text
            : propertyNameText(element.propertyName, staticText);
          const kind = sourceName !== undefined && containers.has(sourceName)
            ? "all-arguments"
            : property === "fail" && sourceName !== undefined && contextAliases.has(sourceName)
              ? "second-argument"
              : mergeKinds(
                unpackedValues(node.initializer, property, new Set()),
                new Set(),
              );
          remember(element.name, kind);
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name)
        && node.initializer !== undefined) {
        for (const [index, element] of node.name.elements.entries()) {
          if (!ts.isBindingElement(element) || !ts.isIdentifier(element.name)) continue;
          remember(element.name, mergeKinds(
            unpackedValues(
              node.initializer,
              element.dotDotDotToken === undefined ? String(index) : undefined,
              new Set(),
            ),
            new Set(),
          ));
        }
      }
      if (ts.isBinaryExpression(node)
        && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && ts.isIdentifier(node.left)) {
        const sourceName = bindingName(node.right);
        if (sourceName !== undefined && containers.has(sourceName)
          && !containers.has(node.left.text)) {
          containers.add(node.left.text);
          changed = true;
        }
        remember(node.left, resolveKind(node.right));
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  return resolveKind;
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
