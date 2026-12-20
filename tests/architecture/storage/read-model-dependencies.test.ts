import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import ts from "typescript";
import { AuthorityTableNameSchema } from "../../../src/models/config/authority.js";
import { walkFiles } from "../support/helpers/guard-files.js";

function violations(source: string) {
  const file = ts.createSourceFile("view.ts", source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) {
      const value = node.text;
      const parent = ts.isTemplateHead(node) ? node.parent.parent : node.parent;
      const array = ts.isArrayLiteralExpression(parent) && !(ts.isCallExpression(parent.parent)
        && ["z.enum", "database.changes.readChangeInterval"].includes(parent.parent.expression.getText(file)));
      const registration = array || ts.isCallExpression(parent)
        && parent.expression.getText(file) !== "replica.dirty.add"
        && /(?:add|set|has|register|depend|invalidate)/iu.test(parent.expression.getText(file));
      if (registration && (AuthorityTableNameSchema.safeParse(value).success || /^(?:family|run|item|worker|day|month|row):/u.test(value))) {
        found.push(`Use observeReads for ${value}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}

it.each(["runs", "command_audits", "family:workbook"])("rejects a planted dependency on %s", key => {
  expect(violations(`dependencies.add("${key}")`)).toEqual([`Use observeReads for ${key}`]);
});

it("records read model dependencies through observeReads", () => {
  const roots = ["src/backend/storage/sqlite/read-model", "src/backend/runs/projections/read-model"];
  const files = roots.flatMap(root => walkFiles(root));
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap(path => violations(readFileSync(path, "utf8")).map(message => `${path} ${message}`))).toEqual([]);
});
