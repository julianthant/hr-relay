import { posix } from "node:path";
import ts from "typescript";

export function parse(path: string, text: string): ts.SourceFile {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind);
}

export function specifiers(source: ts.SourceFile): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) found.push(node.moduleSpecifier.text);
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) found.push(node.arguments[0].text);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)) found.push(node.argument.literal.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

export function resolveImport(importer: string, specifier: string, sources: { has(path: string): boolean }): string | undefined {
  const raw = specifier.startsWith("@/") ? `src/dashboard/${specifier.slice(2)}`
    : specifier.startsWith(".") ? posix.join(posix.dirname(importer), specifier) : undefined;
  if (raw === undefined) return undefined;
  return [raw, raw.replace(/\.js$/u, ".ts"), raw.replace(/\.js$/u, ".tsx"), `${raw}/index.ts`, `${raw}/index.tsx`]
    .find(candidate => sources.has(candidate));
}

export function isReexportOnly(source: ts.SourceFile): boolean {
  return source.statements.some(ts.isExportDeclaration) && source.statements.every(node =>
    ts.isExportDeclaration(node) || (ts.isImportDeclaration(node) && node.importClause !== undefined));
}
