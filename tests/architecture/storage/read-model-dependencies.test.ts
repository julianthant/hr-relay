import { readFileSync } from "node:fs";
import { basename } from "node:path";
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

function entityField(node: ts.Identifier) {
  const field = node.parent.getText();
  const object = node.parent.parent;
  const owner = outer(object).parent;
  if (ts.isCallExpression(owner) && owner.expression.getText() === "retain") {
    return field === "run" || field === `get ${node.text}() { return ${node.text}(); }`;
  }
  if (ts.isVariableDeclaration(owner) && owner.name.getText() === "keylessReads") {
    return /^(notifications|notification_states|worker_pools|worker_slots|auth_leases): \(database: AuthorityDatabase\) => (database\.|notificationHealth\()/u.test(field);
  }
  if (field === "runs" || field === "intents") return object.getText() === "{ runs, rows, tables, items, intents }";
  return field === "runs: new RecordedRuns<RunEntity>()" || field.startsWith("runs: active.map(run =>");
}

function shorthandField(file: string, field: string, object: ts.Node) {
  if (file === "model-lane.ts" && field === "notifications") {
    return ts.isCallExpression(object.parent) && object.parent.expression.getText() === "createModelReplica";
  }
  if (file === "model-views.ts" && field === "runs") return object.getText().startsWith("{ runs, next: runs.length");
  if (file === "lifecycle-view.ts" && field === "runs") {
    return object.getText() === "{ ...facts, runtimeGeneration: facts.runtimeGeneration, runs, targets, quitUnavailable }";
  }
  return false;
}

function dataField(node: ts.Identifier) {
  const field = node.parent.getText();
  const object = node.parent.parent;
  const file = basename(node.getSourceFile().fileName);
  if (file === "model-entities.ts") return entityField(node);
  if (ts.isShorthandPropertyAssignment(node.parent)) return shorthandField(file, field, object);
  switch (file) {
    case "model-replica.ts": return field === "notifications: input.notifications";
    case "run-views.ts": return field === "runs: { get }";
    case "recorded-reads.ts": return field === "runs: new Set()";
    case "notification-view.ts": return field === "run: entity.run" || field === "failures: entity.failures";
    case "queue-view.ts": return field === "run: entity.run";
    case "run-detail-view.ts": return field === "run: row.run";
    case "lifecycle-view.ts": return field === "runs: z.array(z.unknown())";
    default: return false;
  }
}

function identifierRegistration(node: ts.Identifier) {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return propertyWrite(parent) && parent.parent.getText() !== "held.run = run";
  }
  return "name" in parent && parent.name === node && ts.isObjectLiteralExpression(parent.parent) && !dataField(node);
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

function violations(source: string, path = "view.ts") {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && dependencyKey(node.text) && identifierRegistration(node)) {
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
  expect(files.flatMap(path => violations(readFileSync(path, "utf8"), path).map(message => `${path} ${message}`))).toEqual([]);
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
