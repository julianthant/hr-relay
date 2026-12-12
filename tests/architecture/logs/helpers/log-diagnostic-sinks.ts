import { normalize as normalizePath } from "node:path";
import ts from "typescript";
import {
  bindingForIdentifier, bindingName, objectValues, propertyNameText, unwrapExpression, type BindingContext,
} from "./log-scan-bindings.js";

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

interface SinkContext extends BindingContext {
  contextAliases: ReadonlySet<string>;
  debugFactories: ReadonlySet<string>;
  containers: Set<string>;
  aliases: Map<ts.Symbol | string, DiagnosticSinkKind>;
  bindingKey: (name: ts.Identifier) => ts.Symbol | string;
}

function isDebugReceiver(receiver: ts.Expression, name: string | undefined, factories: ReadonlySet<string>): boolean {
  return name === "debugEvents" || ts.isCallExpression(receiver) && name !== undefined && factories.has(name);
}

function isContainer(receiver: ts.Expression, containers: ReadonlySet<string>): boolean {
  return ts.isIdentifier(receiver) && containers.has(receiver.text)
    || ts.isPropertyAccessExpression(receiver) && containers.has(receiver.name.text);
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
  if (isContainer(receiver, sinkContainers)) {
    return "all-arguments";
  }
  const receiverName = bindingName(receiver);
  if (sinkMemberName(expression) === "reportError"
    || sinkMemberName(expression) === "emit" && isDebugReceiver(receiver, receiverName, debugFactories)) return "all-arguments";
  if (sinkMemberName(expression) === "fail" && receiverName !== undefined
    && contextAliases.has(receiverName)) return "second-argument";
  return undefined;
}

function createBindingKey(source: ts.SourceFile) {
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
  return bindingKey;
}

function arrayValues(
  expression: ts.ArrayLiteralExpression, property: string | undefined, resolving: ReadonlySet<ts.Node>, context: SinkContext,
): readonly ts.Expression[] {
  if (property !== undefined && /^\d+$/u.test(property)
    && !expression.elements.some((element) => ts.isSpreadElement(element))) {
    const selected = expression.elements[Number(property)];
    return selected !== undefined && ts.isExpression(selected) ? [selected] : [];
  }
  return expression.elements.flatMap((element) => ts.isSpreadElement(element)
    ? unpackedValues(element.expression, undefined, resolving, context)
    : ts.isExpression(element) ? [element] : []);
}

function unpackedValues(
  raw: ts.Expression, property: string | undefined, resolving: ReadonlySet<ts.Node>, context: SinkContext,
): readonly ts.Expression[] {
  const expression = unwrapExpression(raw);
  if (ts.isObjectLiteralExpression(expression)) {
    return objectValues(expression, property, context.staticText, (spread) => unpackedValues(spread, property, resolving, context));
  }
  if (ts.isArrayLiteralExpression(expression)) return arrayValues(expression, property, resolving, context);
  if (ts.isIdentifier(expression)) {
    const binding = bindingForIdentifier(expression, context.bindings);
    if (binding?.sourceExpression === undefined || resolving.has(binding.node)) return [];
    return unpackedValues(
      binding.sourceExpression,
      property,
      new Set([...resolving, binding.node]), context,
    );
  }
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    const receiverProperty = ts.isPropertyAccessExpression(expression)
      ? expression.name.text
      : expression.argumentExpression === undefined
        ? undefined
        : context.staticText(expression.argumentExpression);
    const receivers = unpackedValues(expression.expression, receiverProperty, resolving, context);
    return property === undefined
      ? receivers
      : receivers.flatMap((receiver) => unpackedValues(receiver, property, resolving, context));
  }
  if (ts.isConditionalExpression(expression)) {
    return [
      ...unpackedValues(expression.whenTrue, property, resolving, context),
      ...unpackedValues(expression.whenFalse, property, resolving, context),
    ];
  }
  return property === undefined ? [expression] : [];
}

function mergeKinds(
  expressions: readonly ts.Expression[], resolving: ReadonlySet<ts.Expression>, context: SinkContext,
): DiagnosticSinkKind | undefined {
  const kinds = expressions.map((expression) => resolveKind(expression, context, resolving))
    .filter((kind): kind is DiagnosticSinkKind => kind !== undefined);
  if (kinds.includes("all-arguments")) return "all-arguments";
  return kinds.includes("second-argument") ? "second-argument" : undefined;
}

function wrappedSink(expression: ts.Expression): ts.Expression | undefined {
  if ((ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))
    && DIAGNOSTIC_SINK_WRAPPERS.has(sinkMemberName(expression) ?? "")) return expression.expression;
  if (ts.isCallExpression(expression)
    && (ts.isPropertyAccessExpression(expression.expression) || ts.isElementAccessExpression(expression.expression))
    && sinkMemberName(expression.expression) === "bind") return expression.expression.expression;
  return undefined;
}

function resolveKind(
  raw: ts.Expression, context: SinkContext, resolvingExpressions: ReadonlySet<ts.Expression> = new Set(),
): DiagnosticSinkKind | undefined {
  const expression = unwrapExpression(raw);
  if (resolvingExpressions.has(expression)) return undefined;
  const resolving = new Set([...resolvingExpressions, expression]);
  const { contextAliases, containers, debugFactories, aliases, bindingKey } = context;
  const direct = directDiagnosticSinkKind(expression, contextAliases, containers, debugFactories)
    ?? (ts.isIdentifier(expression) && aliases.size > 0 ? aliases.get(bindingKey(expression)) : undefined);
  if (direct !== undefined) return direct;
  const wrapped = wrappedSink(expression);
  if (wrapped !== undefined) return resolveKind(wrapped, context, resolving) === undefined ? undefined : "all-arguments";
  return indirectKind(expression, context, resolving);
}

function indirectKind(expression: ts.Expression, context: SinkContext, resolving: ReadonlySet<ts.Expression>): DiagnosticSinkKind | undefined {
  const { bindings, staticText } = context;
  if (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression)) {
    const property = ts.isPropertyAccessExpression(expression)
      ? expression.name.text
      : expression.argumentExpression === undefined
        ? undefined
        : staticText(expression.argumentExpression);
    return mergeKinds(unpackedValues(expression.expression, property, new Set(), context), resolving, context);
  }
  if (ts.isIdentifier(expression)) {
    const binding = bindingForIdentifier(expression, bindings);
    if (binding?.sourceExpression !== undefined) {
      const values = binding.sourceName === undefined
        ? [binding.sourceExpression]
        : unpackedValues(binding.sourceExpression, binding.sourceName, new Set([binding.node]), context);
      return mergeKinds(values, resolving, context);
    }
  }
  if (ts.isConditionalExpression(expression)) {
    return mergeKinds([expression.whenTrue, expression.whenFalse], resolving, context);
  }
  return undefined;
}

type Remember = (name: ts.Identifier, kind: DiagnosticSinkKind | undefined) => void;

function collectPattern(
  pattern: ts.BindingPattern, initializer: ts.Expression, context: SinkContext, remember: Remember,
): void {
  const { containers, contextAliases, staticText } = context;
  if (ts.isObjectBindingPattern(pattern)) {
    const sourceName = bindingName(initializer);
    for (const element of pattern.elements) {
      if (!ts.isIdentifier(element.name) || element.dotDotDotToken !== undefined) continue;
      const property = element.propertyName === undefined
        ? element.name.text
        : propertyNameText(element.propertyName, staticText);
      const kind = sourceName !== undefined && containers.has(sourceName)
        ? "all-arguments"
        : property === "fail" && sourceName !== undefined && contextAliases.has(sourceName)
          ? "second-argument"
          : mergeKinds(
            unpackedValues(initializer, property, new Set(), context),
            new Set(), context,
          );
      remember(element.name, kind);
    }
  } else {
    collectArrayPattern(pattern, initializer, context, remember);
  }
}

function collectArrayPattern(
  pattern: ts.ArrayBindingPattern, initializer: ts.Expression, context: SinkContext, remember: Remember,
): void {
  for (const [index, element] of pattern.elements.entries()) {
    if (!ts.isBindingElement(element) || !ts.isIdentifier(element.name)) continue;
    remember(element.name, mergeKinds(
      unpackedValues(
        initializer,
        element.dotDotDotToken === undefined ? String(index) : undefined,
        new Set(), context,
      ),
      new Set(), context,
    ));
  }
}

function collectAlias(node: ts.Node, context: SinkContext, remember: Remember): boolean {
  const { containers, debugFactories } = context;
  let changed = false;
  if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
    if (!ts.isIdentifier(node.name)) {
      collectPattern(node.name, node.initializer, context, remember);
      return false;
    }
    if (ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression)
      && debugFactories.has(node.initializer.expression.text) && !containers.has(node.name.text)) {
      containers.add(node.name.text);
      changed = true;
    }
    return rememberAlias(node.name, node.initializer, context, remember) || changed;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
    return rememberAlias(node.left, node.right, context, remember);
  }
  return false;
}

function rememberAlias(name: ts.Identifier, value: ts.Expression, context: SinkContext, remember: Remember): boolean {
  const sourceName = bindingName(value);
  const { containers } = context;
  const changed = sourceName !== undefined && containers.has(sourceName) && !containers.has(name.text);
  if (changed) containers.add(name.text);
  remember(name, resolveKind(value, context));
  return changed;
}

export function diagnosticSinkAliases(
  source: ts.SourceFile, options: Pick<SinkContext, "bindings" | "staticText" | "contextAliases" | "debugFactories">,
): (expression: ts.Expression) => DiagnosticSinkKind | undefined {
  const aliases = new Map<ts.Symbol | string, DiagnosticSinkKind>();
  const containers = new Set(["log", "console", "logger"]);
  const bindingKey = createBindingKey(source);
  const context = { ...options, containers, aliases, bindingKey };
  let changed = true;
  const remember = (name: ts.Identifier, kind: DiagnosticSinkKind | undefined): void => {
    if (kind === undefined) return;
    const key = bindingKey(name);
    const previous = aliases.get(key);
    if (previous === kind || previous === "all-arguments") return;
    aliases.set(key, kind);
    changed = true;
  };
  function visit(node: ts.Node): void {
    if (collectAlias(node, context, remember)) changed = true;
    ts.forEachChild(node, visit);
  }
  while (changed) {
    changed = false;
    visit(source);
  }
  return (expression) => resolveKind(expression, context);
}
