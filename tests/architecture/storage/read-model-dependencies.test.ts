import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import ts from "typescript";
import { AuthorityTableNameSchema, RUN_REFERENCES_TABLE } from "../../../src/models/config/authority.js";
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
      const call = ts.isCallExpression(parent) ? parent.expression.getText(file) : "";
      const registration = array || (call !== "replica.dirty.add" || value !== "notifications")
        && /(?:add|set|has|register|depend|invalidate|push|track|record)/iu.test(call);
      const literal = /^(?:fact|intents|failures|receipts|result|checkpoints|edges|gates|shared|run)$/u.test(value);
      if (registration && (literal || value === RUN_REFERENCES_TABLE || AuthorityTableNameSchema.safeParse(value).success || /^(?:family|run|item|worker|day|month|row|table):/u.test(value))) {
        found.push(`Use observeReads for ${value}`);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return found;
}

it.each(["runs", "command_audits", "run_references", "family:workbook", "gates"])("rejects a planted dependency on %s", key => {
  expect(violations(`dependencies.add("${key}")`)).toEqual([`Use observeReads for ${key}`]);
});

it("records read model dependencies through observeReads", () => {
  const roots = ["src/backend/storage/sqlite/read-model", "src/backend/runs/projections/read-model"];
  const files = roots.flatMap(root => walkFiles(root));
  expect(files.length).toBeGreaterThan(0);
  expect(files.flatMap(path => violations(readFileSync(path, "utf8")).map(message => `${path} ${message}`))).toEqual([]);
});

it.each([
  ['dependencies.add("command_audits" as const)', "command_audits"],
  ['dependencies.add(("family:workbook"))', "family:workbook"],
  ['remember((<string>"run_batches")!)', "run_batches"],
  ['const dependencies = { worker_slots: true }; dependencies[entry.table]', "worker_slots"],
  ['const flags = ({ "family:workbook": true } as const); flags[entry.family]', "family:workbook"],
  ['const flags = { ["commands" satisfies string]: true }; flags[entry.table]', "commands"],
])("rejects indirect dependency registration in %s", (source, key) => {
  expect(violations(source)).toEqual([`Use observeReads for ${key}`]);
});
