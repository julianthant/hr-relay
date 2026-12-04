import { posix } from "node:path";
import ts from "typescript";

export const SHAPE_ARM_RULES = {
  genericFileName: "shape/generic-file-name",
  valueExports: "shape/value-exports",
} as const;

const VALUE_EXPORT_LIMIT = 15;

export function hasGenericFileName(file: string): boolean {
  return /^(?:utils|helpers|common|misc|shared|types|constants)(?:\.|$)/u.test(posix.basename(file));
}

export function isValueExportFile(file: string): boolean {
  return file.startsWith("src/")
    && /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file)
    && !/\.d\.[cm]?ts$/u.test(file)
    && !/^src\/(?:models|rules)\//u.test(file)
    && file !== "src/dashboard/ds/ui.tsx";
}

function bindingNames(name: ts.BindingName): string[] {
  if (ts.isIdentifier(name)) return [name.text];
  return name.elements.flatMap((element) => ts.isOmittedExpression(element) ? [] : bindingNames(element.name));
}

function reExportNames(statement: ts.ExportDeclaration): string[] {
  if (statement.isTypeOnly) return [];
  const clause = statement.exportClause;
  if (clause === undefined) {
    // A wildcard counts once because the source-only scan sees one file at a time.
    const target = statement.moduleSpecifier;
    return target && ts.isStringLiteral(target) ? [`*:${target.text}`] : [];
  }
  if (ts.isNamespaceExport(clause)) return [clause.name.text];
  return clause.elements.filter((element) => !element.isTypeOnly).map((element) => element.name.text);
}

function declaredValueNames(statement: ts.Statement): string[] {
  if (ts.isExportDeclaration(statement)) return reExportNames(statement);
  if (ts.isExportAssignment(statement)) return ["default"];

  const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) ?? [] : [];
  if (!modifiers.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
    || modifiers.some(({ kind }) => kind === ts.SyntaxKind.DeclareKeyword)) return [];
  if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) return [];
  if (modifiers.some(({ kind }) => kind === ts.SyntaxKind.DefaultKeyword)) return ["default"];

  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap(({ name }) => bindingNames(name));
  }
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)
    || ts.isEnumDeclaration(statement) || ts.isModuleDeclaration(statement)
    || ts.isImportEqualsDeclaration(statement)) {
    return statement.name ? [statement.name.text] : [];
  }
  return [];
}

export function valueExportExcess(file: string, source: string): number {
  if (!isValueExportFile(file)) return 0;
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const names = new Set(parsed.statements.flatMap(declaredValueNames));
  return Math.max(0, names.size - VALUE_EXPORT_LIMIT);
}
