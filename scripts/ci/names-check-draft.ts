import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";

interface DraftOptions {
  issue?: string;
  draft?: string;
  owned: string[];
}

type Entries = Map<string, string>;

const baseline = /^tests\/architecture\/tooling\/helpers\/(?:source-size-ceilings|(?:shape|dead-code|duplication)-baseline)\.json$/u;

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Expected a declaration object");
  return value;
}

function field(value: unknown, key: string): string {
  const item = record(value)[key];
  if (typeof item !== "string" || !item) throw new Error(`Invalid declaration field ${key}`);
  return item;
}

function baselineEntries(data: unknown): Entries {
  const entries: Entries = new Map();
  for (const [rule, counts] of Object.entries(record(data))) {
    if (rule === "roleBudgetVersion") continue;
    for (const [key, count] of Object.entries(record(counts))) {
      if (typeof count !== "number") throw new Error(`Invalid count for ${rule} ${key}`);
      entries.set(`${rule} ${key}`, String(count));
    }
  }
  return entries;
}

function inventoryEntries(data: unknown): Entries {
  const entries: Entries = new Map();
  const inventory = record(data);
  for (const group of ["guards", "repositoryChecks"]) {
    const rows = inventory[group];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) throw new Error(`Invalid ${group}`);
    for (const row of rows) entries.set(field(row, "name"), JSON.stringify(row));
  }
  return entries;
}

function jsonEntries(path: string, data: unknown): Entries {
  if (baseline.test(path)) return baselineEntries(data);
  if (path === "docs/guard-inventory.json") return inventoryEntries(data);
  const entries: Entries = new Map();
  if (path.endsWith("/kept-comments.json")) {
    if (!Array.isArray(data)) throw new Error("Invalid kept comments");
    for (const row of data) entries.set(`${field(row, "path")} ${field(row, "text")}`, JSON.stringify(row));
  } else if (Array.isArray(data)) {
    for (const row of data) entries.set(typeof row === "string" ? row : JSON.stringify(row), JSON.stringify(row));
  } else return groupedEntries(record(data));
  return entries;
}

function groupedEntries(data: Record<string, unknown>): Entries {
  const entries: Entries = new Map();
  for (const [key, value] of Object.entries(data)) {
    if (!Array.isArray(value)) {
      entries.set(key, JSON.stringify(value));
      continue;
    }
    for (const row of value) entries.set(`${key} ${JSON.stringify(row)}`, JSON.stringify(row));
  }
  return entries;
}

const inventories = new Map([
  ["logs/helpers/redaction-surface-audit/surface-module-inventory.ts", ["SURFACE_MODULE_ROOTS", "EXTRA_SURFACE_MODULES", "SURFACE_MODULE_DISPOSITIONS"]],
  ["logs/helpers/redaction-surface-audit.ts", ["REDACTION_SURFACES", "SURFACE_LEAF_ORIGINS", "ROUTE_LEAF_ORIGINS"]],
  ["logs/helpers/assistant-tool-egress.ts", ["ASSISTANT_PLUGIN_MODULES"]],
  ["logs/redaction-surface-scan.test.ts", ["ids", "expectedOrigins", "currentLeaves", "sensitivePaths"]],
  ["storage/fixtures/table-sql-owner/exceptions.ts", ["SQLITE_BOUNDARY_PATHS", "EXTRA_SQL"]],
  ["storage/fixtures/table-sql-owner/stopped-authority-exceptions.ts", ["STOPPED_AUTHORITY_SQL"]],
  ["tooling/helpers/reviewed-catch-defaults.ts", ["REVIEWED_CATCH_DEFAULTS"]],
]);

function literalField(row: ts.ObjectLiteralExpression, key: string): string | undefined {
  for (const item of row.properties) {
    if (ts.isPropertyAssignment(item) && rowKey(item.name) === key && ts.isStringLiteralLike(item.initializer)) {
      return item.initializer.text;
    }
  }
  return undefined;
}

function rowKey(row: ts.Node): string {
  if (ts.isStringLiteralLike(row)) return row.text;
  if (ts.isPropertyAssignment(row)) return rowKey(row.name);
  if (ts.isArrayLiteralExpression(row) && row.elements[0] && ts.isStringLiteralLike(row.elements[0])) {
    return row.elements[0].text;
  }
  if (ts.isObjectLiteralExpression(row)) {
    const surface = literalField(row, "surface");
    const path = literalField(row, "path");
    if (surface && path) return `${surface} ${path}`;
    const key = literalField(row, "id") ?? literalField(row, "module") ?? path;
    if (key) return key;
  }
  return row.getText().replace(/\s+/gu, " ");
}

function registerRows(entries: Entries, name: string, rows: readonly ts.Node[]): void {
  for (const row of rows) {
    const key = `${name} ${rowKey(row)}`;
    const value = row.getText();
    const existing = entries.get(key);
    entries.set(key, existing === undefined ? value : `${existing}\n${value}`);
  }
}

function registerList(entries: Entries, name: string, node: ts.Node): void {
  if (ts.isArrayLiteralExpression(node)) registerRows(entries, name, node.elements);
  else if (ts.isObjectLiteralExpression(node)) registerRows(entries, name, node.properties);
  else ts.forEachChild(node, child => registerList(entries, name, child));
}

function censusRows(node: ts.Node): ts.Expression | undefined {
  if (ts.isCallExpression(node) && node.expression.getText() === "assert.deepEqual"
    && node.arguments[0]?.getText() === "census") return node.arguments[1];
  return undefined;
}

function guardEntries(path: string, source: string): Entries {
  const entries: Entries = new Map();
  const names = inventories.get(path);
  const sealing = path === "workflow-kit/task-contract-sealing.test.ts";
  const catalog = /^logs\/helpers\/redaction-surface-audit\/[\w-]+-surfaces\.ts$/u.test(path);
  if (!names && !sealing && !catalog) return entries;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const name = node.name.getText();
      if (names?.includes(name) || (catalog && name.endsWith("_ORIGINS"))) {
        return registerList(entries, name, node.initializer);
      }
    }
    const census = sealing && censusRows(node);
    if (census) registerList(entries, "census", census);
    if (catalog && ts.isPropertyAssignment(node) && ["surfaces", "origins"].includes(rowKey(node.name))) {
      return registerCatalog(entries, rowKey(node.name), node.initializer);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return entries;
}

function registerCatalog(entries: Entries, name: string, node: ts.Expression): void {
  if (!ts.isObjectLiteralExpression(node)) return registerList(entries, name, node);
  for (const field of node.properties) {
    if (ts.isPropertyAssignment(field)) registerList(entries, `${name}.${rowKey(field.name)}`, field.initializer);
  }
}

function entriesAt(path: string, revision: string): Entries {
  if (!path.startsWith("tests/architecture/") && path !== "docs/guard-inventory.json") return new Map();
  const source = git("show", `${revision}:${path}`);
  return path.endsWith(".json") ? jsonEntries(path, JSON.parse(source)) : guardEntries(path.slice("tests/architecture/".length), source);
}

function changes(path: string, before: Entries, after: Entries): string[] {
  const lines: string[] = [];
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(key);
    const current = after.get(key);
    if (old === current) continue;
    if (baseline.test(path)) {
      lines.push(`${path} ${key} ${old ?? "added"} -> ${current ?? "removed"}`);
    } else {
      const action = !before.has(key) ? "added" : after.has(key) ? "changed" : "removed";
      lines.push(`${path} ${action} ${key}`);
    }
  }
  return lines;
}

function declarations(owned: string[]) {
  const base = git("merge-base", "origin/development", "HEAD").trim();
  const delta = git("diff", "--no-renames", "--name-status", "-z", base, "HEAD", "--").split("\0");
  const exclusions = owned.map(pattern => `:(exclude,glob)${pattern}`);
  const implied = new Set(git("diff", "--no-renames", "--name-only", "-z", base, "HEAD", "--", ".", ...exclusions).split("\0"));
  const required = new Set<string>();
  for (let i = 0; i < delta.length - 1; i += 2) {
    const path = delta[i + 1];
    const before = delta[i] === "A" ? new Map<string, string>() : entriesAt(path, base);
    const after = delta[i] === "D" ? new Map<string, string>() : entriesAt(path, "HEAD");
    const lines = changes(path, before, after);
    if (lines.length) implied.delete(path);
    else if (implied.has(path)) required.add(path);
    for (const line of lines) required.add(line);
  }
  return { required, implied };
}

function visibleLines(body: string): string[] {
  const lines: string[] = [];
  let fence: string | undefined;
  let comment = false;
  for (const line of body.split(/\r?\n/u)) {
    lines.push("");
    if (fence) {
      const marker = /^ {0,3}(`{3,}|~{3,})[ \t]*$/u.exec(line)?.[1];
      if (marker?.startsWith(fence)) fence = undefined;
      continue;
    }
    if (!comment) {
      fence = /^ {0,3}(?:[-*+]\s+)?(`{3,}|~{3,})/u.exec(line)?.[1];
      if (fence) continue;
    }
    let offset = 0;
    while (offset < line.length) {
      const delimiter = comment ? "-->" : "<!--";
      const index = line.indexOf(delimiter, offset);
      if (index === -1) break;
      comment = !comment;
      offset = index + delimiter.length;
    }
    if (!comment && offset === 0 && !/^(?: {4}|\t)/u.test(line)) lines[lines.length - 1] = line;
  }
  return lines;
}

function hasReason(lines: string[], path: string, required: Set<string>): boolean {
  return lines.some((line, index) => {
    if (line !== path) return false;
    const reason = lines[index + 1] ?? "";
    return !required.has(reason) && !/^(?:Closes #|#|Title:)/u.test(reason) && reason.split(/\s+/u).filter(word => /\p{L}/u.test(word)).length >= 2;
  });
}

export function draftProblems(options: DraftOptions): string[] {
  if (!options.issue || !/^[1-9]\d*$/u.test(options.issue)) return ["expected --issue <number>"];
  if (!options.draft) return ["expected --draft <path>"];
  const body = visibleLines(readFileSync(options.draft, "utf8"));
  const closing = body.filter(line => /^Closes #\d+[ \t]*$/u.test(line));
  const expected = `Closes #${options.issue}`;
  const problems = closing.length === 1 && closing[0].trim() === expected ? [] : [`expected only ${expected}`];
  const lines = body.map(line => line.trim().replace(/^[-*] +/u, "").replace(/^`(.*)`$/u, "$1"));
  const { required, implied } = declarations(options.owned);
  const present = new Set(lines);
  for (const declaration of required) {
    if (!present.has(declaration)) problems.push(`missing ${declaration}`);
    else if (implied.has(declaration) && !hasReason(lines, declaration, required)) {
      problems.push(`missing reason for ${declaration}`);
    }
  }
  return problems;
}
