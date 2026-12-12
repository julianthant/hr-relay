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
    for (const edge of row.frozenImports) pin(entries, ["frozenImports", row.folder, edge.target, edge.importer]);
  }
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
  if (path.endsWith("/module-interfaces.json")) {
    moduleEntries(entries, value);
  } else if (path.endsWith("/pending-wire-bindings.json")) {
    const data = z.object({ bindings: z.array(z.object({ binding: z.string(), direction: z.string() })) }).parse(value);
    for (const row of data.bindings) pin(entries, [row.binding, row.direction]);
  } else if (path.endsWith("/dashboard-presentation-file-set.json")) {
    for (const file of z.array(z.string()).parse(value)) pin(entries, [file]);
  } else if (path.endsWith("/selector-evidence-bindings.json")) {
    selectorEntries(entries, value);
  } else if (path.endsWith("/kept-comments.json")) {
    const rows = z.array(z.object({ path: z.string(), text: z.string() })).parse(value);
    for (const row of rows) pin(entries, [row.path, row.text]);
  } else if (/(?:baseline|ceilings|exceptions|allowlist|untwinned-sources)\.json$/u.test(path)) {
    flatten(entries, [], value);
  }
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
  if (path.endsWith("/reviewed-catch-defaults.ts")) {
    const match = /export const REVIEWED_CATCH_DEFAULTS\s*=\s*(\[[\s\S]*\])\s+as const/u.exec(source);
    if (!match) throw new Error("Expected the reviewed catch JSON array");
    catchEntries(entries, JSON.parse(match[1]));
  }
  return entries;
}

export function previousCount(entries: Entries, id: string) {
  const exact = entries.get(id);
  if (exact !== undefined) return exact;
  const [kind, folder, target, caller] = z.array(z.string()).parse(JSON.parse(id));
  if (kind !== "privateImporters" || !entries.has(JSON.stringify([kind, folder, target, folder + "/**"]))) return 0;
  if (caller.startsWith(folder + "/")) return 1;
  return entries.get(JSON.stringify(["frozenImports", folder, target, caller])) ?? 0;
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
