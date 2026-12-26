import assert from "node:assert/strict";
import { existsSync,mkdirSync,readFileSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname,relative,resolve } from "node:path";
import ts from "typescript";
import { describe,it } from "vitest";
import { createGuardProgram } from "../../support/helpers/caching-compiler-host.js";
import { walkFiles } from "../support/helpers/guard-files.js";

import { FACTORY_OWNER, isContractSource, contractAstIssues } from "./task-contract-ast.js";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function stringLiteralValue(node: ts.Node | undefined): string | undefined {
  return node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
    ? node.text
    : undefined;
}

function importedModules(source: ts.SourceFile): readonly string[] {
  const modules: string[] = [];
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const module = stringLiteralValue(node.moduleSpecifier);
      if (module !== undefined) modules.push(module);
    }
    if (ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ts.isIdentifier(node.expression) && node.expression.text === "require")) {
      const module = stringLiteralValue(node.arguments[0]);
      if (module !== undefined) modules.push(module);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return modules;
}

function resolveLocalImport(root: string, fromPath: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(root, dirname(fromPath), specifier.replace(/\.js$/u, ""));
  for (const candidate of [`${base}.ts`, `${base}.tsx`, resolve(base, "index.ts"), resolve(base, "index.tsx")]) {
    if (existsSync(candidate)) return relative(root, candidate).replaceAll("\\", "/");
  }
  return undefined;
}

function isExternalRuntime(specifier: string): boolean {
  return !specifier.startsWith(".") && specifier !== "zod";
}

function auditImports(
  root: string,
  path: string,
  imports: ReadonlyMap<string, readonly string[]>,
  contractPaths: readonly string[],
): string[] {
  const issues: string[] = [];
  const direct = imports.get(path) ?? [];
  for (const specifier of direct) {
    if (isExternalRuntime(specifier)) {
      issues.push(`${path}: bundle-safe contract imports external runtime module ${specifier}`);
    }
  }
  const visited = new Set<string>();
  const stack = direct.flatMap((specifier) => {
    const resolved = resolveLocalImport(root, path, specifier);
    return resolved === undefined ? [] : [resolved];
  });
  while (stack.length > 0) {
    const dependency = stack.pop();
    if (dependency === undefined || visited.has(dependency)) continue;
    visited.add(dependency);
    if (!dependency.startsWith("src/models/")
      && !dependency.startsWith("src/rules/")
      && !contractPaths.includes(dependency)) {
      issues.push(`${path}: import graph reaches server/runtime infrastructure ${dependency}`);
      continue;
    }
    for (const specifier of imports.get(dependency) ?? []) {
      if (isExternalRuntime(specifier)) {
        issues.push(`${path}: import graph reaches external runtime module ${specifier}`);
        continue;
      }
      const resolved = resolveLocalImport(root, dependency, specifier);
      if (resolved !== undefined) stack.push(resolved);
    }
  }
  return issues;
}

function auditTaskContractSources(root: string, census?: string[]): readonly string[] {
  const issues: string[] = [];
  const files = walkFiles(resolve(root, "src"), { missing: "planned-empty" });
  const program = createGuardProgram(files, {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noResolve: true, noLib: true, types: [],
  });
  const checker = program.getTypeChecker();
  const sources = new Map(files.map((file) => {
    const path = relative(root, file).replaceAll("\\", "/");
    const source = program.getSourceFile(file);
    if (source === undefined) throw new Error(`missing parsed source ${path}`);
    return [path, source] as const;
  }));
  const contractPaths = [...sources].filter(([path, source]) => isContractSource(path, source, checker)).map(([path]) => path);
  census?.push(...contractPaths.sort());
  if (contractPaths.length === 0) issues.push("task-contract source family is empty");
  const imports = new Map([...sources].map(([path, source]) => [
    path,
    importedModules(source),
  ]));
  for (const path of contractPaths) {
    const source = sources.get(path);
    if (!source) throw new Error(`missing parsed source ${path}`);
    issues.push(...contractAstIssues(path, source, checker));
    issues.push(...auditImports(root, path, imports, contractPaths));
  }
  return [...new Set(issues)];
}

describe("task contract sealing architecture", () => {
  it("keeps task contracts bundle-safe and factory-sealed", () => {
    const census: string[] = [];
    assert.deepEqual(auditTaskContractSources(REPO_ROOT, census), []);
    assert.deepEqual(census, [
      "src/models/processing/extraction/extract-pdf-pages.ts",
      "src/models/processing/extraction/extract-spreadsheet.ts",
      "src/models/processing/normalization/normalize-contact.ts",
      "src/models/processing/ocr/extract-form-page.ts",
      "src/models/processing/ocr/read-approved-record.ts",
      "src/models/processing/ocr/read-approved-records.ts",
      "src/models/processing/ocr/read-approved-snapshot.ts",
      "src/models/processing/roster/match-spreadsheet.ts",
      "src/models/processing/workbooks/read-reference.ts",
      "src/models/processing/workbooks/read-result.ts",
      "src/models/processing/workbooks/reference-fields.ts",
      "src/models/systems/crm/read-hire-data.ts",
      "src/models/systems/crm/read-idocs.ts",
      "src/models/systems/crm/read-oath-witness.ts",
      "src/models/systems/crm/read-onboarding-dates.ts",
      "src/models/systems/crm/read-onboarding-record.ts",
      "src/models/systems/crm/read-onboarding-results.ts",
      "src/models/systems/crm/search-document-records.ts",
      "src/models/systems/crm/search-onboarding-records.ts",
      "src/models/systems/crm/verify-onboarding-record.ts",
      "src/models/systems/i9/create-profile.ts",
      "src/models/systems/i9/create-remote-record.ts",
      "src/models/systems/i9/match-profile.ts",
      "src/models/systems/i9/match-remote-record.ts",
      "src/models/systems/i9/read-section2-signer.ts",
      "src/models/systems/i9/stage-profile.ts",
      "src/models/systems/i9/stage-remote-record.ts",
      "src/models/systems/i9/verify-profile.ts",
      "src/models/systems/i9/verify-remote-record.ts",
      "src/models/systems/kuali/match-separation-finalization.ts",
      "src/models/systems/kuali/read-separation-document.ts",
      "src/models/systems/kuali/save-separation-finalization.ts",
      "src/models/systems/kuali/search-separation-action.ts",
      "src/models/systems/kuali/stage-separation-finalization.ts",
      "src/models/systems/kuali/verify-separation-finalization.ts",
      "src/models/systems/new-kronos/match-pay-rule.ts",
      "src/models/systems/new-kronos/read-compensation-work-history.ts",
      "src/models/systems/new-kronos/read-pay-rule-history.ts",
      "src/models/systems/new-kronos/read-separation-timecard.ts",
      "src/models/systems/new-kronos/read-work-study-clock-in.ts",
      "src/models/systems/new-kronos/save-pay-rule.ts",
      "src/models/systems/new-kronos/search-employee.ts",
      "src/models/systems/new-kronos/stage-pay-rule.ts",
      "src/models/systems/new-kronos/verify-pay-rule.ts",
      "src/models/systems/onbase/match-import.ts",
      "src/models/systems/onbase/read-documents.ts",
      "src/models/systems/onbase/read-source-page.ts",
      "src/models/systems/onbase/stage-import.ts",
      "src/models/systems/onbase/upload-import.ts",
      "src/models/systems/onbase/verify-import.ts",
      "src/models/systems/servicenow/match-inquiry.ts",
      "src/models/systems/servicenow/read-attachment.ts",
      "src/models/systems/servicenow/stage-inquiry.ts",
      "src/models/systems/servicenow/submit-inquiry.ts",
      "src/models/systems/ucpath/create-hire.ts",
      "src/models/systems/ucpath/create-termination.ts",
      "src/models/systems/ucpath/delete-pending-terminations.ts",
      "src/models/systems/ucpath/match-compensation.ts",
      "src/models/systems/ucpath/match-emergency-contact-plan.ts",
      "src/models/systems/ucpath/match-emergency-contact.ts",
      "src/models/systems/ucpath/match-existing-termination.ts",
      "src/models/systems/ucpath/match-hire.ts",
      "src/models/systems/ucpath/match-oath-signature.ts",
      "src/models/systems/ucpath/match-paypath-work-study.ts",
      "src/models/systems/ucpath/match-pending-terminations.ts",
      "src/models/systems/ucpath/match-sct-phase.ts",
      "src/models/systems/ucpath/read-compensation-eligibility.ts",
      "src/models/systems/ucpath/read-contacts-with-other-phones.ts",
      "src/models/systems/ucpath/read-emergency-contacts.ts",
      "src/models/systems/ucpath/read-exact-transaction.ts",
      "src/models/systems/ucpath/read-hire-findings.ts",
      "src/models/systems/ucpath/read-hire-receipt.ts",
      "src/models/systems/ucpath/read-job-summary.ts",
      "src/models/systems/ucpath/read-oath-profile.ts",
      "src/models/systems/ucpath/read-paypath-position.ts",
      "src/models/systems/ucpath/read-pending-termination-set.ts",
      "src/models/systems/ucpath/read-sct-payroll.ts",
      "src/models/systems/ucpath/read-transaction-employee.ts",
      "src/models/systems/ucpath/read-transaction-findings.ts",
      "src/models/systems/ucpath/read-work-study-assignment.ts",
      "src/models/systems/ucpath/save-emergency-contact.ts",
      "src/models/systems/ucpath/save-oath-signature.ts",
      "src/models/systems/ucpath/save-sct-phase.ts",
      "src/models/systems/ucpath/search-person-match.ts",
      "src/models/systems/ucpath/search-person-org.ts",
      "src/models/systems/ucpath/search-transactions.ts",
      "src/models/systems/ucpath/stage-compensation.ts",
      "src/models/systems/ucpath/stage-emergency-contact.ts",
      "src/models/systems/ucpath/stage-hire.ts",
      "src/models/systems/ucpath/stage-oath-signature.ts",
      "src/models/systems/ucpath/stage-paypath-work-study.ts",
      "src/models/systems/ucpath/stage-pending-termination-sweep.ts",
      "src/models/systems/ucpath/stage-sct-phase.ts",
      "src/models/systems/ucpath/stage-termination.ts",
      "src/models/systems/ucpath/submit-compensation.ts",
      "src/models/systems/ucpath/submit-paypath-work-study.ts",
      "src/models/systems/ucpath/verify-compensation.ts",
      "src/models/systems/ucpath/verify-emergency-contact-plan.ts",
      "src/models/systems/ucpath/verify-hire.ts",
      "src/models/systems/ucpath/verify-oath-signature.ts",
      "src/models/systems/ucpath/verify-paypath-work-study.ts",
      "src/models/systems/ucpath/verify-pending-terminations-cleared.ts",
      "src/models/systems/ucpath/verify-sct-phase.ts",
      "src/models/systems/ucpath/verify-termination-filing-present.ts",
      "src/models/systems/ucpath/verify-termination.ts",
      "src/models/task/task-contract.ts",
      "src/models/workflows/comp-update/read-outcome.ts",
      "src/models/workflows/comp-update/read-transaction-plan.ts",
      "src/models/workflows/crm-doc-download/read-document-rows.ts",
      "src/models/workflows/crm-doc-download/read-worksheet-archives.ts",
      "src/models/workflows/emergency-contact-member/read-approved-contact.ts",
      "src/models/workflows/emergency-contact-member/read-contact-plan.ts",
      "src/models/workflows/emergency-contact/read-result.ts",
      "src/models/workflows/i9-check-start/read-people.ts",
      "src/models/workflows/i9-check-start/read-publication.ts",
      "src/models/workflows/i9-check-start/read-reference-conflicts.ts",
      "src/models/workflows/i9-check-start/read-requests.ts",
      "src/models/workflows/i9-check-start/read-rows.ts",
      "src/models/workflows/i9-check/read-employment-candidates.ts",
      "src/models/workflows/i9-check/read-match-outcome.ts",
      "src/models/workflows/i9-check/read-retention-row.ts",
      "src/models/workflows/i9-lookup/read-result.ts",
      "src/models/workflows/kronos-pay-rule/read-election.ts",
      "src/models/workflows/kronos-pay-rule/read-no-change.ts",
      "src/models/workflows/oath-signature/read-employment.ts",
      "src/models/workflows/oath-signature/read-signature-plan.ts",
      "src/models/workflows/oath-signature/read-skipped-signature.ts",
      "src/models/workflows/oath-upload/read-signers.ts",
      "src/models/workflows/ocr-page/read-manual-reading.ts",
      "src/models/workflows/ocr-page/read-page-reading.ts",
      "src/models/workflows/ocr/read-result.ts",
      "src/models/workflows/ocr/read-review-seed.ts",
      "src/models/workflows/ocr/read-source-pages.ts",
      "src/models/workflows/onbase-import/read-result.ts",
      "src/models/workflows/onboarding/match-hire-subject.ts",
      "src/models/workflows/onboarding/read-hire-plan.ts",
      "src/models/workflows/onboarding/read-i9-lookup.ts",
      "src/models/workflows/onboarding/read-i9-profile-plan.ts",
      "src/models/workflows/onboarding/read-other-hires.ts",
      "src/models/workflows/onboarding/read-write-plan.ts",
      "src/models/workflows/person-lookup/read-active-status.ts",
      "src/models/workflows/person-lookup/read-resolved-identity.ts",
      "src/models/workflows/process-eid-row/match-employee.ts",
      "src/models/workflows/process-eid-row/verify-row.ts",
      "src/models/workflows/process-eid/read-roster.ts",
      "src/models/workflows/salary-cost-transfer/read-selection.ts",
      "src/models/workflows/separations/match-active-employment.ts",
      "src/models/workflows/separations/match-department-option.ts",
      "src/models/workflows/separations/match-identity.ts",
      "src/models/workflows/separations/match-separation-subject.ts",
      "src/models/workflows/separations/match-termination-type.ts",
      "src/models/workflows/separations/read-separation-dates.ts",
      "src/models/workflows/separations/read-separation-plan.ts",
      "src/models/workflows/separations/verify-identity-approval.ts",
      "src/models/workflows/separations/verify-termination-receipt.ts",
      "src/models/workflows/standalone-ocr/read-review.ts",
      "src/models/workflows/ucpath-check/read-job-row.ts",
      "src/models/workflows/work-study/read-transaction-plan.ts",
    ]);
    const base = readFileSync(resolve(REPO_ROOT, "src/models/task/task-contract.ts"), "utf8");
    for (const effect of ["read", "prepare", "commit"]) {
      assert.match(base, new RegExp(`readonly effect: ["']${effect}["']`, "u"));
    }
    assert.match(base, /sealDeclarativeMetadata\(\{ \.\.\.contract, example: parsedExample, __sealed: true as const \}\)/u);
  });

  it("pins compile-time denial of undeclared errors, unsafe outputs, and read mutation", () => {
    const fixture = readFileSync(resolve(REPO_ROOT, "tests/types/task-contracts.typecheck.ts"), "utf8");
    assert.match(fixture, /undeclared task error codes must not compile/u);
    assert.match(fixture, /read contexts cannot acquire mutation capability/u);
    assert.match(fixture, /z\.any cannot be a canonical task output schema/u);
    assert.match(fixture, /z\.unknown cannot be a canonical task output schema/u);
    assert.match(fixture, /browser task contexts reject service-system drivers/u);
    assert.match(fixture, /taskFailer\(contract\)/u);
    assert.doesNotMatch(fixture, /taskFailer\s*</u);
  });

  it("catches store-contract dynamic/import-graph, schema, and sealing bypasses", () => {
    const root = resolve(tmpdir(), `hrauto-task-contract-${String(process.pid)}-${String(Date.now())}`);
    const file = resolve(root, "src/models/systems/ucpath/bad.ts");
    const helper = resolve(root, "src/backend/systems/ucpath/helper.ts");
    try {
      mkdirSync(dirname(file), { recursive: true });
      mkdirSync(dirname(helper), { recursive: true });
      writeFileSync(
        file,
        'import { z } from "zod";\nimport { helper } from "../../../backend/systems/ucpath/helper.js";\nvoid import("playwright");\nexport const open = z.object({ value: z.string() });\nexport const forged = { __sealed: true, helper } as SealedReadContract;\n',
      );
      writeFileSync(helper, 'export { taskFailer as helper } from "../../base/task.js";\n');
      const issues = auditTaskContractSources(root).join("\n");
      assert.match(issues, /dynamic imports/);
      assert.match(issues, /external runtime module playwright/);
      assert.match(issues, /server\/runtime infrastructure/);
      assert.match(issues, /z\.strictObject/);
      assert.match(issues, /mint a sealed contract/);
      assert.match(issues, /structural cast/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it("follows canonical factory aliases and reexports and rejects future forged declarations", () => {
  const root = resolve(tmpdir(), `hrauto-task-family-${String(process.pid)}-${String(Date.now())}`);
  const owner = resolve(root, FACTORY_OWNER);
  const model = resolve(root, "src/models/systems/future/task.ts");
  const bridge = resolve(root, "src/models/task/bridge.ts");
  try {
    mkdirSync(dirname(owner), { recursive: true }); mkdirSync(dirname(model), { recursive: true });
    writeFileSync(owner, 'export function defineTaskContract(value: unknown) { return value; } export interface ReadTaskContract { readonly effect: "read" }');
    writeFileSync(bridge, 'export { defineTaskContract as define } from "./task-contract.js";');
    writeFileSync(model, 'import { define as factory } from "../../task/bridge.js"; const alias = factory; export const contract = alias({ id: "future/read", effect: "read", input: 1, output: 1, errorCodes: [] });');
    assert.deepEqual(auditTaskContractSources(root), []);
    writeFileSync(model, 'import * as contracts from "../../task/bridge.js"; export const contract = contracts.define({});');
    const census: string[] = [];
    assert.deepEqual(auditTaskContractSources(root, census), []);
    assert.ok(census.includes("src/models/systems/future/task.ts"));
    for (const source of [
      'export const forged = { __sealed: true };',
      'export const forged = {} as ReadTaskContract;',
      'import type { ReadTaskContract as Read } from "../../task/task-contract.js"; export const forged: Read = { effect: "read" };',
      'export const unsealed = { id: "future/read", effect: "read", input: 1, output: 1, errorCodes: [] };',
    ]) {
      writeFileSync(model, source);
      assert.match(auditTaskContractSources(root).join("\n"), /task declaration has no canonical defineTaskContract mint/u);
    }
    const good = 'import { define as factory } from "../../task/bridge.js"; import type { ReadTaskContract as Read } from "../../task/task-contract.js"; const good = factory({ id: "future/read", effect: "read", input: 1, output: 1, errorCodes: [] });';
    for (const forged of [
      'const bad: Read = { effect: "read" };',
      'const bad = { effect: "read" } as Read;',
      'const bad = { effect: "read" } satisfies Read;',
      'const fake = { effect: "read" }; const bad: Read = fake;',
    ]) {
      writeFileSync(model, good + forged);
      assert.match(auditTaskContractSources(root).join("\n"), /task declaration has no canonical defineTaskContract mint/u, forged);
    }
    writeFileSync(model, good + 'const copy: Read = good;');
    assert.deepEqual(auditTaskContractSources(root), []);
    writeFileSync(model, 'import { define as factory } from "../../task/bridge.js"; export function spoof(factory: (value: unknown) => unknown) { return factory({ id: "future/read", effect: "read", input: 1, output: 1, errorCodes: [] }); }');
    assert.match(auditTaskContractSources(root).join("\n"), /task declaration has no canonical defineTaskContract mint/u);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
