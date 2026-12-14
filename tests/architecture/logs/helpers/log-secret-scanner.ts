import { dirname, join, normalize as normalizePath } from "node:path";
import ts from "typescript";
import {
  aliasBindings, bindingForIdentifier, diagnosticContextAliases, propertyNameText, unwrapExpression, type BindingContext,
} from "./log-scan-bindings.js";
import { diagnosticSinkAliases } from "./log-diagnostic-sinks.js";
import { descriptorLoopBindings, isDirectIdentifierBindingName } from "./log-sensitive-names.js";
import { sensitiveBindingInExpression } from "./log-sensitive-expressions.js";

export { isSensitiveBindingName } from "./log-sensitive-names.js";

const CANONICAL_REDACTION_MODULE = "src/rules/redaction/redaction.ts";
const CANONICAL_DIAGNOSTIC_EXPORTS = new Set([
  "directIdentifierDigestReference",
  "directIdentifierDisplay",
  "maskedEid",
  "redactedEvidenceId",
]);
const CANONICAL_WORKFLOW_MODULE = "src/workflow-kit/workflow.ts";
const CANONICAL_DESCRIPTOR_FACTORY_EXPORTS = new Set(["defineWorkflowDescriptor"]);
const CANONICAL_WORKFLOW_DEFINITION_MODULE = "src/workflow-kit/workflow-definition.ts";
const CANONICAL_WORKFLOW_DEFINITION_EXPORTS = new Set(["defineWorkflow"]);

function importedCanonicalBindings(
  path: string,
  source: ts.SourceFile,
  canonicalModule: string,
  canonicalExports: ReadonlySet<string>,
): ReadonlySet<string> {
  const imported = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly
      || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const resolved = normalizePath(join(dirname(path), statement.moduleSpecifier.text))
      .replace(/\.js$/u, ".ts");
    if (resolved !== canonicalModule) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      if (element.isTypeOnly) continue;
      const importedName = element.propertyName?.text ?? element.name.text;
      if (canonicalExports.has(importedName)) imported.add(element.name.text);
    }
  }

  return imported;
}

function importedCanonicalSanitizers(path: string, source: ts.SourceFile): ReadonlySet<string> {
  return importedCanonicalBindings(
    path,
    source,
    CANONICAL_REDACTION_MODULE,
    CANONICAL_DIAGNOSTIC_EXPORTS,
  );
}

function enclosingPresentationCallback(
  node: ts.Node,
): ts.ArrowFunction | ts.FunctionExpression | undefined {
  let ancestor: ts.Node | undefined = node.parent;
  while (ancestor !== undefined && !ts.isSourceFile(ancestor)) {
    if (ts.isArrowFunction(ancestor) || ts.isFunctionExpression(ancestor)) return ancestor;
    ancestor = ancestor.parent;
  }
  return undefined;
}

function isWithin(node: ts.Node, expression: ts.Expression): boolean {
  return node.pos >= expression.pos && node.end <= expression.end;
}

function isCanonicalDescriptorSpecObject(
  object: ts.ObjectLiteralExpression,
  isCanonicalDescriptorFactory: (expression: ts.Expression) => boolean,
  isCanonicalStepFactory: (expression: ts.Expression) => boolean,
): boolean {
  const call = object.parent;
  if (ts.isCallExpression(call)
    && call.arguments.at(-1) === object
    && isCanonicalDescriptorFactory(call.expression)) return true;
  return isStepProof(object, isCanonicalStepFactory);
}

function isStepProof(object: ts.ObjectLiteralExpression, isCanonicalStepFactory: (expression: ts.Expression) => boolean): boolean {
  let returned: ts.Node = object;
  while (ts.isParenthesizedExpression(returned.parent)) returned = returned.parent;
  const build = returned.parent;
  if (!ts.isArrowFunction(build) || build.body !== returned
    || !ts.isPropertyAssignment(build.parent) || propertyNameText(build.parent.name) !== "build") return false;
  const proof = build.parent.parent;
  if (!ts.isObjectLiteralExpression(proof) || !ts.isPropertyAssignment(proof.parent)
    || propertyNameText(proof.parent.name) !== "proof") return false;
  const step = proof.parent.parent;
  return ts.isObjectLiteralExpression(step) && ts.isCallExpression(step.parent)
    && step.parent.arguments[0] === step && isCanonicalStepFactory(step.parent.expression);
}

function isDescriptorCallbackTemplateSpan(
  node: ts.TemplateSpan,
  isCanonicalDescriptorFactory: (expression: ts.Expression) => boolean,
  sectionName: "identity" | "presentation",
  isCanonicalStepFactory: (expression: ts.Expression) => boolean,
): boolean {
  const callbackNames = sectionName === "presentation" ? new Set(["title", "subtitle"]) : new Set(["matchKey"]);
  const callback = enclosingPresentationCallback(node);
  if (callback === undefined || !ts.isPropertyAssignment(callback.parent)) return false;
  if (!callbackNames.has(propertyNameText(callback.parent.name) ?? "")) return false;
  const sectionObject = callback.parent.parent;
  const sectionProperty = sectionObject.parent;
  if (!ts.isObjectLiteralExpression(sectionObject)
    || !ts.isPropertyAssignment(sectionProperty)
    || propertyNameText(sectionProperty.name) !== sectionName) return false;
  const descriptorSpec = sectionProperty.parent;
  if (!ts.isObjectLiteralExpression(descriptorSpec)
    || !isCanonicalDescriptorSpecObject(descriptorSpec, isCanonicalDescriptorFactory, isCanonicalStepFactory)) return false;

  if (!ts.isBlock(callback.body)) return isWithin(node, callback.body);
  return callback.body.statements.some((statement) =>
    ts.isReturnStatement(statement)
    && statement.expression !== undefined
    && isWithin(node, statement.expression));
}

function canonicalImports(path: string, source: ts.SourceFile, bindings: BindingContext["bindings"]) {
  const canonicalSanitizerImports = importedCanonicalSanitizers(path, source);
  const descriptorFactoryImports = new Set([
    ...importedCanonicalBindings(
      path,
      source,
      CANONICAL_WORKFLOW_MODULE,
      CANONICAL_DESCRIPTOR_FACTORY_EXPORTS,
    ),
    ...importedCanonicalBindings(
      path,
      source,
      CANONICAL_WORKFLOW_DEFINITION_MODULE,
      CANONICAL_WORKFLOW_DEFINITION_EXPORTS,
    ),
  ]);
  const stepFactoryImports = importedCanonicalBindings(path, source,
    CANONICAL_WORKFLOW_DEFINITION_MODULE, new Set(["defineStep"]));
  const resolvingCanonicalAliases = new Set<ts.Node>();
  const resolvesImportedBinding = (
    expression: ts.Expression,
    imports: ReadonlySet<string>,
  ): boolean => {
    if (!ts.isIdentifier(expression)) return false;
    const binding = bindingForIdentifier(expression, bindings);
    if (binding === undefined) return imports.has(expression.text);
    if (binding.sourceExpression === undefined
      || resolvingCanonicalAliases.has(binding.node)) return false;
    resolvingCanonicalAliases.add(binding.node);
    const resolved = resolvesImportedBinding(binding.sourceExpression, imports);
    resolvingCanonicalAliases.delete(binding.node);
    return resolved;
  };
  const isCanonicalSanitizer = (expression: ts.Expression): boolean =>
    resolvesImportedBinding(expression, canonicalSanitizerImports);
  const isCanonicalDescriptorFactory = (expression: ts.Expression): boolean =>
    resolvesImportedBinding(expression, descriptorFactoryImports);
  const isCanonicalStepFactory = (expression: ts.Expression): boolean =>
    resolvesImportedBinding(expression, stepFactoryImports);
  return { isCanonicalSanitizer, isCanonicalDescriptorFactory, isCanonicalStepFactory };
}

function expressionNames(bindings: BindingContext["bindings"]) {
  const staticExpressionText = (
    raw: ts.Expression,
    resolving: ReadonlySet<ts.Node> = new Set(),
  ): string | undefined => {
    const expression = unwrapExpression(raw);
    if (ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression)) return expression.text;
    if (ts.isNoSubstitutionTemplateLiteral(expression)) return expression.text;
    if (ts.isBinaryExpression(expression)
      && expression.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticExpressionText(expression.left, resolving);
      const right = staticExpressionText(expression.right, resolving);
      return left === undefined || right === undefined ? undefined : `${left}${right}`;
    }
    if (!ts.isIdentifier(expression)) return undefined;
    const binding = bindingForIdentifier(expression, bindings);
    if (binding?.sourceExpression === undefined || resolving.has(binding.node)) return undefined;
    return staticExpressionText(binding.sourceExpression, new Set([...resolving, binding.node]));
  };
  const resolvedExpressionName = (expression: ts.Expression): string | undefined => {
    if (ts.isIdentifier(expression)) return expression.text;
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
    if (ts.isElementAccessExpression(expression) && expression.argumentExpression !== undefined) {
      return staticExpressionText(expression.argumentExpression);
    }
    if (ts.isNonNullExpression(expression) || ts.isParenthesizedExpression(expression)
      || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) {
      return resolvedExpressionName(expression.expression);
    }
    if (ts.isCallExpression(expression)) return resolvedExpressionName(expression.expression);
    if (ts.isBinaryExpression(expression)
      && expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      return resolvedExpressionName(expression.left);
    }
    return undefined;
  };
  const resolvedAccessedPropertyName = (expression: ts.Expression): string | undefined => {
    if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
    return ts.isElementAccessExpression(expression) && expression.argumentExpression !== undefined
      ? staticExpressionText(expression.argumentExpression)
      : undefined;
  };
  return { staticText: staticExpressionText, resolvedExpressionName, resolvedAccessedPropertyName };
}

function scanContext(path: string, source: ts.SourceFile) {
  const bindings = aliasBindings(source);
  const names = expressionNames(bindings);
  const sinkKindOf = diagnosticSinkAliases(source, {
    bindings, staticText: names.staticText, contextAliases: diagnosticContextAliases(source),
    debugFactories: importedCanonicalBindings(path, source, "src/backend/logs/debug-events.ts", new Set(["createDebugEventWriter"])),
  });
  return {
    ...names, ...canonicalImports(path, source, bindings), bindings, sinkKindOf,
    descriptors: descriptorLoopBindings(source), resolvingAliases: new Set<ts.Node>(),
  };
}

function diagnosticArguments(node: ts.Node, context: ReturnType<typeof scanContext>): readonly ts.Expression[] {
  if (ts.isCallExpression(node)) {
    const kind = context.sinkKindOf(node.expression);
    if (kind === "second-argument") return node.arguments.slice(1, 2);
    if (kind === "all-arguments") return node.arguments;
  }
  if (ts.isNewExpression(node) && context.sinkKindOf(node.expression) === "all-arguments") return node.arguments ?? [];
  return [];
}

export function findSecretInterpolations(path: string, content: string): readonly string[] {
  const source = ts.createSourceFile(
    path,
    content,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations: string[] = [];
  const context = scanContext(path, source);
  const { isCanonicalDescriptorFactory, isCanonicalStepFactory } = context;
  function report(node: ts.Node, name: string, why: string): void {
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push(`${path}:${String(position.line + 1)}:${String(position.character + 1)}: ${why} ${name}`);
  }

  function visit(node: ts.Node): void {
    if (ts.isTemplateSpan(node)) {
      const name = sensitiveBindingInExpression(node.expression, context);
      if (name !== undefined && (!isDirectIdentifierBindingName(name)
        || (!isDescriptorCallbackTemplateSpan(node, isCanonicalDescriptorFactory, "presentation", isCanonicalStepFactory)
          && !isDescriptorCallbackTemplateSpan(node, isCanonicalDescriptorFactory, "identity", isCanonicalStepFactory)))) {
        report(node.expression, name, "template interpolates credential-named");
      }
    }
    for (const argument of diagnosticArguments(node, context)) {
      const name = sensitiveBindingInExpression(argument, context);
      if (name !== undefined) report(argument, name, "diagnostic sink receives credential-named");
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return violations;
}
