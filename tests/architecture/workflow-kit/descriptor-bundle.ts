import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { collectSourceClosure, literalModuleName } from "../../../scripts/build/workflow-source.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";

const BUNDLE_SAFE_ROOTS = ["src/models/", "src/rules/", "src/workflow-kit/", "src/workflows/"];

function valueImportSpecifiers(path: string, content: string): readonly string[] {
  const source = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const specifiers: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      if (clause?.isTypeOnly !== true) specifiers.push(node.moduleSpecifier.text);
    }
    if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined
      && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) {
      specifiers.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const target = literalModuleName(node.arguments[0]);
      if (target !== undefined) specifiers.push(target);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return specifiers;
}

export function bundleViolations(entry: string, root = REPO_ROOT, importsByHash = new Map<string, readonly string[]>()): readonly string[] {
  const violations: string[] = [];
  for (const source of collectSourceClosure(root, join(root, entry))) {
    const isEntry = source.path === entry;
    const inBundleRoot = BUNDLE_SAFE_ROOTS.some((root) => source.path.startsWith(root));
    if (!isEntry && !inBundleRoot) {
      violations.push(`${entry}: reaches ${source.path}, which is outside the bundle-safe roots`);
    }
    let specifiers = importsByHash.get(source.sha256);
    if (specifiers === undefined) {
      specifiers = valueImportSpecifiers(source.path, readFileSync(join(root, source.path), "utf8"));
      importsByHash.set(source.sha256, specifiers);
    }
    for (const specifier of specifiers) {
      if (specifier.startsWith(".") || specifier === "zod") continue;
      violations.push(`${source.path}: value-imports "${specifier}" outside zod`);
    }
  }
  return violations;
}

export function withBundleBreach(kind: "backend" | "system", check: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), `hrauto-${kind}-bundle-`));
  try {
    mkdirSync(join(root, "src/workflows/probe"), { recursive: true });
    if (kind === "backend") {
      mkdirSync(join(root, "src/backend/runtime"), { recursive: true });
      writeFileSync(join(root, "src/backend/runtime/engine.ts"), "export const engine = true;\n");
      writeFileSync(join(root, "src/workflows/probe/workflow.ts"), 'import { engine } from "../../backend/runtime/engine.js"; export const value = engine;\n');
    } else {
      mkdirSync(join(root, "src/backend/systems/crm/tasks"), { recursive: true });
      writeFileSync(join(root, "src/backend/systems/crm/tasks/read.ts"), "export const read = true;\n");
      writeFileSync(join(root, "src/workflows/probe/workflow.ts"), 'import { read } from "../../backend/systems/crm/tasks/read.js"; export const value = read;\n');
    }
    check(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export function stepBundleViolations(helperSource: string): string {
  const root = mkdtempSync(join(tmpdir(), "relay-step-bundle-"));
  const folder = "src/workflows/probe/steps/read";
  try {
    mkdirSync(join(root, folder), { recursive: true });
    mkdirSync(join(root, "src/backend/systems/crm"), { recursive: true });
    writeFileSync(join(root, "src/backend/systems/crm/driver.ts"), "export const read = true;");
    writeFileSync(join(root, folder, "step.ts"), 'import "./read-input.js";');
    writeFileSync(join(root, folder, "read-input.ts"), helperSource);
    const paths = collectSourceClosure(root, join(root, folder, "step.ts")).map(source => source.path);
    assert.deepEqual(paths, [...paths].sort());
    return bundleViolations(folder + "/step.ts", root).join("\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
