import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { gitVisibleFiles, REPO_ROOT } from "../support/helpers/guard-files.js";

const RULES = "src/rules/separations";
const FROZEN_UNUSED_EXPORTS = {
  "department-option.ts": [
    "DepartmentOptionRefusalCode",
    "DepartmentOptionRefusalCodeSchema",
    "DepartmentOptionResolution",
    "DepartmentOptionResolutionSchema",
  ],
  "employment-selection.ts": [
    "EmploymentSelection",
    "EmploymentSelectionRefusalCode",
    "EmploymentSelectionRefusalCodeSchema",
    "EmploymentSelectionSchema",
    "SelectedEmployment",
  ],
  "identity-approval.ts": [
    "ApprovedIdentitySubject",
    "IdentityApprovalChoice",
    "IdentityApprovalChoiceSchema",
    "IdentityApprovalRefusalCode",
    "IdentityApprovalRefusalCodeSchema",
    "IdentityApprovalVerification",
    "IdentityApprovalVerificationSchema",
    "VerifiedIdentitySubjectSchema",
  ],
  "identity-evidence.ts": [
    "IdentityApprovalShape",
    "IdentityCandidate",
    "IdentityCandidateSchema",
    "IdentityComparisonFieldSchema",
    "IdentityEidSource",
    "IdentityFieldComparison",
    "IdentityFieldComparisonSchema",
    "IdentityNameSearchSchema",
    "deriveApprovalShape",
  ],
  "job-summary-classification.ts": [
    "ClassifiedJobRow",
    "ClassifiedJobRowSchema",
    "JobStatusTier",
    "JobStatusTierSchema",
    "JobSummaryDisposition",
    "JobSummaryDispositionSchema",
  ],
  "separation-subject.ts": [],
  "termination-receipt.ts": [
    "TerminationReceiptRefusalCode",
    "TerminationReceiptRefusalCodeSchema",
    "TerminationReceiptVerification",
    "TerminationReceiptVerificationSchema",
  ],
  "termination-type.ts": [
    "TerminationClassification",
    "TerminationTypeOptionAudit",
    "TerminationTypeOptionAuditSchema",
    "TerminationTypeResolution",
    "TerminationTypeResolutionSchema",
    "UcpathTerminationTemplate",
  ],
  "write-plan.ts": [],
} as const;

function collectImports(source: ts.SourceFile, imports: ReadonlyMap<string, Set<string>>): void {
  function target(specifier: ts.Expression | undefined): Set<string> | undefined {
    if (!specifier || !ts.isStringLiteralLike(specifier) || !specifier.text.startsWith(".")) return;
    const path = posix.join(posix.dirname(source.fileName), specifier.text.replace(/\.js$/u, ".ts"));
    return imports.get(path);
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      const names = target(node.moduleSpecifier);
      const bindings = node.importClause?.namedBindings;
      if (node.importClause?.name) names?.add("default");
      if (bindings && ts.isNamedImports(bindings)) {
        for (const { propertyName, name } of bindings.elements) names?.add((propertyName ?? name).text);
      }
    } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
      const names = target(node.moduleSpecifier);
      for (const { propertyName, name } of node.exportClause.elements) names?.add((propertyName ?? name).text);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && node.qualifier) {
      let name = node.qualifier;
      while (ts.isQualifiedName(name)) name = name.left;
      target(node.argument.literal)?.add(name.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

function unusedExports(
  ruleFiles: readonly string[],
  program: ts.Program,
  sources: Iterable<readonly [string, string]>,
): Record<string, string[]> {
  const imported = new Map(ruleFiles.map(file => [file, new Set<string>()]));
  const stems = ruleFiles.map(file => posix.basename(file, ".ts"));
  for (const [file, text] of sources) {
    if (!text.includes("\\") && !stems.some(stem => text.includes(stem))) continue;
    collectImports(ts.createSourceFile(file, text, ts.ScriptTarget.Latest), imported);
  }

  const checker = program.getTypeChecker();
  return Object.fromEntries(ruleFiles.map(file => {
    const source = program.getSourceFile(file);
    assert.ok(source, `Cannot read separations rule ${file}`);
    const module = checker.getSymbolAtLocation(source);
    const exports = module ? checker.getExportsOfModule(module).map(symbol => symbol.getName()) : [];
    return [posix.basename(file), exports.filter(name => !imported.get(file)?.has(name)).sort()];
  }));
}

const compilerOptions: ts.CompilerOptions = {
  noLib: true,
  types: [],
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
};

function* repoSources(): Iterable<readonly [string, string]> {
  for (const file of gitVisibleFiles(["src", "tests", "scripts"])) {
    if (/\.[cm]?[jt]sx?$/u.test(file)) yield [file, readFileSync(join(REPO_ROOT, file), "utf8")];
  }
}

describe("separations rule exports", () => {
  it("keeps the exact per-file list of exports with no importer", () => {
    const files = Object.keys(FROZEN_UNUSED_EXPORTS).map(file => `${RULES}/${file}`);
    const program = ts.createProgram(files, compilerOptions);
    assert.deepEqual(unusedExports(files, program, repoSources()), FROZEN_UNUSED_EXPORTS);
  });

  it("detects new and removed unused names while crediting explicit imports of the right file", () => {
    const file = "src/rules/example.ts";
    const files = [file];
    const host = ts.createCompilerHost(compilerOptions);
    function scan(declarations: string): Record<string, string[]> {
      const program = ts.createProgram(files, compilerOptions, {
        ...host,
        getSourceFile: candidate => candidate === file
          ? ts.createSourceFile(candidate, declarations, ts.ScriptTarget.Latest)
          : undefined,
      });
      return unusedExports(files, program, [
        ["src/workflow.ts", 'import { resolve as local } from "./rules/example.js";'],
        ["tests/workflow.test.ts", 'import type { Result as Expected } from "../src/rules/example.js";'],
        ["scripts/check.mts", 'type Option = import("../src/rules/example.js").Options;'],
        ["src/other.ts", 'import { legacy } from "./other/example.js";'],
        ["src/side-effect.ts", 'import "./rules/example.js";'],
        ["src/example-export.ts", 'export { forwarded as retained } from "./rules/example.js";'],
      ]);
    }

    const used = "export const resolve = 1, forwarded = 2; export type Result = number; export type Options = number;";
    const baseline = "export const legacy = 1;";
    const frozen = { "example.ts": ["legacy"] };
    assert.deepEqual(scan(used + baseline), frozen);
    assert.deepEqual(scan(used + baseline + "export const { added } = { added: 1 };"),
      { "example.ts": ["added", "legacy"] });
    assert.deepEqual(scan(used), { "example.ts": [] });
  });
});
