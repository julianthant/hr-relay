import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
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

function guardEntries(source: string): Entries {
  const entries: Entries = new Map();
  const file = ts.createSourceFile("guard.ts", source, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const key = ts.isTemplateExpression(node) ? node.getText(file).slice(1, -1) : node.text;
      if (!/\.(?:[cm]?[jt]sx?|css|json)$/u.test(key)) return;
      const parent = ts.isComputedPropertyName(node.parent) ? node.parent.parent : node.parent;
      if (ts.isArrayLiteralExpression(parent)) entries.set(key, key);
      if (ts.isPropertyAssignment(parent)) {
        const row = parent.name === node || ts.isComputedPropertyName(parent.name) ? parent : parent.parent;
        entries.set(key, row.getText(file));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return entries;
}

function entriesAt(path: string, revision: string): Entries {
  if (!path.startsWith("tests/architecture/") && path !== "docs/guard-inventory.json") return new Map();
  const source = git("show", `${revision}:${path}`);
  return path.endsWith(".json") ? jsonEntries(path, JSON.parse(source)) : guardEntries(source);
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

function declarations(owned: string[]): string[] {
  const base = git("merge-base", "origin/development", "HEAD").trim();
  const delta = git("diff", "--no-renames", "--name-status", "-z", base, "HEAD", "--").split("\0");
  const required: string[] = [];
  for (let i = 0; i < delta.length - 1; i += 2) {
    const path = delta[i + 1];
    const before = delta[i] === "A" ? new Map<string, string>() : entriesAt(path, base);
    const after = delta[i] === "D" ? new Map<string, string>() : entriesAt(path, "HEAD");
    const lines = changes(path, before, after);
    if (!lines.length && !owned.some(pattern => matchesGlob(path, pattern))) required.push(path);
    required.push(...lines);
  }
  return required;
}

export function draftProblems(options: DraftOptions): string[] {
  if (!options.issue || !/^[1-9]\d*$/u.test(options.issue)) return ["expected --issue <number>"];
  if (!options.draft) return ["expected --draft <path>"];
  const body = readFileSync(options.draft, "utf8");
  const closing = body.match(/^Closes #\d+[ \t]*\r?$/gmu) ?? [];
  const expected = `Closes #${options.issue}`;
  const problems = closing.length === 1 && closing[0].trim() === expected ? [] : [`expected only ${expected}`];
  const lines = new Set(body.split(/\r?\n/u).map(line => line.trim().replace(/^[-*] +/u, "").replace(/^`(.*)`$/u, "$1")));
  for (const declaration of declarations(options.owned)) {
    if (!lines.has(declaration)) problems.push(`missing ${declaration}`);
  }
  return problems;
}
