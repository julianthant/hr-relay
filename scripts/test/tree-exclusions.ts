import { execFileSync } from "node:child_process";
import ts from "typescript";

const policyPath = "scripts/test/ci-files.ts";
const policyLists = ["NATIVE_FILES", "SERIAL_FILES", "SERIAL_STORAGE_FILES"];

export function treeExclusions(root: string, sha: string): ReadonlySet<string> {
  const text = execFileSync("git", ["show", `${sha}:${policyPath}`], { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const source = ts.createSourceFile(policyPath, text, ts.ScriptTarget.Latest);
  const files = new Set<string>();
  const found = new Set<string>();
  for (const statement of source.statements.filter(ts.isVariableStatement)) {
    for (const { name, initializer } of statement.declarationList.declarations) {
      if (!ts.isIdentifier(name) || !policyLists.includes(name.text)) continue;
      if (!initializer || !ts.isArrayLiteralExpression(initializer)) throw new Error(`${policyPath} ${name.text} must be an array literal`);
      for (const element of initializer.elements) {
        if (!ts.isStringLiteralLike(element)) throw new Error(`${policyPath} ${name.text} must hold only string literals`);
        files.add(element.text);
      }
      found.add(name.text);
    }
  }
  const missing = policyLists.filter(list => !found.has(list));
  if (missing.length > 0) throw new Error(`${policyPath} at ${sha} lacks ${missing.join(", ")}`);
  return files;
}
