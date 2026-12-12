import { posix } from "node:path";
import ts from "typescript";

const fixtureLiteral = /^\.\/[\w-]+\.[cm]?ts$|^\.{1,2}\/(?:[\w.-]+\/)*processes\/[\w-]+\.[cm]?[jt]s$|(?:^|\/)support\/processes\/[\w-]+\.[cm]?[jt]s$/u;
const urlLiteral = /^\.{1,2}\/(?:[\w.-]+\/)*[\w-]+\.[cm]?[jt]sx?$/u;
const mayReference = /processes|new URL|["'`]\.\/[\w-]+\.[cm]?ts["'`]/u;
const fixtureFolder = "tests/support/processes/";
const strictFolders = [fixtureFolder, "tests/support/helpers/"];

function urlReference(node: ts.NewExpression): string | undefined {
  const [target, base] = node.arguments ?? [];
  if (!ts.isIdentifier(node.expression) || node.expression.text !== "URL" || base?.getText() !== "import.meta.url") return undefined;
  return target !== undefined && ts.isStringLiteralLike(target) && urlLiteral.test(target.text) ? target.text : undefined;
}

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
    else if (ts.isNewExpression(node)) {
      const url = urlReference(node);
      if (url !== undefined) literals.add(url);
    } else if (ts.isCallExpression(node)) {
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

function requireFixtureOwner(files: ReadonlyMap<string, string>, file: string, target: string): void {
  if (!target.startsWith(fixtureFolder)) return;
  const owner = `tests/support/helpers/process-urls/${posix.basename(target)}`;
  if (files.has(owner) && file !== owner) throw new Error(`Import the fixture URL from ${owner} in ${file}`);
}

export function addPathReferences(
  importers: Map<string, string[]>,
  files: ReadonlyMap<string, string>,
  literalsOf: (file: string) => readonly string[],
): void {
  for (const file of files.keys()) {
    for (const literal of literalsOf(file)) {
      const resolved = resolveLiteral(file, literal);
      const target = !files.has(resolved) && !resolved.startsWith("tests/") ? resolved.replace(/\.js$/u, ".ts") : resolved;
      if (!target.startsWith("tests/") && !files.has(target)) continue;
      if (literal.startsWith(".") && !strictFolders.some(folder => file.startsWith(folder) || target.startsWith(fixtureFolder))) continue;
      if (!files.has(target)) throw new Error(`Unresolved fixture path "${literal}" in ${file}`);
      requireFixtureOwner(files, file, target);
      const current = importers.get(target);
      if (current) current.push(file);
      else importers.set(target, [file]);
    }
  }
}
