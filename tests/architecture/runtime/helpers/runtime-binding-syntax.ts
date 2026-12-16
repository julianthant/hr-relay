import { dirname, resolve } from "node:path";
import ts from "typescript";

export function normalize(path: string): string {
  return path.replaceAll("\\", "/");
}

function moduleResolvesTo(file: string, specifier: string, expectedFile: string): boolean {
  if (!specifier.startsWith(".")) return false;
  const raw = resolve(dirname(file), specifier);
  const candidates = [
    raw,
    raw.replace(/\.(?:js|mjs|cjs)$/, ".ts"),
    raw.replace(/\.(?:js|mjs|cjs)$/, ".tsx"),
  ].map(normalize);
  return candidates.includes(normalize(expectedFile));
}

export function propertyName(property: ts.ObjectLiteralElementLike): string | undefined {
  if (!property.name) return undefined;
  if (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name) || ts.isNumericLiteral(property.name)) {
    return property.name.text;
  }
  return undefined;
}

export function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  return ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false);
}

export function hasExactNamedImport(
  source: ts.SourceFile,
  expectedModuleFile: string,
  importedName: string,
  localName: string,
): boolean {
  return source.statements.some((statement) => {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly
      || !ts.isStringLiteral(statement.moduleSpecifier)
      || !moduleResolvesTo(source.fileName, statement.moduleSpecifier.text, expectedModuleFile)) return false;
    const bindings = statement.importClause?.namedBindings;
    return bindings && ts.isNamedImports(bindings) && bindings.elements.some((element) =>
      !element.isTypeOnly
      && (element.propertyName?.text ?? element.name.text) === importedName
      && element.name.text === localName);
  });
}

export function hasTopLevelValueDeclaration(source: ts.SourceFile, name: string): boolean {
  return source.statements.some((statement) => {
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.some((declaration) =>
        ts.isIdentifier(declaration.name) && declaration.name.text === name);
    }
    return (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement))
      && statement.name?.text === name;
  });
}

function exactBindingArgument(
  call: ts.CallExpression,
  bindingPath: string,
  bindingName: string,
): boolean {
  const match = /^(\d+)(?:\.([A-Za-z_$][\w$]*))?$/.exec(bindingPath);
  if (!match) return false;
  const index = Number(match[1]);
  if (call.arguments.length !== index + 1) return false;
  const argument = call.arguments[index];
  const property = match[2];
  if (!property) return ts.isIdentifier(argument) && argument.text === bindingName;
  if (!ts.isObjectLiteralExpression(argument) || argument.properties.length !== 1) return false;
  const member = argument.properties[0];
  return ts.isPropertyAssignment(member) && propertyName(member) === property
    && ts.isIdentifier(member.initializer) && member.initializer.text === bindingName;
}

function hasLifetimeParameters(source: ts.SourceFile, runner: ts.FunctionDeclaration, admissionFile: string): boolean {
  const printer = ts.createPrinter({ removeComments: true });
  const compact = (parameter: ts.ParameterDeclaration) => printer.printNode(ts.EmitHint.Unspecified, parameter, source).replace(/\s+/gu, "");
  const dashboard = runner.parameters[1], lifetime = runner.parameters[2];
  if (dashboard === undefined || lifetime === undefined
    || compact(dashboard) !== "acceptDashboardAdmission:(()=>void)|undefined"
    || compact(lifetime) !== "lifetime:RuntimeLifetime") return false;
  const imported = source.statements.some(statement => ts.isImportDeclaration(statement)
    && statement.importClause?.isTypeOnly === true && ts.isStringLiteral(statement.moduleSpecifier)
    && moduleResolvesTo(source.fileName, statement.moduleSpecifier.text, resolve(admissionFile, "..", "..", "..", "app", "bootstrap", "secure-env-bootstrap.ts"))
    && statement.importClause.namedBindings !== undefined && ts.isNamedImports(statement.importClause.namedBindings)
    && statement.importClause.namedBindings.elements.some(element => element.name.text === "RuntimeLifetime" && element.propertyName === undefined));
  return imported;
}

function isAdmission(parameter: ts.ParameterDeclaration | undefined): boolean {
  if (parameter === undefined || !ts.isIdentifier(parameter.name) || parameter.name.text !== "admission"
    || parameter.initializer !== undefined || parameter.questionToken !== undefined
    || parameter.dotDotDotToken !== undefined || parameter.modifiers !== undefined
    || parameter.type === undefined || !ts.isTypeReferenceNode(parameter.type)
    || !ts.isIdentifier(parameter.type.typeName) || parameter.type.typeName.text !== "RuntimeAdmission"
    || parameter.type.typeArguments !== undefined) return false;
  return true;
}

function hasExactAdmissionParameter(source: ts.SourceFile, runner: ts.FunctionDeclaration,
  admissionFile: string): boolean {
  if (runner.parameters.length === 0) return true;
  if (![1, 3].includes(runner.parameters.length) || runner.body === undefined) return false;
  if (runner.parameters.length === 3 && !hasLifetimeParameters(source, runner, admissionFile)) return false;
  if (!isAdmission(runner.parameters[0])) return false;
  const importsAdmission = source.statements.some(statement => {
    if (!ts.isImportDeclaration(statement) || statement.importClause?.isTypeOnly !== true
      || !ts.isStringLiteral(statement.moduleSpecifier)
      || !moduleResolvesTo(source.fileName, statement.moduleSpecifier.text, admissionFile)) return false;
    const bindings = statement.importClause.namedBindings;
    return bindings !== undefined && ts.isNamedImports(bindings) && bindings.elements.some(element =>
      element.name.text === "RuntimeAdmission" && element.propertyName === undefined);
  });
  return importsAdmission && assertsLive(runner.body);
}

function assertsLive(body: ts.Block): boolean {
  const first = body.statements[0];
  if (first === undefined || !ts.isExpressionStatement(first) || !ts.isCallExpression(first.expression)) return false;
  const call = first.expression;
  return call.arguments.length === 0 && ts.isPropertyAccessExpression(call.expression)
    && ts.isIdentifier(call.expression.expression) && call.expression.expression.text === "admission"
    && call.expression.name.text === "assertLive";
}

export function hasExactExportedRunnerCompositionCall(
  source: ts.SourceFile,
  { runnerExport, factory, bindingPath }: { runnerExport: string; factory: string; bindingPath: string },
  bindingName: string,
  admissionFile: string,
): boolean {
  const runners = source.statements.filter((statement): statement is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(statement)
    && statement.name?.text === runnerExport
    && hasModifier(statement, ts.SyntaxKind.ExportKeyword)
    && statement.body !== undefined);
  if (runners.length !== 1) return false;
  const runner = runners[0];
  if (runner === undefined || runner.body === undefined
    || !hasExactAdmissionParameter(source, runner, admissionFile)) return false;
  const matchingCalls = runner.body.statements.filter((statement) => {
    if (!ts.isExpressionStatement(statement)) return false;

    const expression = ts.isAwaitExpression(statement.expression)
      ? statement.expression.expression
      : statement.expression;
    if (!ts.isCallExpression(expression)) return false;
    return ts.isIdentifier(expression.expression) && expression.expression.text === factory
      && exactBindingArgument(expression, bindingPath, bindingName);
  });
  return matchingCalls.length === 1;
}
