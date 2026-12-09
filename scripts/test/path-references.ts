import { posix } from "node:path";
import ts from "typescript";

const fixtureLiteral = /^\.\/[\w-]+\.[cm]?ts$|^\.{1,2}\/(?:[\w.-]+\/)*processes\/[\w-]+\.[cm]?[jt]s$|(?:^|\/)support\/processes\/[\w-]+\.[cm]?[jt]s$/u;
const mayReference = /processes|["'`]\.\/[\w-]+\.[cm]?ts["'`]/u;
const fixtureFolder = "tests/support/processes/";

function segmentedPath(call: ts.CallExpression): string | undefined {
  const callee = ts.isIdentifier(call.expression) ? call.expression.text : undefined;
  const [root, ...parts] = call.arguments;
  if ((callee !== "join" && callee !== "resolve") || root?.getText() !== "process.cwd()") return undefined;
  if (parts.length === 0 || !parts.every(part => ts.isStringLiteralLike(part))) return undefined;
  return parts.map(part => part.text).join("/");
}

export function pathReferenceLiterals(content: string): string[] {
  if (!mayReference.test(content)) return [];
  const source = ts.createSourceFile("reference.ts", content, ts.ScriptTarget.Latest, true);
  const literals = new Set<string>();
  function visit(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) && !ts.isImportDeclaration(node.parent) && !ts.isExportDeclaration(node.parent) && fixtureLiteral.test(node.text)) literals.add(node.text);
    else if (ts.isCallExpression(node)) {
      const joined = segmentedPath(node);
      if (joined !== undefined && fixtureLiteral.test(joined)) literals.add(joined);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...literals];
}

function resolveLiteral(file: string, literal: string): string {
  if (literal.startsWith(".")) return posix.join(posix.dirname(file), literal);
  return literal.startsWith("tests/") ? literal : `tests/${literal}`;
}

export function addPathReferences(
  importers: Map<string, string[]>,
  files: ReadonlyMap<string, string>,
  literalsOf: (file: string) => readonly string[],
): void {
  for (const file of files.keys()) {
    for (const literal of literalsOf(file)) {
      const target = resolveLiteral(file, literal);
      if (literal.startsWith(".") && !target.startsWith(fixtureFolder)) continue;
      if (!files.has(target)) throw new Error(`Unresolved fixture path "${literal}" in ${file}`);
      const current = importers.get(target);
      if (current) current.push(file);
      else importers.set(target, [file]);
    }
  }
}
