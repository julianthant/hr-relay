import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, normalize as normalizePath } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import {
  auditCountAllowlist,
  gitVisibleFiles,
  REPO_ROOT,
  type CountAllowlist,
} from "../support/helpers/guard-files.js";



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

/** The name an expression would be reported under, or undefined when it has none. */
function bindingName(expression: ts.Expression): string | undefined {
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

function aliasBindings(source: ts.SourceFile): readonly AliasBinding[] {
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

function bindingForIdentifier(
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


function objectPropertyValues(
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

function diagnosticContextAliases(source: ts.SourceFile): ReadonlySet<string> {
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

function diagnosticSinkAliases(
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

function propertyNameText(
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

let currentRebuildSources: readonly string[] | undefined;
let currentRebuildViolations: readonly string[] | undefined;

function rebuildSources(): readonly string[] {
  currentRebuildSources ??= gitVisibleFiles(["src"]).filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  return currentRebuildSources;
}

function rebuildViolations(): readonly string[] {
  currentRebuildViolations ??= rebuildSources().flatMap((path) =>
    findSecretInterpolations(path, readFileSync(join(REPO_ROOT, path), "utf8")));
  return currentRebuildViolations;
}

/** file (relative to repo root) -> { count, reason }; empty = no reviewed exception. */
const ALLOWLIST: CountAllowlist = {};

describe("no secret values in logs", () => {
  it("follows canonical debug writer factories, aliases and destructured emitters", () => {
    const source = [
      'import { createDebugEventWriter as make } from "../backend/logs/debug-events.js";',
      'export function leak(eid: string, password: string) {',
      '  const writer = make({}); const alias = writer; const { emit } = alias;',
      '  alias.emit({ correlationId: eid });',
      '  emit({ message: password });',
      '  make({}).emit({ message: password });',
      '}',
    ].join("\n");
    assert.equal(findSecretInterpolations("src/core/debug-factory-leak.ts", source).length, 3);
  });
  it("rejects credential and person values at debug and client report call sites", () => {
    const source = [
      "export function leak(password: string, eid: string, employeeName: string) {",
      "  debugEvents.emit({ message: password });",
      "  deps.debugEvents.emit({ correlationId: eid });",
      "  client.reportError({ message: employeeName });",
      "}",
    ].join("\n");
    assert.equal(findSecretInterpolations("src/core/debug-leak.ts", source).length, 3);
    assert.deepEqual(findSecretInterpolations("src/core/debug-safe.ts",
      'debugEvents.emit({ category: "worker", phase: "failed", reason: "worker-failed", correlationId: runId });'), []);
  });
  it("scans a non-vacuous rebuild tree that actually contains interpolated diagnostics", () => {
    const files = rebuildSources();
    assert.equal(files.length > 0, true, "src resolved zero scannable source files");


    const templates = files.filter((path) =>
      readFileSync(join(REPO_ROOT, path), "utf8").includes("${"));
    assert.equal(templates.includes("src/models/config/secrets.ts"), true);
    assert.equal(templates.length > 1, true);
  });

  it("recognizes the exact local display symbol while refusing impostors and shadowed callbacks", () => {
    const path = "src/core/local-display.ts";
    const source = [
      'import { directIdentifierDisplay as display } from "../rules/redaction/redaction.js";',
      'export function explain(eid: string) { throw new Error(`subject ${display(eid)}`); }',
    ].join("\n");
    assert.deepEqual(findSecretInterpolations(path, source), []);
    assert.ok(findSecretInterpolations(path, source.replace("../rules/redaction/redaction.js", "../domain/impostor.js")).length > 0);
    assert.ok(findSecretInterpolations(path, source.replace("explain(eid: string)", "explain(eid: string, display: (value: string) => string)")).length > 0);
    assert.ok(findSecretInterpolations(path, 'export function explain(password: string) { throw new Error(`secret ${password}`); }').length > 0);
  });

  it("keeps every rebuild diagnostic free of credential-named interpolation", () => {
    assert.deepEqual(rebuildViolations(), []);
  });

  it("keeps the reviewed allowlist shrink-only and non-stale", () => {
    const counts = new Map<string, number>();
    for (const violation of rebuildViolations()) {
      const file = violation.slice(0, violation.indexOf(":"));
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
    assert.deepEqual(
      auditCountAllowlist(counts, ALLOWLIST, {
        unallowlisted: (file, count) => `${file}: ${String(count)} credential-named interpolation(s); pass a classified field to the redaction contract instead.`,
        changed: (file, expected, actual) => `${file}: allowlisted ${String(expected)} interpolation(s) but found ${String(actual)}.`,
        stale: (file, expected) => `${file}: allowlist claims ${String(expected)} interpolation(s) but none remain; drop the entry.`,
      }),
      [],
    );
  });

  it("flags templates, person-secret values, property reads, and bare diagnostic arguments", () => {
    const violations = findSecretInterpolations("src/core/leak.ts", [
      "declare const log: { info(message: unknown): void };",
      "export function leak(password: string, employeeName: string, timekeeperName: string,",
      "  employeeNameSecretValue: string, timekeeperNameSecretValue: string,",
      "  auth: { apiKey: string; secretValue: string }) {",
      "  log.info(`login as ${password}`);",
      "  log.info(`employee ${employeeName}`);",
      "  log.info(`timekeeper ${timekeeperName}`);",
      "  log.info(`employee ${employeeNameSecretValue}`);",
      "  log.info(`timekeeper ${timekeeperNameSecretValue}`);",
      "  log.info(`key ${auth.apiKey}`);",
      '  log.info(`state ${auth["secretValue"]}`);',
      "  log.info(password);",
      "  console.error(auth.apiKey);",
      "  throw new Error(`could not authenticate with ${password}`);",
      "}",
    ].join("\n"));
    assert.equal(violations.length, 10, violations.join("\n"));
    assert.equal(violations.filter((violation) => violation.includes("template interpolates")).length, 8);
    assert.equal(violations.filter((violation) => violation.includes("diagnostic sink receives")).length, 2);
  });

  it("flags the closed EID binding family in templates and diagnostic arguments", () => {
    const eidBindings = [
      "eid",
      "emplId",
      "documentEid",
      "documentEidText",
      "documentEidValue",
      "employeeId",
      "employeeEid",
      "approvedEmplId",
      "bindingEid",
      "candidateEids",
      "crmEid",
      "datesObservedEid",
      "displayedEid",
      "expectedEid",
      "fullEid",
      "matchedEid",
      "nameSearchEid",
      "observedEid",
      "observedEmployeeId",
      "outputEid",
      "parsedEid",
      "ppsEid",
      "queriedEid",
      "rawEid",
      "recordObservedEid",
      "rowEid",
      "sweepSubjectEmplId",
      "unreadableEid",
      "eidSuffix",
    ] as const;
    for (const binding of eidBindings) assert.equal(isSensitiveBindingName(binding), true, binding);

    const violations = findSecretInterpolations("src/core/eid-leak.ts", [
      "declare const log: { info(message: unknown): void };",
      "export function leak(eid: string, input: { emplId: string; documentEid: string; employeeId: string; candidateEids: string[]; observedEmployeeId: string }) {",
      "  log.info(`subject ${eid}`);",
      "  throw new Error(`expected ${input.emplId}; document ${input.documentEid}`);",
      "  console.error(input.employeeId);",
      "  log.info(`candidates ${input.candidateEids.join(\", \")}`);",
      "  log.info(`observed ${input.observedEmployeeId}`);",
      "  log.info(`conditional ${eid.length === 8 ? eid : \"\"}`);",
      "  log.info(`coerced ${String(input.emplId)}`);",
      "}",
    ].join("\n"));
    assert.equal(violations.length, 8, violations.join("\n"));
  });

  it("flags person values in a member logger's fields", () => {
    const violations = findSecretInterpolations("src/core/field-leak.ts", [
      "declare const deps: { log: { info(message: string, fields?: object): void } };",
      "export function leak(ctx: typeof deps, output: { method: string; candidateEids: string[] }) {",
      '  ctx.log.info("Identity cross-check", { method: output.method, candidateEids: output.candidateEids.join(", ") });',
      '  deps.log.warn("Identity cross-check", { eids: output.candidateEids });',
      '  ctx.log.info("Identity cross-check", { method: output.method, candidates: output.candidateEids.length });',
      "}",
    ].join("\n"));
    assert.equal(violations.length, 2, violations.join("\n"));
  });

  it("exempts only a canonical imported redaction helper, including an import alias", () => {
    assert.deepEqual(findSecretInterpolations("src/core/safe.ts", [
      'import { directIdentifierDigestReference as safeReference } from "../rules/redaction/redaction.js";',
      "export function safe(eid: string) {",
      "  throw new Error(`subject ${safeReference(eid)}`);",
      "}",
    ].join("\n")), []);

    const localSpoof = findSecretInterpolations("src/core/spoof.ts", [
      "function directIdentifierDigestReference(value: string): string { return value; }",
      "export function leak(eid: string) {",
      "  throw new Error(`subject ${directIdentifierDigestReference(eid)}`);",
      "}",
    ].join("\n"));
    assert.equal(localSpoof.length, 1, localSpoof.join("\n"));

    const shadowedImport = findSecretInterpolations("src/core/shadow.ts", [
      'import { directIdentifierDigestReference as safeReference } from "../rules/redaction/redaction.js";',
      "export function leak(eid: string, safeReference: (value: string) => string) {",
      "  throw new Error(`subject ${safeReference(eid)}`);",
      "}",
    ].join("\n"));
    assert.equal(shadowedImport.length, 1, shadowedImport.join("\n"));

    const mixedScopes = findSecretInterpolations("src/core/mixed-scopes.ts", [
      'import { directIdentifierDigestReference as safeReference } from "../rules/redaction/redaction.js";',
      "export function safe(eid: string) {",
      "  throw new Error(`subject ${safeReference(eid)}`);",
      "}",
      "export function leak(eid: string, safeReference: (value: string) => string) {",
      "  throw new Error(`subject ${safeReference(eid)}`);",
      "}",
    ].join("\n"));
    assert.equal(mixedScopes.length, 1, mixedScopes.join("\n"));
  });

  it("exempts only a descriptor presentation callback's direct return expression", () => {
    assert.deepEqual(findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor } from "../../workflow-kit/workflow.js";',
      "export const descriptor = defineWorkflowDescriptor({",
      "  presentation: {",
      "    title: (input: { emplId: string }) => `EID ${input.emplId}` ,",
      "    subtitle: (input: { eid: string; show: boolean }) => (input.show ? `EID ${input.eid}` : undefined),",
      "  },",
      "});",
    ].join("\n")), []);

    assert.deepEqual(findSecretInterpolations("src/workflows/example/workflow.ts", [
      'import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";',
      "export const workflow = defineWorkflow({",
      "  presentation: {",
      "    title: (input: { emplId: string }) => `EID ${input.emplId}` ,",
      "    subtitle: (input: { eid: string }) => `EID ${input.eid}` ,",
      "  },",
      "});",
    ].join("\n")), []);

    const violations = findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor } from "../../workflow-kit/workflow.js";',
      "export const descriptor = defineWorkflowDescriptor({",
      "  presentation: {",
      "    title: (input: { emplId: string }) => {",
      "      const diagnostic = `unexpected ${input.emplId}`;",
      "      return diagnostic;",
      "    },",
      "    subtitle: (input: { eid: string }) => [input.eid].map((eid) => `nested ${eid}`).join(\"\"),",
      "  },",
      "});",
    ].join("\n"));
    assert.equal(violations.length, 2, violations.join("\n"));

    const lookalike = findSecretInterpolations("src/workflows/example/descriptor.ts", [
      "export const descriptor = {",
      "  presentation: { title: (input: { emplId: string }) => `EID ${input.emplId}` },",
      "};",
    ].join("\n"));
    assert.equal(lookalike.length, 1, lookalike.join("\n"));

    const shadowedFactory = findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor as defineDescriptor } from "../../workflow-kit/workflow.js";',
      "export function spoof(defineDescriptor: (value: unknown) => unknown, emplId: string) {",
      "  return defineDescriptor({ presentation: { title: () => `EID ${emplId}` } });",
      "}",
    ].join("\n"));
    assert.equal(shadowedFactory.length, 1, shadowedFactory.join("\n"));
  });

  it("exempts a durable match key only on the canonical descriptor identity argument", () => {
    assert.deepEqual(findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor } from "../../workflow-kit/workflow.js";',
      "export const descriptor = defineWorkflowDescriptor({",
      "  identity: { matchKey: (input: { emplId: string }) => `eid:${input.emplId}` },",
      "});",
    ].join("\n")), []);

    const lookalike = findSecretInterpolations("src/workflows/example/descriptor.ts", [
      "export const descriptor = {",
      "  identity: { matchKey: (input: { emplId: string }) => `eid:${input.emplId}` },",
      "};",
    ].join("\n"));
    assert.equal(lookalike.length, 1, lookalike.join("\n"));
  });

  it("recognizes only direct presentation and identity returns in canonical step proof recipes", () => {
    const path = "src/workflows/example/steps/read/step.ts";
    const source = [
      'import { defineStep as step } from "../../../../workflow-kit/workflow-definition.js";',
      "export const definition = step({ group, proof: { build: () => ({",
      "  identity: { matchKey: (input: { emplId: string }) => `eid:${input.emplId}` },",
      "  presentation: { title: (input: { employeeName: string }) => `${input.employeeName}` },",
      "}) } });",
    ].join("\n");
    assert.deepEqual(findSecretInterpolations(path, source), []);
    const spoofed = source.replace("../../../../workflow-kit/workflow-definition.js", "../../../../domain/impostor.js");
    assert.equal(findSecretInterpolations(path, spoofed).length, 2);
    assert.equal(findSecretInterpolations(path, source.replace("proof:", "other:")).length, 2);
    const shadowed = source.replace("export const definition", "function spoof(step: (value: unknown) => unknown) { const definition") + "\n}";
    assert.equal(findSecretInterpolations(path, shadowed).length, 2);
    const diagnostic = source.replace("=> `${input.employeeName}`", "=> { console.error(input.employeeName); return `${input.employeeName}`; }");
    assert.equal(findSecretInterpolations(path, diagnostic).length, 1);
    const local = source.replace("=> `${input.employeeName}`", "=> { const message = `${input.employeeName}`; return message; }");
    assert.equal(findSecretInterpolations(path, local).length, 1);
  });

  it("follows aliases into concatenation, join, Error, ctx.fail, and an aliased sink", () => {
    const violations = findSecretInterpolations("src/core/alias-leak.ts", [
      "export function leak(",
      "  eid: string, expectedName: string, candidateEids: string[],",
      "  ctx: { fail(code: string, message: string): never },",
      ") {",
      "  const alias = eid;",
      "  const renamed = alias;",
      "  const fail = ctx.fail;",
      '  const concatenated = "subject " + renamed;',
      '  const joined = candidateEids.join(", ");',
      "  new Error(expectedName);",
      "  new Error(concatenated);",
      "  new Error(joined);",
      "  Error(eid);",
      '  ctx.fail("subject-mismatch", renamed);',
      '  fail("subject-mismatch", expectedName);',
      "}",
    ].join("\n"));

    assert.equal(violations.length, 6, violations.join("\n"));
  });

  it("follows destructured and aliased console/logger methods through call, apply, and bind", () => {
    const violations = findSecretInterpolations("src/core/sink-method-leak.ts", [
      "declare const logger: { warn(message: unknown): void };",
      "export function leak(password: string) {",
      "  const { error: emit } = console;",
      "  const { warn } = logger;",
      "  const sink = console.info;",
      "  emit(password);",
      "  warn(password);",
      "  sink(password);",
      "  emit.call(console, password);",
      "  warn.apply(logger, [password]);",
      "  const bound = console.error.bind(console);",
      "  bound(password);",
      "  const aliasedBound = emit.bind(console);",
      "  aliasedBound(password);",
      "  const call = warn.call;",
      "  call(logger, password);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 8, violations.join("\n"));
  });

  it("follows diagnostic sinks through object and array packing and destructuring", () => {
    const violations = findSecretInterpolations("src/core/packed-sink-leak.ts", [
      "declare const logger: { warn(message: unknown): void };",
      "export function leak(password: string, runtimeKey: string) {",
      "  const payload = { emit: console.error };",
      "  const list = [logger.warn];",
      "  const { emit } = payload;",
      "  const [warn] = list;",
      "  payload.emit(password);",
      "  list[0](password);",
      "  emit(password);",
      "  warn(password);",
      "  payload[runtimeKey](password);",
      "  const dynamicPayload = { [runtimeKey]: console.error };",
      "  dynamicPayload.emit(password);",
      "  const ordinary = { emit: (value: unknown) => void value };",
      "  ordinary.emit(password);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 6, violations.join("\n"));
  });

  it("follows sensitive object payloads through direct, shorthand, computed, and spread forms", () => {
    const violations = findSecretInterpolations("src/core/object-property-leak.ts", [
      "declare const log: { info(message: unknown): void };",
      "export function leak(password: string) {",
      '  const envelope = { message: password, safe: "ok" };',
      '  const computedEnvelope = { ["message"]: password };',
      "  const shorthandEnvelope = { password };",
      "  const spreadEnvelope = { ...envelope };",
      "  const aliasedEnvelope = envelope;",
      "  const { message: diagnostic } = aliasedEnvelope;",
      "  log.info(envelope.message);",
      '  throw new Error(aliasedEnvelope["message"]);',
      "  console.error(diagnostic);",
      "  console.error({ message: password });",
      "  log.info(JSON.stringify({ message: password }));",
      '  console.error({ ["message"]: password });',
      "  console.error({ password });",
      "  console.error({ ...envelope });",
      "  console.error(computedEnvelope.message);",
      "  console.error(shorthandEnvelope);",
      "  console.error(spreadEnvelope);",
      "  log.info(envelope.safe);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 11, violations.join("\n"));
  });

  it("resolves aliased computed keys and fails closed on a dynamic read from a sensitive container", () => {
    const violations = findSecretInterpolations("src/core/computed-property-leak.ts", [
      "export function leak(password: string, runtimeKey: string) {",
      '  const envelope = { message: password, safe: "ok" };',
      '  const messageKey = "message";',
      '  const safeKey = "safe";',
      "  console.error(envelope[messageKey]);",
      "  console.error(envelope[safeKey]);",
      "  console.error(envelope[runtimeKey]);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 2, violations.join("\n"));
  });

  it("resolves aliased computed keys when sensitive containers are constructed", () => {
    const violations = findSecretInterpolations("src/core/computed-construction-leak.ts", [
      "export function leak(password: string, runtimeKey: string) {",
      '  const messageKey = "message";',
      '  const safeKey = "safe";',
      '  const envelope = { [messageKey]: password, [safeKey]: "ok" };',
      "  const dynamicEnvelope = { [runtimeKey]: password };",
      "  console.error(envelope[messageKey]);",
      "  console.error(envelope[safeKey]);",
      "  console.error(dynamicEnvelope.message);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 2, violations.join("\n"));
  });

  it("follows an authority-only natural key through a neutral alias into a diagnostic", () => {
    const violations = findSecretInterpolations("src/core/key-leak.ts", [
      "export function leak(idempotencyKey: string) {",
      "  const key = idempotencyKey;",
      "  throw new Error(`fenced ${key}`);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 1, violations.join("\n"));
  });

  it("follows assignment, function, destructuring, context, and Error aliases", () => {
    const violations = findSecretInterpolations("src/core/alias-families.ts", [
      "export function leak(",
      "  secretValue: string, targetEid: string, input: { personEid: string },",
      "  ctx: { fail(code: string, message: string): never },",
      ") {",
      "  const secretName = secretValue;",
      "  let assigned: string;",
      "  assigned = targetEid;",
      "  function currentIdentity() { return targetEid; }",
      "  const { personEid: destructured } = input;",
      "  const context = ctx;",
      "  const reject = context.fail;",
      "  const Failure = Error;",
      "  throw new Failure(`${secretName} ${assigned} ${currentIdentity()} ${destructured}`);",
      "  reject(\"identity-mismatch\", targetEid);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 5, violations.join("\n"));
  });

  it("detects structural EID and EMPLID families while retaining reviewed descriptors and predicates", () => {
    for (const binding of [
      "targetEid",
      "personEid",
      "currentEid",
      "targetEmplId",
      "currentEmployeeId",
    ]) assert.equal(isSensitiveBindingName(binding), true, binding);

    for (const binding of [
      "targetEidSchema",
      "personEidField",
      "currentEmplIdPath",
      "rowMatchesTerminationEid",
    ]) assert.equal(isSensitiveBindingName(binding), false, binding);
  });

  it("resolves canonical sanitizer and descriptor-factory aliases by provenance", () => {
    assert.deepEqual(findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor } from "../../workflow-kit/workflow.js";',
      'import { directIdentifierDigestReference } from "../../rules/redaction/redaction.js";',
      "const descriptorFactory = defineWorkflowDescriptor;",
      "const safeReference = directIdentifierDigestReference;",
      "export const descriptor = descriptorFactory({",
      "  identity: { matchKey: (input: { targetEid: string }) => `eid:${input.targetEid}` },",
      "  presentation: { title: (input: { personEid: string }) => `EID ${input.personEid}` },",
      "});",
      "export function safe(currentEid: string) {",
      "  throw new Error(`subject ${safeReference(currentEid)}`);",
      "}",
    ].join("\n")), []);

    const spoofed = findSecretInterpolations("src/workflows/example/spoofed.ts", [
      "const descriptorFactory = (value: unknown) => value;",
      "const safeReference = (value: string) => value;",
      "export const descriptor = descriptorFactory({",
      "  identity: { matchKey: (input: { targetEid: string }) => `eid:${input.targetEid}` },",
      "});",
      "export function leak(personEid: string) {",
      "  throw new Error(`subject ${safeReference(personEid)}`);",
      "}",
    ].join("\n"));
    assert.equal(spoofed.length, 2, spoofed.join("\n"));
  });

  it("permits descriptor names that identify a credential without carrying it", () => {
    assert.deepEqual(findSecretInterpolations("src/domain/ok.ts", [
      "declare const log: { info(message: unknown): void };",
      "export function report(spec: { env: string; secretName: string }, credentialPath: string, tokenCount: number) {",
      "  log.info(`missing ${spec.secretName} (${spec.env})`);",
      "  log.info(`credential file ${credentialPath}; ${String(tokenCount)} entries`);",
      "}",
    ].join("\n")), []);

    assert.equal(isSensitiveBindingName("secretName"), false);
    assert.equal(isSensitiveBindingName("credentialPath"), false);
    assert.equal(isSensitiveBindingName("credentialDependencyId"), false);
    assert.equal(isSensitiveBindingName("secretFamily"), false);
    // Value-carrying names that merely LOOK structural stay sensitive.
    assert.equal(isSensitiveBindingName("apiKeys"), true);
    assert.equal(isSensitiveBindingName("secretKey"), true);
    assert.equal(isSensitiveBindingName("privateKey"), true);
    assert.equal(isSensitiveBindingName("UCPATH_PASSWORD"), true);
    assert.equal(isSensitiveBindingName("storageState"), true);
    assert.equal(isSensitiveBindingName("employeeName"), true);
    assert.equal(isSensitiveBindingName("timekeeperName"), true);
    assert.equal(isSensitiveBindingName("employeeNameSecretValue"), true);
    assert.equal(isSensitiveBindingName("timekeeperNameSecretValue"), true);
    assert.equal(isSensitiveBindingName("eidSchema"), false);
    assert.equal(isSensitiveBindingName("rowMatchesTerminationEid"), false);
    assert.equal(isSensitiveBindingName("runId"), false);
  });

  it("treats a loop variable drawn from a descriptor collection as a descriptor", () => {
    assert.deepEqual(findSecretInterpolations("src/domain/ok.ts", [
      "export function audit(dependency: { secretNames?: string[]; secretFiles?: string[] }) {",
      "  const violations: string[] = [];",
      "  for (const secret of dependency.secretNames ?? []) violations.push(`cannot own ${secret}`);",
      "  for (const secretFile of dependency.secretFiles ?? []) violations.push(`cannot own ${secretFile}`);",
      "  return violations;",
      "}",
    ].join("\n")), []);


    assert.equal(findSecretInterpolations("src/domain/bad.ts", [
      "export function leak(pool: { apiKeys: string[] }) {",
      "  for (const secret of pool.apiKeys) console.log(`using ${secret}`);",
      "}",
    ].join("\n")).length, 1);
  });

  it("ignores source-shaped strings and comments", () => {
    assert.deepEqual(findSecretInterpolations("src/domain/ok.ts", [
      'export const doc = "log.info(`login as ${password}`)";',
      "// log.info(`login as ${password}`)",
      "export const plain = 'password';",
    ].join("\n")), []);
  });
});
