import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import ts from "typescript";
import { AuthorityTableNameSchema, RUN_REFERENCES_TABLE } from "../../../src/models/config/authority.js";
import { walkFiles } from "../support/helpers/guard-files.js";

function outer(node: ts.Node): ts.Node {
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent) || ts.isAsExpression(parent) || ts.isTypeAssertionExpression(parent)
    || ts.isSatisfiesExpression(parent) || ts.isNonNullExpression(parent)) {
    node = parent;
    parent = node.parent;
  }
  return node;
}

function dependencyKey(value: string) {
  return value === RUN_REFERENCES_TABLE || Object.hasOwn(AuthorityTableNameSchema.enum, value)
    || /^(?:fact|intents|failures|receipts|result|checkpoints|edges|gates|shared|run)$/u.test(value)
    || /^(?:family|run|item|worker|day|month|row|table):/u.test(value);
}

function propertyWrite(access: ts.PropertyAccessExpression) {
  const target = outer(access);
  const parent = target.parent;
  if (ts.isPostfixUnaryExpression(parent) || ts.isPrefixUnaryExpression(parent)) {
    return parent.operator === ts.SyntaxKind.PlusPlusToken || parent.operator === ts.SyntaxKind.MinusMinusToken;
  }
  if (!ts.isBinaryExpression(parent) || parent.left !== target) return false;
  return parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
}

function identifierRegistration(node: ts.Identifier, indexed: ReadonlySet<string>) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return propertyWrite(parent) && parent.parent.getText() !== "held.run = run";
  }
  if (!ts.isPropertyAssignment(parent) && !ts.isShorthandPropertyAssignment(parent) && !ts.isMethodDeclaration(parent)) return false;
  return parent.name === node && ts.isObjectLiteralExpression(parent.parent) && lookupMap(parent.parent, indexed);
}

function protocolArray(call: ts.Node, value: string) {
  if (!ts.isCallExpression(call)) return false;
  return (value === "notifications" && call.expression.getText() === "z.enum")
    || (value === "runs" && call.expression.getText() === "database.changes.readChangeInterval");
}

function protocolLiteral(node: ts.Node, value: string) {
  const parent = node.parent;
  if (ts.isLiteralTypeNode(parent)) return true;
  if (ts.isArrayLiteralExpression(parent)) return protocolArray(parent.parent, value);
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) {
    const left = parent.left.getText();
    return (left === "key" && value === "notifications")
      || (left === "entry.table" && /^(?:write_intents|runs|deleted_runs|delegation_dependencies)$/u.test(value));
  }
  if (!ts.isCallExpression(parent)) return false;
  const call = parent.expression.getText();
  return (call === "key.startsWith" && (value === "run:" || value === "item:"))
    || (call === "replica.dirty.add" && value === "notifications");
}

function indexedMaps(file: ts.SourceFile) {
  const indexed = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isElementAccessExpression(node) && !(ts.isCallExpression(node.parent)
      && node.parent.expression === node && node.parent.getText() === "keylessReads[table](database)")) {
      indexed.add(node.expression.getText());
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return indexed;
}

function lookupMap(node: ts.ObjectLiteralExpression, indexed: ReadonlySet<string>) {
  const parent = outer(node).parent;
  if (ts.isElementAccessExpression(parent) || ts.isCallExpression(parent) && parent.expression.getText() === "Object.assign") return true;
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) return true;
  if (!ts.isVariableDeclaration(parent)) return false;
  const name = parent.name.getText();
  return indexed.has(name) || /depend|invalidat/iu.test(name);
}

function violations(source: string) {
  const file = ts.createSourceFile("view.ts", source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const indexed = indexedMaps(file);
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && dependencyKey(node.text) && identifierRegistration(node, indexed)) {
      found.push(`Use observeReads for ${node.text}`);
    }
    if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node)) && dependencyKey(node.text)
      && !protocolLiteral(ts.isTemplateHead(node) ? node.parent : node, node.text)) {
      found.push(`Use observeReads for ${node.text}`);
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

it.each([
  ['dependencies["worker_slots"] = true', ["worker_slots"]],
  ['dependencies["family:workbook"] = true', ["family:workbook"]],
  ['dependencies.worker_slots = true', ["worker_slots"]],
  ['(flags.command_audits!) ??= true', ["command_audits"]],
  ['dependencies[active ? "worker_slots" : "commands"] ||= true', ["worker_slots", "commands"]],
  ['dependencies.add(active ? "worker_slots" : "command_audits")', ["worker_slots", "command_audits"]],
  ['const key = active && ("family:workbook" as const); if (key) register(key)', ["family:workbook"]],
  ['const key = "worker_slots"; dependencies[key] = true', ["worker_slots"]],
  ['Object.assign(dependencies, { worker_slots: true })', ["worker_slots"]],
] as const)("rejects manual dependency writes in %s", (statement, keys) => {
  const source = `const dependencies: Record<string, boolean> = {}; ${statement}; if (dependencies[entry.table]) invalidate()`;
  expect(violations(source)).toEqual(keys.map(key => `Use observeReads for ${key}`));
});

it("accepts dynamic registrations from the observer and type-only table references", () => {
  expect(violations('type Table = "worker_slots"; observeReads(table => dependencies[table] = true, render)')).toEqual([]);
});

it.each([
  ["const flags = { worker_slots: true }; if (Object.hasOwn(flags, entry.table)) invalidate()", "worker_slots"],
  ["const dependencies = Object.freeze({ command_audits: true }); Object.hasOwn(dependencies, entry.table)", "command_audits"],
  ["new Set(Object.keys({ worker_slots: true }))", "worker_slots"],
  ["const table = wrap({ run_batches: false } as const); entry.table in table", "run_batches"],
  ["const worker_slots = true; Reflect.ownKeys({ worker_slots })", "worker_slots"],
  ["Object.entries({ get notifications() { return true } })", "notifications"],
  ["Object.freeze({ runs() { return true } })", "runs"],
  ["const index = { ...{ gates: true } }; Object.keys(index)", "gates"],
])("rejects a runtime dependency property in %s", (source, key) => {
  expect(violations(source)).toEqual([`Use observeReads for ${key}`]);
});
