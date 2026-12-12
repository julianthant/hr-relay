import ts from "typescript";
import { z } from "zod";

type Entries = Map<string, number>;

function pin(entries: Entries, key: string[], count = 1) {
  const id = JSON.stringify(key);
  entries.set(id, (entries.get(id) ?? 0) + count);
}

function record(value: unknown): Record<string, unknown> {
  return z.record(z.string(), z.unknown()).parse(value);
}

function flatten(entries: Entries, key: string[], value: unknown) {
  if (typeof value === "number") {
    pin(entries, key, z.number().int().positive().parse(value));
  } else if (typeof value === "string") {
    pin(entries, key.at(-1) === "dynamic" ? [...key, value] : key);
  } else if (Array.isArray(value)) {
    for (const item of value) pin(entries, [...key, JSON.stringify(item)]);
  } else {
    for (const [name, child] of Object.entries(record(value))) {
      if (name !== "reason" || typeof child !== "string") flatten(entries, [...key, name], child);
    }
  }
}

const url = z.string().regex(/^https:\/\/github\.com\/julianthant\/hr-relay\/issues\/[1-9]\d*#issuecomment-[1-9]\d*$/u);
export const rulings = z.array(z.strictObject({
  path: z.string().min(1),
  key: z.array(z.string()).min(1),
  count: z.number().int().positive(),
  ruling: url,
}));

function moduleEntries(entries: Entries, value: unknown) {
  const data = z.object({
    frozenReexportFiles: z.array(z.string()),
    modules: z.array(z.object({
      folder: z.string(),
      private: z.array(z.string()).min(1),
      privateImporters: z.array(z.string()).optional(),
      frozenImports: z.array(z.object({ importer: z.string(), target: z.string() })),
    })),
  }).parse(value);
  for (const file of data.frozenReexportFiles) pin(entries, ["frozenReexportFiles", file]);
  for (const row of data.modules) {
    for (const target of row.private) {
      for (const importer of row.privateImporters ?? [row.folder + "/**"]) {
        pin(entries, ["privateImporters", row.folder, target, importer]);
      }
    }
    for (const edge of row.frozenImports) pin(entries, ["frozenImports", edge.importer, edge.target]);
  }
}

function jsonEntries(entries: Entries, path: string, value: unknown) {
  if (path.endsWith("/module-interfaces.json")) {
    moduleEntries(entries, value);
  } else if (path.endsWith("/pending-wire-bindings.json")) {
    const data = z.object({ bindings: z.array(z.object({ binding: z.string(), direction: z.string() })) }).parse(value);
    for (const row of data.bindings) pin(entries, [row.binding, row.direction]);
  } else if (path.endsWith("/loosened-assertion-rulings.json")) {
    z.array(z.object({ ruling: url })).parse(value);
  } else if (path.endsWith("/kept-comments.json")) {
    const rows = z.array(z.object({ path: z.string(), text: z.string() })).parse(value);
    for (const row of rows) pin(entries, [row.path, row.text]);
  } else if (/(?:baseline|ceilings|exceptions|allowlist|untwinned-sources)\.json$/u.test(path)) {
    flatten(entries, [], value);
  }
}

type Bindings = Map<string, ts.Expression>;

function propertyKey(node: ts.PropertyName, bindings: Bindings): string {
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isComputedPropertyName(node)) return z.string().parse(literal(node.expression, bindings));
  throw new Error(`Unsupported exception key ${node.getText()}`);
}

function objectValue(node: ts.ObjectLiteralExpression, bindings: Bindings) {
  const pairs: [string, unknown][] = [];
  for (const member of node.properties) {
    if (ts.isSpreadAssignment(member) && member.expression.getText() === "STOPPED_AUTHORITY_SQL"
      && !bindings.has("STOPPED_AUTHORITY_SQL")) continue;
    if (!ts.isPropertyAssignment(member)) throw new Error(`Nonliteral exception: ${member.getText()}`);
    pairs.push([propertyKey(member.name, bindings), literal(member.initializer, bindings)]);
  }
  return Object.fromEntries(pairs);
}

function literal(node: ts.Expression, bindings: Bindings): unknown {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isObjectLiteralExpression(node)) return objectValue(node, bindings);
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
    return literal(node.expression, bindings);
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(item => {
    if (ts.isSpreadElement(item)) return z.array(z.unknown()).parse(literal(item.expression, bindings));
    return [literal(item, bindings)];
  });
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map(span =>
    z.string().parse(literal(span.expression, bindings)) + span.literal.text).join("");
  return reference(node, bindings);
}

function reference(node: ts.Expression, bindings: Bindings): unknown {
  const binding = bindings.get(node.getText());
  if (binding) return literal(binding, bindings);
  if (ts.isNewExpression(node) && node.expression.getText() === "Set" && node.arguments?.[0]) {
    return literal(node.arguments[0], bindings);
  }
  if (ts.isCallExpression(node) && node.expression.getText() === "Object.freeze") {
    return literal(node.arguments[0], bindings);
  }
  throw new Error(`Unsupported exception expression: ${node.getText()}`);
}

function catchEntries(entries: Entries, value: unknown) {
  const rows = z.array(z.object({
    path: z.string(),
    statements: z.array(z.object({ kind: z.string(), occurrences: z.number().int().positive() })),
  })).parse(value);
  for (const row of rows) {
    for (const statement of row.statements) pin(entries, [row.path, statement.kind], statement.occurrences);
  }
}

function memberEntries(entries: Entries, name: string, value: unknown) {
  const members = z.array(z.string());
  if (name === "ALLOWED_SITES") {
    const sites = z.array(z.object({ path: z.string(), workflowIds: members })).parse(value);
    for (const site of sites) {
      for (const id of site.workflowIds) pin(entries, [name, site.path, id]);
    }
    return;
  }
  for (const [file, names] of Object.entries(z.record(z.string(), members).parse(value))) {
    for (const item of names) pin(entries, [name, file, item]);
  }
}

const exceptionName = /(?:^|_)(?:ALLOWLIST|EXEMPT|EXCEPTIONS|EXTRA_SQL|STOPPED_AUTHORITY_SQL|LAYERING_RATCHET|REVIEWED_CATCH_DEFAULTS)$/u;

function sourceEntries(entries: Entries, path: string, source: string) {
  const bindings: Bindings = new Map();
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const item of statement.declarationList.declarations) {
      if (item.initializer) bindings.set(item.name.getText(), item.initializer);
    }
  }
  for (const [name, expression] of bindings) {
    if (name === "ALLOWED_SITES" || name === "FROZEN_UNUSED_EXPORTS") {
      memberEntries(entries, name, literal(expression, bindings));
      continue;
    }
    if (!exceptionName.test(name) || ts.isRegularExpressionLiteral(expression)) continue;
    const value = literal(expression, bindings);
    if (name === "REVIEWED_CATCH_DEFAULTS") catchEntries(entries, value);
    else flatten(entries, [name], value);
  }
}

export function exceptionEntries(path: string, source: string): Entries {
  const entries: Entries = new Map();
  if (!source) return entries;
  if (path.endsWith(".json")) jsonEntries(entries, path, JSON.parse(source));
  else sourceEntries(entries, path, source);
  return entries;
}
