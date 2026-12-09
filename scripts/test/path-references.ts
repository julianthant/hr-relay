import { posix } from "node:path";
import ts from "typescript";

const fixtureLiteral = /(?:^|\/)support\/processes\/[\w-]+\.[cm]?[jt]s$/u;

export function pathReferenceLiterals(content: string): string[] {
  if (!content.includes("support/processes/")) return [];
  const source = ts.createSourceFile("reference.ts", content, ts.ScriptTarget.Latest);
  const literals = new Set<string>();
  function visit(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) && fixtureLiteral.test(node.text)) literals.add(node.text);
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
      if (!files.has(target)) throw new Error(`Unresolved fixture path "${literal}" in ${file}`);
      const current = importers.get(target);
      if (current) current.push(file);
      else importers.set(target, [file]);
    }
  }
}
