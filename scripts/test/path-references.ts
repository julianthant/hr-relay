import { posix } from "node:path";
import ts from "typescript";

const fixtureLiteral = /^\.\/[\w-]+\.[cm]?ts$|^\.{1,2}\/(?:[\w.-]+\/)*processes\/[\w-]+\.[cm]?[jt]s$|(?:^|\/)support\/processes\/[\w-]+\.[cm]?[jt]s$/u;
const urlLiteral = /^\.{1,2}\/(?:[\w.-]+\/)*[\w-]+\.[cm]?[jt]sx?$/u;
const scriptLiteral = /^scripts\/(?:[\w.-]+\/)*[\w.-]+\.[cm]?[jt]s$/u;
const mayReference = /processes|new URL|["'`]scripts["'`/]|["'`]\.\/[\w-]+\.[cm]?ts["'`]/u;
const fixtureFolder = "tests/support/processes/";
const strictFolders = [fixtureFolder, "tests/support/helpers/"];

function urlReference(node: ts.NewExpression): string | undefined {
  if (!node.arguments) return undefined;
  const [target, base] = node.arguments;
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

function nodeEntry(args: ts.ArrayLiteralExpression): string | undefined {
  for (let index = 0; index < args.elements.length; index++) {
    const arg = args.elements[index];
    if (!arg || !ts.isStringLiteralLike(arg)) return undefined;
    if (!arg.text.startsWith("-")) return arg.text;
    if (["-e", "--eval", "-p", "--print"].includes(arg.text)) return undefined;
    if (["--import", "--require", "-r", "--loader", "--conditions", "-C"].includes(arg.text)) index++;
  }
  return undefined;
}

function childEntry(call: ts.CallExpression): string | undefined {
  const name = ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
  if (!ts.isIdentifier(name) || !["spawn", "spawnSync", "execFile", "execFileSync", "fork"].includes(name.text)) return undefined;
  const [command, args] = call.arguments;
  if (!command) return undefined;
  const executable = ts.isStringLiteralLike(command) ? command.text : command.getText();
  if (name.text === "fork" || !["process.execPath", "node", "tsx"].includes(executable)) return executable;
  return args && ts.isArrayLiteralExpression(args) ? nodeEntry(args) : undefined;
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
      const entry = childEntry(node);
      if (entry !== undefined && scriptLiteral.test(entry)) literals.add(entry);
      const joined = segmentedPath(node);
      if (joined !== undefined && (fixtureLiteral.test(joined) || scriptLiteral.test(joined))) literals.add(joined);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...literals];
}

function resolveLiteral(file: string, literal: string): string {
  if (literal.startsWith(".")) return posix.join(posix.dirname(file), literal);
  return literal.startsWith("tests/") || literal.startsWith("scripts/") ? literal : `tests/${literal}`;
}

function referenceTarget(file: string, literal: string, files: ReadonlyMap<string, string>): string | undefined {
  const resolved = resolveLiteral(file, literal);
  const target = !files.has(resolved) && !resolved.startsWith("tests/") ? resolved.replace(/\.js$/u, ".ts") : resolved;
  const script = target.startsWith("scripts/");
  if (!script && !target.startsWith("tests/") && !files.has(target)) return undefined;
  const starter = script || !file.startsWith("tests/") || strictFolders.some(folder => file.startsWith(folder) || target.startsWith(fixtureFolder));
  if (literal.startsWith(".") && !starter) return undefined;
  if (!files.has(target)) throw new Error(`Unresolved child-process path "${literal}" in ${file}`);
  return target;
}

export function addPathReferences(
  importers: Map<string, string[]>,
  files: ReadonlyMap<string, string>,
  literalsOf: (file: string) => readonly string[] | undefined,
): void {
  for (const file of files.keys()) {
    const literals = literalsOf(file);
    if (literals === undefined) continue;
    for (const literal of literals) {
      const target = referenceTarget(file, literal, files);
      if (target === undefined) continue;
      const current = importers.get(target);
      if (current) current.push(file);
      else importers.set(target, [file]);
    }
  }
}
