import { posix } from "node:path";
import ts from "typescript";

const owners = "tests/support/helpers/process-urls/";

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

export function hiddenFixturePath(path: string, text: string, names: readonly string[]): boolean {
  if (path.startsWith(owners)) {
    const file = posix.basename(path);
    return text.trim() !== `export const ${symbolFor(file)} = new URL("../../processes/${file}", import.meta.url);`;
  }
  if (!text.includes("\\") && !names.some(name => text.includes(name))) return false;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): boolean {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      if (!names.some(name => node.text.includes(name))) return false;
      const parent = node.parent;
      if (!ts.isImportDeclaration(parent) || parent.moduleSpecifier !== node) return true;
      const file = posix.basename(node.text, ".js") + ".ts";
      return posix.join(posix.dirname(path), node.text) !== ownerFor(file) || importedUrls(path, source, file).size === 0;
    }
    return ts.forEachChild(node, visit) === true;
  }
  return visit(source);
}
