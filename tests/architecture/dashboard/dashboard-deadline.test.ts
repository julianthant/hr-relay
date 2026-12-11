import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { REPO_ROOT, repoRelative, walkFiles } from "../support/helpers/guard-files.js";

const DEADLINE_MODULE = "src/dashboard/client/read-deadline.ts";
const JAVASCRIPT_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"];

function promiseReference(node: ts.Expression): boolean {
  return ts.isIdentifier(node) && node.text === "Promise"
    || ts.isPropertyAccessExpression(node) && node.name.text === "Promise";
}

function raceViolations(path: string, source: string): string[] {
  if (path === DEADLINE_MODULE) return [];
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest);
  const violations: string[] = [];
  function visit(node: ts.Node): void {
    const access = ts.isPropertyAccessExpression(node) && node.name.text === "race"
      || ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "race";
    if (access && promiseReference(node.expression)) {
      const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
      violations.push(`${path}:${line + 1}: use the client read deadline to cancel expired reads`);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return violations;
}

it("keeps dashboard Promise.race inside the client read deadline", () => {
  const files = walkFiles(join(REPO_ROOT, "src/dashboard"), { extensions: JAVASCRIPT_EXTENSIONS });
  expect(files.flatMap(file => raceViolations(repoRelative(file), readFileSync(file, "utf8")))).toEqual([]);
});

it("reports the location of a deadline race and allows cancellable reads", () => {
  const path = "src/dashboard/app/stalled-read.ts";
  expect(raceViolations(path, '\nPromise.race([]);\nPromise["race"]([]);\nglobalThis.Promise.race([]);')).toEqual([
    `${path}:2: use the client read deadline to cancel expired reads`,
    `${path}:3: use the client read deadline to cancel expired reads`,
    `${path}:4: use the client read deadline to cancel expired reads`,
  ]);
  expect(raceViolations(path, 'readWithDeadline(signal => fetch(url, { signal }));')).toEqual([]);
  expect(raceViolations(DEADLINE_MODULE, "Promise.race([]);")).toEqual([]);
});
