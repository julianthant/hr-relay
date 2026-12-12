import assert from "node:assert/strict";
import { join } from "node:path";
import ts from "typescript";
import tsconfig from "../../../../tsconfig.json" with { type: "json" };
import { REPO_ROOT, repoRelative } from "../../support/helpers/guard-files.js";
import { KERNEL_PATH, REPLAY_PATH, RUN_LIFECYCLE_COMMANDS_PATH, SETTINGS_COMMAND_PATH, WORKER_COMMANDS_PATH } from "./control-command-single-path-scope.js";

const INTAKE_COMMANDS_PATH = "src/backend/runs/commands/intake-commands.ts";
const INTAKE_ENQUEUE_PATH = "src/backend/runs/commands/intake-enqueue.ts";
const COMMAND_EXECUTOR_EXPORTS = new Map<string, readonly string[]>([
  [REPLAY_PATH, ["replay"]],
  [RUN_LIFECYCLE_COMMANDS_PATH, ["executeRetry", "executeCancel", "executeDelete", "executeBump", "executePauseResume"]],
  ["src/backend/runs/commands/run-rename-command.ts", ["executePresentation"]],
  [SETTINGS_COMMAND_PATH, ["executeSettings"]],
  [WORKER_COMMANDS_PATH, ["executeWorkerPoolCommand"]],
  ["src/backend/runs/commands/start-command.ts", ["executeStartRun"]],
  [INTAKE_COMMANDS_PATH, ["executeIntake"]],
  [INTAKE_ENQUEUE_PATH, ["enqueueManifest"]],
  ["src/backend/runs/commands/command-application.ts", ["applyAdministrative"]],
  ["src/backend/runs/commands/run-command-context.ts", ["pauseApplication"]],
  ["src/backend/runs/commands/gate-command.ts", ["executeResolveGate"]],
  ["src/backend/runs/commands/notification-commands.ts", ["executeNotification"]],
  ["src/backend/runs/commands/write-resolution-command.ts", ["executeWriteResolution"]],
]);
const { options: moduleOptions, errors: moduleOptionErrors } = ts.convertCompilerOptionsFromJson(tsconfig.compilerOptions, REPO_ROOT);
assert.deepEqual(moduleOptionErrors, []);
const moduleCache = ts.createModuleResolutionCache(REPO_ROOT, path => path, moduleOptions);
function inspectValueImport(
  path: string, clause: ts.ImportClause, target: string, executorBindings: Set<string>,
): string[] {
  const names = COMMAND_EXECUTOR_EXPORTS.get(target);
  if (names === undefined) return [];
  const imports: string[] = [];
  const bindings = clause.namedBindings;
  if (clause.name) imports.push(`${path} -> ${target}: default import`);
  if (bindings && ts.isNamespaceImport(bindings)) imports.push(`${path} -> ${target}: namespace import`);
  if (bindings && ts.isNamedImports(bindings)) {
    for (const binding of bindings.elements) {
      const name = (binding.propertyName ?? binding.name).text;
      if (binding.isTypeOnly || !names.includes(name)) continue;
      imports.push(`${path} -> ${target}: ${name}`);
      executorBindings.add(binding.name.text);
    }
  }
  return imports;
}

function reexportsExecutor(node: ts.ExportDeclaration, target: string): boolean {
  const names = COMMAND_EXECUTOR_EXPORTS.get(target);
  const clause = node.exportClause;
  return names !== undefined && (!clause || !ts.isNamedExports(clause) || clause.elements.some(binding =>
    !binding.isTypeOnly && names.includes((binding.propertyName ?? binding.name).text)));
}

function isDynamicImport(node: ts.CallExpression): boolean {
  return node.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(node.expression) && node.expression.text === "require");
}

function inspectImportNode(
  path: string, node: ts.Node, resolve: (specifier: ts.Node | undefined) => string | undefined, executorBindings: Set<string>,
): string[] {
  if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly) {
    const target = resolve(node.moduleSpecifier);
    return target ? inspectValueImport(path, node.importClause, target, executorBindings) : [];
  }
  if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
    const target = resolve(node.moduleSpecifier);
    return target && reexportsExecutor(node, target) ? [`${path} -> ${target}: re-export`] : [];
  }
  return inspectIndirectImport(path, node, resolve);
}

function inspectIndirectImport(path: string, node: ts.Node, resolve: (specifier: ts.Node | undefined) => string | undefined): string[] {
  if (ts.isCallExpression(node) && isDynamicImport(node)) {
    const target = resolve(node.arguments[0]);
    return target && COMMAND_EXECUTOR_EXPORTS.has(target) ? [`${path} -> ${target}: dynamic import`] : [];
  }
  if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
    const target = resolve(node.moduleReference.expression);
    return target && COMMAND_EXECUTOR_EXPORTS.has(target) ? [`${path} -> ${target}: namespace import`] : [];
  }
  return [];
}

export function scanCommandExecutorImports(path: string, raw: string): string[] {
  const file = join(REPO_ROOT, path);
  const source = ts.createSourceFile(file, raw, ts.ScriptTarget.Latest);
  const imports: string[] = [];
  const executorBindings = new Set<string>();
  function resolve(specifier: ts.Node | undefined): string | undefined {
    while (specifier && ts.isParenthesizedExpression(specifier)) specifier = specifier.expression;
    if (!specifier || !ts.isStringLiteralLike(specifier)) return undefined;
    const resolved = ts.resolveModuleName(specifier.text, file, moduleOptions, ts.sys, moduleCache).resolvedModule;
    return resolved && repoRelative(resolved.resolvedFileName);
  }
  function visit(node: ts.Node): void {
    imports.push(...inspectImportNode(path, node, resolve, executorBindings));
    ts.forEachChild(node, visit);
  }
  visit(source);
  for (const node of source.statements) {
    if (!ts.isExportDeclaration(node) || node.isTypeOnly || node.moduleSpecifier || !node.exportClause || !ts.isNamedExports(node.exportClause)) continue;
    for (const binding of node.exportClause.elements) {
      const local = (binding.propertyName ?? binding.name).text;
      if (!binding.isTypeOnly && executorBindings.has(local)) imports.push(`${path}: re-export of ${local}`);
    }
  }
  return imports;
}
export function assertCommandExecutorImports(imports: readonly string[]): void {
  const expected = [...COMMAND_EXECUTOR_EXPORTS].flatMap(([target, names]) => {
    const importer = target === INTAKE_ENQUEUE_PATH ? INTAKE_COMMANDS_PATH : KERNEL_PATH;
    return names.map(name => `${importer} -> ${target}: ${name}`);
  });
  expected.push(`${WORKER_COMMANDS_PATH} -> ${RUN_LIFECYCLE_COMMANDS_PATH}: executeCancel`,
    `${WORKER_COMMANDS_PATH} -> ${REPLAY_PATH}: replay`, `${SETTINGS_COMMAND_PATH} -> ${REPLAY_PATH}: replay`);
  assert.deepEqual([...imports].sort(), expected.sort());
}
