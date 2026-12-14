import ts from "typescript";
import { bindingForIdentifier, objectPropertyValues, type BindingContext } from "./log-scan-bindings.js";
import { isSensitiveBindingName } from "./log-sensitive-names.js";

interface ScanContext extends BindingContext {
  descriptors: ReadonlySet<string>;
  isCanonicalSanitizer: (expression: ts.Expression) => boolean;
  resolvedExpressionName: (expression: ts.Expression) => string | undefined;
  resolvedAccessedPropertyName: (expression: ts.Expression) => string | undefined;
  resolvingAliases: Set<ts.Node>;
}

function baseSensitive(name: string, context: ScanContext): boolean {
  return !context.descriptors.has(name) && isSensitiveBindingName(name);
}

function sensitiveAlias(name: string, expression: ts.Identifier, context: ScanContext): boolean {
  const { bindings, resolvingAliases, resolvedAccessedPropertyName } = context;
  const binding = bindingForIdentifier(expression, bindings);
  if (binding === undefined || resolvingAliases.has(binding.node)) return baseSensitive(name, context);
  if (binding.sourceName !== undefined && baseSensitive(binding.sourceName, context)) return true;
  if (binding.sourceExpression === undefined) return baseSensitive(name, context);
  const isKnownDynamicContainer = ts.isElementAccessExpression(expression.parent)
    && expression.parent.expression === expression && resolvedAccessedPropertyName(expression.parent) === undefined;
  resolvingAliases.add(binding.node);
  const values = binding.sourceName === undefined ? [binding.sourceExpression]
    : objectPropertyValues(binding.sourceExpression, binding.sourceName, context, new Set([binding.node]));
  const resolved = values?.some((value) => sensitiveBindingInExpression(value, context, false) !== undefined);
  resolvingAliases.delete(binding.node);
  if (resolved) return true;
  return !isKnownDynamicContainer && baseSensitive(name, context);
}

function sensitive(name: string, expression: ts.Expression, context: ScanContext): boolean {
  const property = context.resolvedAccessedPropertyName(expression);
  if (property !== undefined && (ts.isPropertyAccessExpression(expression) || ts.isElementAccessExpression(expression))) {
    const values = objectPropertyValues(expression.expression, property, context, new Set());
    if (values?.some((value) => sensitiveBindingInExpression(value, context, false) !== undefined)) return true;
  }
  if (ts.isIdentifier(expression)) return sensitiveAlias(name, expression, context);
  return baseSensitive(name, context);
}

function sensitiveCall(expression: ts.CallExpression, context: ScanContext, follow: boolean): string | undefined {
  const { isCanonicalSanitizer, resolvedExpressionName } = context;
  const target = expression.expression;
  if (isCanonicalSanitizer(target)) return undefined;
  if (ts.isPropertyAccessExpression(target) && target.name.text === "map"
    && expression.arguments.some((argument) => isCanonicalSanitizer(argument))) return undefined;
  const callee = resolvedExpressionName(target);
  if (callee !== undefined && sensitive(callee, target, context)) return callee;
  if (ts.isPropertyAccessExpression(target)) {
    const receiver = sensitiveBindingInExpression(target.expression, context, follow);
    if (receiver !== undefined) return receiver;
  }
  return sensitiveArgument(expression, context, follow);
}

function sensitiveArgument(expression: ts.CallExpression, context: ScanContext, follow: boolean): string | undefined {
  const target = expression.expression;
  const transparent = ts.isIdentifier(target) && target.text === "String"
    || ts.isPropertyAccessExpression(target) && target.name.text === "stringify";
  if (follow || transparent) {
    for (const argument of expression.arguments) {
      const found = sensitiveBindingInExpression(argument, context, follow);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function sensitiveRead(expression: ts.Expression, context: ScanContext, follow: boolean): string | undefined {
  const name = context.resolvedExpressionName(expression);
  if (name !== undefined) return sensitive(name, expression, context) ? name : undefined;
  if (!ts.isElementAccessExpression(expression)) return undefined;
  if (expression.argumentExpression !== undefined) {
    const key = sensitiveBindingInExpression(expression.argumentExpression, context, follow);
    if (key !== undefined) return key;
  }
  const receiver = context.resolvedExpressionName(expression.expression);
  return receiver !== undefined && sensitive(receiver, expression.expression, context) ? receiver : undefined;
}

function sensitiveLiteral(
  expression: ts.ArrayLiteralExpression | ts.ObjectLiteralExpression,
  context: ScanContext,
  follow: boolean,
): string | undefined {
  const entries = ts.isArrayLiteralExpression(expression) ? expression.elements : expression.properties;
  for (const member of entries) {
    const value = ts.isSpreadAssignment(member) || ts.isSpreadElement(member) ? member.expression
      : ts.isPropertyAssignment(member) ? member.initializer
      : ts.isShorthandPropertyAssignment(member) ? member.name
      : ts.isExpression(member) ? member : undefined;
    if (value === undefined) continue;
    const found = sensitiveBindingInExpression(value, context, follow);
    if (found !== undefined) return found;
  }
  return undefined;
}

export function sensitiveBindingInExpression(
  expression: ts.Expression, context: ScanContext, follow = true,
): string | undefined {
  const scan = (child: ts.Expression) => sensitiveBindingInExpression(child, context, follow);
  if (ts.isNonNullExpression(expression) || ts.isParenthesizedExpression(expression)
    || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) return scan(expression.expression);
  if (ts.isConditionalExpression(expression)) return scan(expression.whenTrue) ?? scan(expression.whenFalse);
  if (ts.isBinaryExpression(expression)) return scan(expression.left) ?? scan(expression.right);
  if (ts.isArrayLiteralExpression(expression) || ts.isObjectLiteralExpression(expression)) {
    return sensitiveLiteral(expression, context, follow);
  }
  if (ts.isCallExpression(expression)) return sensitiveCall(expression, context, follow);
  return sensitiveRead(expression, context, follow);
}
