import { posix } from "node:path";
import ts from "typescript";

const owners = "tests/support/helpers/process-urls/";
const processes = "tests/support/processes/";

function symbolFor(file: string): string {
  return file.slice(0, -3).replace(/-([a-z])/gu, (_, letter: string) => letter.toUpperCase()) + "Url";
}

export function ownerFor(file: string): string {
  return owners + file.replace(/\.ts$/u, ".js");
}

export function importedUrls(path: string, source: ts.SourceFile, file: string): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (posix.join(posix.dirname(path), statement.moduleSpecifier.text) !== ownerFor(file)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings) || statement.importClause?.isTypeOnly) continue;
    for (const binding of bindings.elements) {
      if (!binding.isTypeOnly && (binding.propertyName ?? binding.name).text === symbolFor(file)) names.add(binding.name.text);
    }
  }
  return names;
}

function hiddenLiteral(node: ts.Node, path: string): boolean {
  if (!ts.isStringLiteralLike(node) && !ts.isTemplateHead(node) && !ts.isTemplateMiddle(node) && !ts.isTemplateTail(node)) return false;
  const parent = ts.isTemplateExpression(node.parent) ? node.parent.parent : node.parent;
  if (!ts.isCallExpression(parent) && !ts.isNewExpression(parent)) return false;
  const value = node.text.replaceAll("\\", "/");
  if (/(?:^|\/)processes(?:\/|$)/u.test(value) && !/\s/u.test(value)) {
    return !/\.(?:toThrow|includes|startsWith|replace)$/u.test(parent.expression.getText());
  }
  if (parent.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteralLike(node)) return false;
  return path.startsWith(processes) && /^\.\/[\w.-]+\.[cm]?[jt]s$/u.test(value);
}

export function hiddenFixturePath(path: string, text: string): boolean {
  if (path.startsWith(owners)) {
    const file = posix.basename(path);
    return text.trim() !== `export const ${symbolFor(file)} = new URL("../../processes/${file}", import.meta.url);`;
  }
  if (!text.includes("processes") && !path.startsWith(processes)) return false;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): boolean {
    return hiddenLiteral(node, path) || ts.forEachChild(node, visit) === true;
  }
  return visit(source);
}
