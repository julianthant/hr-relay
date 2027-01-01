import { existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { normalize, parse, visit } from "./ratchet-source.js";
import { staticSpecifierResolver } from "./runner-source-ast.js";

function erasedDependency(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) {
    return node.isTypeOnly || (node.exportClause !== undefined && ts.isNamedExports(node.exportClause)
      && node.exportClause.elements.length > 0 && node.exportClause.elements.every(element => element.isTypeOnly));
  }
  const clause = node.importClause;
  if (!clause) return false;
  const bindings = clause.namedBindings;
  return clause.isTypeOnly || (clause.name === undefined && bindings !== undefined && ts.isNamedImports(bindings)
    && bindings.elements.length > 0 && bindings.elements.every(element => element.isTypeOnly));
}

type Dependency = { specifier: string; kind: "static" | "lazy" | "type" };

const staticSpecifier = staticSpecifierResolver();

function moduleSpecifiers(source: ts.SourceFile) {
  const specs: Dependency[] = [];
  visit(source, (node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node))
      && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specs.push({ specifier: node.moduleSpecifier.text, kind: erasedDependency(node) ? "type" : "static" });
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0]) {
      const specifier = staticSpecifier(node.arguments[0]);
      if (specifier !== undefined) specs.push({ specifier, kind: "lazy" });
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteral(node.argument.literal)) specs.push({ specifier: node.argument.literal.text, kind: "type" });
  });
  return specs;
}

function resolveModule(file: string, specifier: string, files?: ReadonlySet<string>): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const raw = resolve(dirname(file), specifier);
  const candidates = [raw, raw.replace(/\.js$/, ".ts"), raw.replace(/\.js$/, ".tsx"), resolve(raw, "index.ts")];
  return candidates.find(candidate => files ? files.has(candidate) : existsSync(candidate));
}

type Edge = { target: string; lazy: boolean };

function runtimeGraph(files: Iterable<string>, read = parse) {
  const fileSet = new Set(Array.from(files, file => resolve(file)));
  const edges = new Map<string, Edge[]>();
  for (const file of fileSet) {
    const outgoing: Edge[] = [];
    for (const { specifier, kind } of moduleSpecifiers(read(file))) {
      if (kind === "type") continue;
      const target = resolveModule(file, specifier, fileSet);
      if (target) outgoing.push({ target, lazy: kind === "lazy" });
    }
    edges.set(file, outgoing);
  }
  return edges;
}

function returnPath(edges: Map<string, Edge[]>, start: string, end: string) {
  const seen = new Set([start]);
  const queue = [[start]];
  for (const path of queue) {
    const node = path[path.length - 1];
    if (node === end) return path;
    for (const { target } of edges.get(node) ?? []) {
      if (seen.has(target)) continue;
      seen.add(target);
      queue.push([...path, target]);
    }
  }
  return undefined;
}

const ownerCycles = z.record(z.string(), z.record(z.string(), z.number().int().positive()));
export const cycleInventory = z.strictObject({ storage: ownerCycles, dashboard: ownerCycles, other: ownerCycles });

function cycleOwner(source: string): keyof z.infer<typeof cycleInventory> {
  return source.startsWith("backend/storage/") ? "storage" : source.startsWith("dashboard/") ? "dashboard" : "other";
}

function* cyclicCalls(edges: Map<string, Edge[]>, root: string) {
  for (const [node, outgoing] of edges) {
    for (const { target, lazy } of outgoing) {
      if (!lazy) continue;
      const back = returnPath(edges, target, node);
      if (!back) continue;
      const source = normalize(relative(root, node));
      yield { owner: cycleOwner(source), source, target: normalize(relative(root, target)), path: [node, ...back] };
    }
  }
}

export function measuredLazyCycles(sources: Iterable<[string, string]>) {
  const files = new Map<string, string>();
  for (const [path, text] of sources) files.set(resolve(path), text);
  const edges = runtimeGraph(files.keys(), file => {
    const text = files.get(file);
    if (text === undefined) throw new Error("Missing base source " + file);
    return ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  });
  const pins: z.infer<typeof cycleInventory> = { storage: {}, dashboard: {}, other: {} };
  for (const { owner, source, target } of cyclicCalls(edges, resolve("src"))) {
    const row: Record<string, number> = pins[owner][source] ??= {};
    row[target] = (row[target] ?? 0) + 1;
  }
  return pins;
}

function staleCycles(pins: z.infer<typeof cycleInventory>) {
  const violations: string[] = [];
  for (const [owner, sources] of Object.entries(pins)) {
    for (const [source, row] of Object.entries(sources)) {
      for (const [target, count] of Object.entries(row).filter(([, remaining]) => remaining > 0)) {
        violations.push(`stale lazy import cycle in ${owner}: ${source} -> ${target} (${count} unused)`);
      }
    }
  }
  return violations;
}

export function auditCycles(files: readonly string[], root: string, inventory: unknown): string[] {
  const pins = cycleInventory.parse(inventory);
  const edges = runtimeGraph(files);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const violations: string[] = [];
  const name = (file: string) => normalize(relative(root, file));
  const display = (path: string[]) => path.map(name).join(" -> ");
  function walk(node: string, path: readonly string[]): void {
    if (visiting.has(node)) {
      violations.push("import cycle: " + display([...path.slice(path.indexOf(node)), node]));
      return;
    }
    if (visited.has(node)) return;
    visiting.add(node);
    for (const { target, lazy } of edges.get(node) ?? []) {
      if (!lazy) walk(target, [...path, node]);
    }
    visiting.delete(node);
    visited.add(node);
  }
  for (const file of edges.keys()) walk(file, []);
  for (const { owner, source, target, path } of cyclicCalls(edges, root)) {
    const row = pins[owner][source];
    if (row?.[target]) row[target]--;
    else violations.push("lazy import cycle: " + display(path));
  }
  return [...violations, ...staleCycles(pins)];
}

const LAYERS = new Map([
  ["models", 0], ["rules", 0],
  ["workflow-kit", 1],
  ["workflows", 3], ["dashboard", 3], ["cli.ts", 3],
]);

export type LayeringImport = readonly [source: string, target: string];

const WORKFLOW_DELEGATIONS: readonly LayeringImport[] = [
  ["workflows/emergency-contact/workflow.ts", "workflows/emergency-contact-member/workflow.ts"],
  ["workflows/emergency-contact-member/steps/onbase-filing/step.ts", "workflows/onbase/steps/import-document/step.ts"],
  ["workflows/onboarding/steps/i9-search/step.ts", "workflows/i9-lookup/workflow.ts"],
];

export const LAYERING_RATCHET: readonly LayeringImport[] = [
  ["models/dashboard/bootstrap.ts", "workflow-kit/validation/module-role.ts"],
  ["models/dashboard/explorer-workflow.ts", "workflow-kit/validation/module-role.ts"],
  ...WORKFLOW_DELEGATIONS,
];

function forbiddenDirection(source: string, target: string): boolean {
  const [sourceRoot, , sourceArea] = source.split("/");
  const targetRoot = target.split("/")[0];
  if (targetRoot === "backend") return sourceRoot === "dashboard" || (sourceRoot === "workflows" && sourceArea !== "tasks");
  return sourceRoot === "backend" && targetRoot === "dashboard";
}

function crossWorkflow(source: string, target: string): boolean {
  const sourceParts = source.split("/");
  const targetParts = target.split("/");
  return sourceParts[0] === "workflows" && targetParts[0] === "workflows"
    && sourceParts.length > 2 && targetParts.length > 2 && sourceParts[1] !== targetParts[1];
}

function layer(path: string): number | undefined {
  const parts = normalize(path).split("/");
  const first = parts[0];
  if (first === "backend") {
    if (parts[1] === "app") return parts[2] === "config" || parts[2] === "host" ? 1 : 3;
    if (parts[1] === "transports") return 3;
    if (["assistant", "profiles", "runs", "runtime", "logs"].includes(parts[1] ?? "")) return 2;
    if (["accounts", "systems", "processing", "storage", "workbooks"].includes(parts[1] ?? "")) return 1;
    return undefined;
  }
  return first ? LAYERS.get(first) : undefined;
}

export function auditLayering(files: readonly string[], root: string, ratchet: readonly LayeringImport[]): string[] {
  const violations: string[] = [];
  const allowed = new Set(ratchet.map(([source, target]) => `${source} -> ${target}`));
  const remaining = new Set(allowed);
  for (const file of files) {
    const sourceRelative = normalize(relative(root, file));
    const sourceLayer = layer(sourceRelative);
    if (sourceLayer === undefined) {
      violations.push(`${sourceRelative}: ${sourceRelative.startsWith("backend/")
        ? "unclassified backend responsibility" : "unclassified source root"}`);
      continue;
    }
    for (const { specifier } of moduleSpecifiers(parse(file))) {
      const target = resolveModule(file, specifier);
      if (!target) continue;
      const targetRelative = normalize(relative(root, target));
      const targetLayer = layer(targetRelative);
      if (forbiddenDirection(sourceRelative, targetRelative)) {
        violations.push(`${sourceRelative}: forbidden direction imports ${targetRelative}`);
        continue;
      }
      const kind = crossWorkflow(sourceRelative, targetRelative) ? "cross-workflow import"
        : targetLayer !== undefined && sourceLayer < targetLayer ? "layer inversion imports" : undefined;
      if (kind === undefined) continue;
      const pair = `${sourceRelative} -> ${targetRelative}`;
      if (allowed.has(pair)) remaining.delete(pair);
      else violations.push(`${sourceRelative}: ${kind} ${targetRelative}`);
    }
  }
  for (const [source, target] of ratchet) {
    if (remaining.has(`${source} -> ${target}`)) {
      violations.push(`stale layering ratchet: ${source} -> ${target}`);
    }
  }
  return violations;
}
