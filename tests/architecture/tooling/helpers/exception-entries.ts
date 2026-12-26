import ts from "typescript";
import { posix } from "node:path";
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

export const rulingUrl = z.string().regex(/^https:\/\/github\.com\/julianthant\/hr-relay\/issues\/[1-9]\d*#issuecomment-[1-9]\d*$/u);
export const rulings = z.array(z.strictObject({
  path: z.string().min(1),
  key: z.array(z.string()).min(1),
  count: z.number().int().positive(),
  ruling: rulingUrl,
}));

const moduleManifest = z.object({
  frozenReexportFiles: z.array(z.string()),
  modules: z.array(z.object({
    folder: z.string(),
    interfaces: z.array(z.string()),
    private: z.array(z.string()).min(1),
    privateImporters: z.array(z.string()).min(1).optional(),
    frozenImports: z.array(z.object({ importer: z.string(), target: z.string() })),
  })),
});

type Owner = z.infer<typeof moduleManifest>["modules"][number];

function ownersFor(modules: Owner[], target: string) {
  return modules.filter(row => target.startsWith(row.folder + "/") && !row.interfaces.includes(target)
    && row.private.some(pattern => posix.matchesGlob(target, pattern)));
}

function allows(owners: Owner[], target: string, caller: string) {
  return owners.every(row => row.privateImporters?.includes(caller) ?? (caller.startsWith(row.folder + "/")
    || row.frozenImports.some(edge => edge.target === target && edge.importer === caller)));
}

function effectiveCallers(owners: Owner[], target: string) {
  if (!owners.length) return ["**"];
  const named = new Set(owners.flatMap(row => row.privateImporters ??
    row.frozenImports.filter(edge => edge.target === target).map(edge => edge.importer)));
  const callers = [...named].filter(caller => allows(owners, target, caller));
  if (owners.some(row => row.privateImporters)) return callers;
  const folder = owners.map(row => row.folder).sort((a, b) => b.length - a.length)[0];
  return [folder + "/**", ...callers.filter(caller => !caller.startsWith(folder + "/"))];
}

export interface SourceChange {
  path: string;
  before: string;
  after: string;
}

function importOf(path: string, text: string, target: string) {
  const tree = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  for (const node of tree.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
    const specifier = node.moduleSpecifier.text;
    if (!specifier.startsWith(".")) continue;
    const file = posix.join(posix.dirname(path), specifier);
    if (file === target.replace(/\.tsx?$/u, ".js")) return node.importClause?.getText() ?? "";
  }
  return undefined;
}

function changedImport(change: SourceChange | undefined, target: string, side: "before" | "after") {
  if (!change) return undefined;
  const before = importOf(change.path, change.before, target);
  const after = importOf(change.path, change.after, target);
  if (side === "before" && after === undefined) return before;
  if (side === "after" && before === undefined) return after;
  return undefined;
}

type ModuleScope = readonly string[] | { targets: readonly string[]; delta: readonly SourceChange[] };

export function moduleEntries(before: string, after: string, scope: ModuleScope) {
  const { targets, delta } = "targets" in scope ? scope : { targets: scope, delta: [] };
  const changes = new Map(delta.map(change => [change.path, change]));
  const base = before ? moduleManifest.parse(JSON.parse(before)) : { modules: [], frozenReexportFiles: [] };
  const head = moduleManifest.parse(JSON.parse(after));
  const prior: Entries = new Map();
  const current: Entries = new Map();
  for (const file of base.frozenReexportFiles) pin(prior, ["frozenReexportFiles", file]);
  for (const file of head.frozenReexportFiles) pin(current, ["frozenReexportFiles", file]);
  for (const target of targets) {
    const previous = ownersFor(base.modules, target);
    if (!previous.length) continue;
    const owners = ownersFor(head.modules, target);
    const removed = effectiveCallers(previous, target).filter(caller => !allows(owners, target, caller));
    for (const caller of effectiveCallers(owners, target)) {
      if (allows(previous, target, caller)) continue;
      const added = changedImport(changes.get(caller), target, "after");
      const index = added === undefined ? -1 : removed.findIndex(old => changedImport(changes.get(old), target, "before") === added);
      if (index < 0) pin(current, ["privateImporters", target, caller]);
      else removed.splice(index, 1);
    }
  }
  return { prior, current };
}

function selectorEntries(entries: Entries, value: unknown) {
  const rows = z.object({ entries: z.array(z.object({
    system: z.string(), legacyKey: z.string(), disposition: z.string(), semanticKind: z.string(),
    canonicalId: z.string().optional(),
    canonicalBindings: z.array(z.object({ context: z.string(), canonicalId: z.string() })).optional(),
  })) }).parse(value);
  for (const row of rows.entries) {
    const key = [row.system, row.legacyKey, row.disposition, row.semanticKind];
    if (!row.canonicalBindings) pin(entries, [...key, row.canonicalId ?? ""]);
    else for (const binding of row.canonicalBindings) pin(entries, [...key, binding.context, binding.canonicalId]);
  }
}

function jsonEntries(entries: Entries, path: string, value: unknown) {
  if (path.endsWith("/pending-wire-bindings.json")) {
    const data = z.object({ bindings: z.array(z.object({ binding: z.string(), direction: z.string() })) }).parse(value);
    for (const row of data.bindings) pin(entries, [row.binding, row.direction]);
  } else if (path.endsWith("/dashboard-presentation-file-set.json")) {
    for (const file of z.array(z.string()).parse(value)) pin(entries, [file]);
  } else if (path.endsWith("/selector-evidence-bindings.json")) {
    selectorEntries(entries, value);
  } else if (path.endsWith("/kept-comments.json")) {
    const rows = z.array(z.object({ path: z.string(), text: z.string() })).parse(value);
    for (const row of rows) pin(entries, [row.path, row.text]);
  } else if (/(?:baseline|ceilings|exceptions|allowlist|untwinned-sources|lazy-import-cycles)\.json$/u.test(path)) {
    flatten(entries, [], value);
  }
}

function catchProperty(property: ts.ObjectLiteralElementLike): [string, unknown] {
  if (!ts.isPropertyAssignment(property) || !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
    throw new Error("Expected a static reviewed catch property");
  }
  return [property.name.text, catchValue(property.initializer)];
}

function catchValue(node: ts.Expression): unknown {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
    return catchValue(node.expression);
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(catchValue);
  if (ts.isObjectLiteralExpression(node)) return Object.fromEntries(node.properties.map(catchProperty));
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "statement"
    && node.arguments.length === 3) {
    const [kind, sha256, occurrences] = node.arguments.map(catchValue);
    return { kind, sha256, occurrences };
  }
  throw new Error("Unsupported reviewed catch expression: " + node.getText());
}

function catchRegister(path: string, source: string) {
  const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const declarations = tree.statements.filter(ts.isVariableStatement).flatMap(row => [...row.declarationList.declarations]);
  const value = declarations.find(row => row.name.getText() === "REVIEWED_CATCH_DEFAULTS")?.initializer;
  if (!value) throw new Error("Expected the reviewed catch register");
  return catchValue(value);
}

function catchEntries(entries: Entries, value: unknown) {
  const rows = z.array(z.object({
    path: z.string(),
    statements: z.array(z.object({ kind: z.string(), sha256: z.string(), occurrences: z.number().int().positive() })),
  })).parse(value);
  for (const row of rows) {
    for (const statement of row.statements) pin(entries, [row.path, statement.kind, statement.sha256], statement.occurrences);
  }
}

export function exceptionEntries(path: string, source: string): Entries {
  const entries: Entries = new Map();
  if (!source) return entries;
  if (path.endsWith(".json")) jsonEntries(entries, path, JSON.parse(source));
  if (path.endsWith("/reviewed-catch-defaults.ts")) catchEntries(entries, catchRegister(path, source));
  return entries;
}

const assertions = z.array(z.strictObject({
  path: z.string(), title: z.string(), line: z.string(), ruling: rulingUrl,
}));

export function assertionGrowth(before: string, after: string) {
  const prior = before ? assertions.parse(JSON.parse(before)) : [];
  const remaining = prior.slice();
  const errors: string[] = [];
  for (const row of assertions.parse(JSON.parse(after))) {
    const index = remaining.findIndex(old => old.path === row.path && old.title === row.title && old.line === row.line);
    if (index >= 0) remaining.splice(index, 1);
    else if (prior.some(old => old.ruling === row.ruling)) errors.push(row.path + ": changed assertion needs a new ruling");
  }
  return errors;
}
