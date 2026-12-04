import { dirname, join, normalize as normalizePath } from "node:path";
import ts from "typescript";
import {
  aliasBindings,
  bindingForIdentifier,
  bindingName,
  diagnosticContextAliases,
  diagnosticSinkAliases,
  objectPropertyValues,
  propertyNameText,
} from "./log-scan-bindings.js";

const SENSITIVE_ROOTS = [
  "password", "passwd", "passphrase", "secret", "credential", "privatekey",
  "apikey", "accesskey", "authtoken", "bearertoken", "sessiontoken", "refreshtoken",
  "cookie", "storagestate", "ssn",
] as const;

/** Person values whose canonical binding names do not contain a credential root. */
const DIRECT_IDENTIFIER_BINDING_NAMES = new Set([
  "approvableeids",
  "approvedemplid",
  "bindingeid",
  "candidateeids",
  "crmeid",
  "datesobservedeid",
  "displayedeid",
  "displayedeidafterstage",
  "displayedeidraw",
  "disagreeing",
  "disagreeingname",
  "documenteid",
  "documenteidinput",
  "documenteidsecretvalue",
  "documenteidtext",
  "documenteidvalue",
  "eid",
  "eidsuffix",
  "employeeeid",
  "employeeid",
  "employeename",
  "emplid",
  "expectedeid",
  "expectedeidinput",
  "expectedname",
  "fulleid",
  "idempotencykey",
  "matchedeid",
  "namesearcheid",
  "naturalkey",
  "observedeid",
  "observedemployeeid",
  "outputeid",
  "parsedeid",
  "ppseid",
  "permanentkey",
  "queriedeid",
  "raweid",
  "recordobservedeid",
  "roweid",
  "sweepsubjectemplid",
  "timekeepername",
  "tieeids",
  "unreadableeid",
]);

function isDirectIdentifierBindingName(name: string): boolean {
  const normalized = normalize(name);
  if (DIRECT_IDENTIFIER_BINDING_NAMES.has(normalized)) return true;
  const compact = name.replaceAll(/[^A-Za-z0-9]/gu, "");
  const structuralFamily = /(?:Eid|Eids|EIDs|EmplId|EmplIds|EmployeeId|EmployeeIds)$/u.test(compact);
  if (!structuralFamily) return false;

  return !/(?:matches|equals|differsfrom|contains)[a-z0-9]*(?:eids?|emplids?|employeeids?)$/u
    .test(normalized);
}

// Credential descriptor suffixes name metadata, not credential values.
const DESCRIPTOR_SUFFIXES = [
  "name", "names", "id", "ids", "path", "paths", "prefix", "prefixes",
  "file", "files", "family", "families", "spec", "specs", "env", "envs",
  "count", "length", "label", "labels", "kind", "type", "classification",
  "field", "fields", "schema", "policy", "poll", "polls", "pollms",
] as const;

function normalize(name: string): string {
  return name.toLowerCase().replaceAll(/[^a-z0-9]/g, "");
}

function isDescriptorSuffixed(normalized: string, root: string): boolean {
  return DESCRIPTOR_SUFFIXES.some((suffix) =>
    normalized.endsWith(suffix) && normalized.length > root.length);
}

function isCredentialDescriptorBindingName(name: string): boolean {
  const normalized = normalize(name);
  const root = SENSITIVE_ROOTS.find((candidate) => normalized.includes(candidate));
  return root !== undefined && isDescriptorSuffixed(normalized, root);
}

export function isSensitiveBindingName(name: string): boolean {
  const normalized = normalize(name);
  if (isDirectIdentifierBindingName(name)) return true;
  const root = SENSITIVE_ROOTS.find((candidate) => normalized.includes(candidate));
  if (root === undefined) return false;
  return !isCredentialDescriptorBindingName(name);
}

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


function sensitiveBindingInExpression(
  expression: ts.Expression,
  sensitive: (name: string, expression: ts.Expression) => boolean,
  isCanonicalSanitizer: (expression: ts.Expression) => boolean,
  followUnknownCallArguments = true,
  expressionName: (expression: ts.Expression) => string | undefined = bindingName,
): string | undefined {
  if (ts.isNonNullExpression(expression) || ts.isParenthesizedExpression(expression)
    || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) {
    return sensitiveBindingInExpression(
      expression.expression,
      sensitive,
      isCanonicalSanitizer,
      followUnknownCallArguments,
      expressionName,
    );
  }
  if (ts.isConditionalExpression(expression)) {
    return sensitiveBindingInExpression(
      expression.whenTrue,
      sensitive,
      isCanonicalSanitizer,
      followUnknownCallArguments,
      expressionName,
    ) ?? sensitiveBindingInExpression(
      expression.whenFalse,
      sensitive,
      isCanonicalSanitizer,
      followUnknownCallArguments,
      expressionName,
    );
  }
  if (ts.isBinaryExpression(expression)) {
    return sensitiveBindingInExpression(
      expression.left,
      sensitive,
      isCanonicalSanitizer,
      followUnknownCallArguments,
      expressionName,
    ) ?? sensitiveBindingInExpression(
      expression.right,
      sensitive,
      isCanonicalSanitizer,
      followUnknownCallArguments,
      expressionName,
    );
  }
  if (ts.isArrayLiteralExpression(expression)) {
    for (const element of expression.elements) {
      if (ts.isSpreadElement(element)) {
        const found = sensitiveBindingInExpression(
          element.expression,
          sensitive,
          isCanonicalSanitizer,
          followUnknownCallArguments,
          expressionName,
        );
        if (found !== undefined) return found;
      } else if (ts.isExpression(element)) {
        const found = sensitiveBindingInExpression(
          element,
          sensitive,
          isCanonicalSanitizer,
          followUnknownCallArguments,
          expressionName,
        );
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }
  if (ts.isObjectLiteralExpression(expression)) {
    for (const member of expression.properties) {
      const value = ts.isSpreadAssignment(member)
        ? member.expression
        : ts.isPropertyAssignment(member)
          ? member.initializer
          : ts.isShorthandPropertyAssignment(member)
            ? member.name
            : undefined;
      if (value === undefined) continue;
      const found = sensitiveBindingInExpression(
        value,
        sensitive,
        isCanonicalSanitizer,
        followUnknownCallArguments,
        expressionName,
      );
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (ts.isCallExpression(expression)) {
    if (isCanonicalSanitizer(expression.expression)) return undefined;
    if (ts.isPropertyAccessExpression(expression.expression)
      && expression.expression.name.text === "map"
      && expression.arguments.some((argument) =>
        isCanonicalSanitizer(argument))) return undefined;

    const callee = expressionName(expression.expression);
    if (callee !== undefined && sensitive(callee, expression.expression)) return callee;
    if (ts.isPropertyAccessExpression(expression.expression)) {
      const receiver = sensitiveBindingInExpression(
        expression.expression.expression,
        sensitive,
        isCanonicalSanitizer,
        followUnknownCallArguments,
        expressionName,
      );
      if (receiver !== undefined) return receiver;
    }
    const transparentlyCarriesArguments = ts.isIdentifier(expression.expression)
      && expression.expression.text === "String"
      || ts.isPropertyAccessExpression(expression.expression)
        && expression.expression.name.text === "stringify";
    if (followUnknownCallArguments || transparentlyCarriesArguments) {
      for (const argument of expression.arguments) {
        const found = sensitiveBindingInExpression(
          argument,
          sensitive,
          isCanonicalSanitizer,
          followUnknownCallArguments,
          expressionName,
        );
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }

  const name = expressionName(expression);
  if (name !== undefined && sensitive(name, expression)) return name;
  if (name === undefined && ts.isElementAccessExpression(expression)) {
    const argument = expression.argumentExpression;
    if (argument !== undefined) {
      const sensitiveKey = sensitiveBindingInExpression(
        argument,
        sensitive,
        isCanonicalSanitizer,
        followUnknownCallArguments,
        expressionName,
      );
      if (sensitiveKey !== undefined) return sensitiveKey;
    }
    const receiverName = expressionName(expression.expression);
    if (receiverName !== undefined && sensitive(receiverName, expression.expression)) {
      return receiverName;
    }
  }
  return undefined;
}

function descriptorLoopBindings(source: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  function visit(node: ts.Node): void {
    if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)) {
      const source = bindingName(node.expression);
      const isDescriptorCollection = source !== undefined
        && SENSITIVE_ROOTS.some((root) => normalize(source).includes(root))
        && !isSensitiveBindingName(source);
      if (isDescriptorCollection) {
        for (const declaration of node.initializer.declarations) {
          if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return names;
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

/** Descriptor title/subtitle callbacks are typed UI projection, not diagnostics. */
function isCanonicalDescriptorSpecObject(
  object: ts.ObjectLiteralExpression,
  isCanonicalDescriptorFactory: (expression: ts.Expression) => boolean,
  isCanonicalStepFactory: (expression: ts.Expression) => boolean,
): boolean {
  const call = object.parent;
  if (ts.isCallExpression(call)
    && call.arguments.at(-1) === object
    && isCanonicalDescriptorFactory(call.expression)) return true;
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
  callbackNames: ReadonlySet<string>,
  isCanonicalStepFactory: (expression: ts.Expression) => boolean,
): boolean {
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

function isDescriptorPresentationTemplateSpan(
  node: ts.TemplateSpan,
  isCanonicalDescriptorFactory: (expression: ts.Expression) => boolean,
  isCanonicalStepFactory: (expression: ts.Expression) => boolean,
): boolean {
  return isDescriptorCallbackTemplateSpan(
    node,
    isCanonicalDescriptorFactory,
    "presentation",
    new Set(["title", "subtitle"]),
    isCanonicalStepFactory,
  );
}

function isDescriptorIdentityTemplateSpan(
  node: ts.TemplateSpan,
  isCanonicalDescriptorFactory: (expression: ts.Expression) => boolean,
  isCanonicalStepFactory: (expression: ts.Expression) => boolean,
): boolean {
  return isDescriptorCallbackTemplateSpan(
    node,
    isCanonicalDescriptorFactory,
    "identity",
    new Set(["matchKey"]),
    isCanonicalStepFactory,
  );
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
  const descriptors = descriptorLoopBindings(source);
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
  const bindings = aliasBindings(source);
  const stepFactoryImports = importedCanonicalBindings(path, source,
    CANONICAL_WORKFLOW_DEFINITION_MODULE, new Set(["defineStep"]));
  const staticExpressionText = (
    raw: ts.Expression,
    resolving: ReadonlySet<ts.Node> = new Set(),
  ): string | undefined => {
    const expression = ts.isNonNullExpression(raw) || ts.isParenthesizedExpression(raw)
      || ts.isAsExpression(raw) || ts.isSatisfiesExpression(raw)
      ? raw.expression
      : raw;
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
  const resolvingAliases = new Set<ts.Node>();
  const baseSensitive = (name: string): boolean => !descriptors.has(name) && isSensitiveBindingName(name);
  const sensitive = (name: string, expression: ts.Expression): boolean => {
    const property = resolvedAccessedPropertyName(expression);
    if (property !== undefined && (ts.isPropertyAccessExpression(expression)
      || ts.isElementAccessExpression(expression))) {
      const values = objectPropertyValues(
        expression.expression,
        property,
        bindings,
        new Set(),
        staticExpressionText,
      );
      if (values !== undefined) {
        for (const value of values) {
          if (sensitiveBindingInExpression(
            value,
            sensitive,
            isCanonicalSanitizer,
            false,
            resolvedExpressionName,
          ) !== undefined) {
            return true;
          }
        }
      }
      return baseSensitive(name);
    }
    if (ts.isIdentifier(expression)) {
      const binding = bindingForIdentifier(expression, bindings);
      const isKnownDynamicContainer = ts.isElementAccessExpression(expression.parent)
        && expression.parent.expression === expression
        && resolvedAccessedPropertyName(expression.parent) === undefined
        && binding?.sourceExpression !== undefined;
      if (binding !== undefined && !resolvingAliases.has(binding.node)) {
        if (binding.sourceName !== undefined && baseSensitive(binding.sourceName)) return true;
        if (binding.sourceExpression !== undefined) {
          resolvingAliases.add(binding.node);
          const resolved = binding.sourceName === undefined
            ? sensitiveBindingInExpression(
              binding.sourceExpression,
              sensitive,
              isCanonicalSanitizer,
              false,
              resolvedExpressionName,
            ) !== undefined
            : (objectPropertyValues(
              binding.sourceExpression,
              binding.sourceName,
              bindings,
              new Set([binding.node]),
              staticExpressionText,
            )?.some((value) =>
              sensitiveBindingInExpression(
                value,
                sensitive,
                isCanonicalSanitizer,
                false,
                resolvedExpressionName,
              ) !== undefined) ?? false);
          resolvingAliases.delete(binding.node);
          if (resolved) return true;
          if (isKnownDynamicContainer) return false;
        }
      }
    }
    if (baseSensitive(name)) return true;
    return false;
  };
  const contextAliases = diagnosticContextAliases(source);
  const sinkKindOf = diagnosticSinkAliases(
    source,
    contextAliases,
    bindings,
    staticExpressionText,
    importedCanonicalBindings(path, source, "src/backend/logs/debug-events.ts", new Set(["createDebugEventWriter"])),
  );

  function report(node: ts.Node, name: string, why: string): void {
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    violations.push(`${path}:${String(position.line + 1)}:${String(position.character + 1)}: ${why} ${name}`);
  }

  function visit(node: ts.Node): void {
    if (ts.isTemplateSpan(node)) {
      const name = sensitiveBindingInExpression(
        node.expression,
        sensitive,
        isCanonicalSanitizer,
        true,
        resolvedExpressionName,
      );
      if (name !== undefined
        && (!isDirectIdentifierBindingName(name)
          || (!isDescriptorPresentationTemplateSpan(node, isCanonicalDescriptorFactory, isCanonicalStepFactory)
            && !isDescriptorIdentityTemplateSpan(node, isCanonicalDescriptorFactory, isCanonicalStepFactory)))) {
        report(node.expression, name, "template interpolates credential-named");
      }
    }
    if (ts.isCallExpression(node)) {
      const sinkKind = sinkKindOf(node.expression);
      const diagnosticArguments = sinkKind === "second-argument"
        ? node.arguments.slice(1, 2)
        : sinkKind === "all-arguments" ? node.arguments : [];
      for (const argument of diagnosticArguments) {
        const name = sensitiveBindingInExpression(
          argument,
          sensitive,
          isCanonicalSanitizer,
          true,
          resolvedExpressionName,
        );
        if (name !== undefined) {
          report(argument, name, "diagnostic sink receives credential-named");
        }
      }
    }
    if (ts.isNewExpression(node)
      && sinkKindOf(node.expression) === "all-arguments") {
      for (const argument of node.arguments ?? []) {
        const name = sensitiveBindingInExpression(
          argument,
          sensitive,
          isCanonicalSanitizer,
          true,
          resolvedExpressionName,
        );
        if (name !== undefined) report(argument, name, "diagnostic sink receives credential-named");
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return violations;
}
