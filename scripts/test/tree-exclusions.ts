import { execFileSync } from "node:child_process";
import ts from "typescript";

const policyPath = "scripts/test/ci-files.ts";
const policyLists = ["NATIVE_FILES", "SERIAL_FILES", "SERIAL_STORAGE_FILES"];

function listedFiles(name: string, initializer: ts.Expression | undefined): string[] {
  if (!initializer || !ts.isArrayLiteralExpression(initializer)) throw new Error(`${policyPath} ${name} must be an array literal`);
  return initializer.elements.map(element => {
    if (!ts.isStringLiteralLike(element)) throw new Error(`${policyPath} ${name} must hold only string literals`);
    return element.text;
  });
}

export function treeExclusions(root: string, sha: string): ReadonlySet<string> {
  const text = execFileSync("git", ["show", `${sha}:${policyPath}`], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const source = ts.createSourceFile(policyPath, text, ts.ScriptTarget.Latest);
  const declarations = source.statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations]);
  const lists = declarations.filter(({ name }) => ts.isIdentifier(name) && policyLists.includes(name.text));
  const missing = policyLists.filter(list => !lists.some(({ name }) => ts.isIdentifier(name) && name.text === list));
  if (missing.length > 0) throw new Error(`${policyPath} at ${sha} lacks ${missing.join(", ")}`);
  return new Set(lists.flatMap(({ name, initializer }) => listedFiles(ts.isIdentifier(name) ? name.text : "", initializer)));
}
