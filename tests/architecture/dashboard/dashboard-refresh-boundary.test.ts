// Fast Refresh rejects mixed component/value exports and remounts the importing app.
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO_ROOT, walkFiles } from "../support/helpers/guard-files.js";

const SURFACE_ROOTS = ["src/dashboard/surfaces", "src/dashboard/app"] as const;
const COMPONENT_FACTORIES = new Set(["memo", "forwardRef", "lazy"]);
const FIXTURE_ROOT = "tests/architecture/dashboard/fixtures";

const isComponentName = (name: string): boolean => /^[A-Z]/.test(name);
const isHookName = (name: string): boolean => /^use[A-Z0-9]/.test(name);

function isComponentInitializer(node: ts.Expression | undefined): boolean {
  if (node === undefined) return false;
  if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true;
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    const name = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : undefined;
    return name !== undefined && COMPONENT_FACTORIES.has(name);
  }
  return false;
}

function isFunctionInitializer(node: ts.Expression | undefined): boolean {
  let current = node;
  while (current !== undefined && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)
    || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current))) current = current.expression;
  return current !== undefined && (ts.isArrowFunction(current) || ts.isFunctionExpression(current));
}

/** Every exported binding of `text` that would stop Fast Refresh at this module, and every hook it declares. */
export function refreshBoundaryViolations(fileName: string, text: string): string[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const exported = (s: ts.Statement): boolean =>
    ts.canHaveModifiers(s)
    && (ts.getModifiers(s) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const topLevel = new Map<string, ts.Statement>();
  for (const s of sf.statements) {
    if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name) topLevel.set(s.name.text, s);
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) topLevel.set(d.name.text, s);
    }
  }
  const judgeValue = (name: string, s: ts.Statement | undefined, via: string): void => {
    if (!isComponentName(name)) {
      out.push(`${via}: \`${name}\` is an exported non-component value (lowercase name)`);
      return;
    }
    if (s !== undefined && ts.isVariableStatement(s)) {
      const decl = s.declarationList.declarations.find((d) => ts.isIdentifier(d.name) && d.name.text === name);
      if (decl !== undefined && !isComponentInitializer(decl.initializer)) {
        out.push(`${via}: \`${name}\` is an exported value that is not a component function`);
      }
    }
  };
  for (const s of sf.statements) {
    if (ts.isExportAssignment(s)) { out.push("default export"); continue; }
    if (ts.isExportDeclaration(s)) {
      if (s.isTypeOnly) continue;
      if (s.exportClause === undefined || !ts.isNamedExports(s.exportClause)) {
        out.push("`export *` cannot be verified as components-only");
        continue;
      }
      for (const el of s.exportClause.elements) {
        if (el.isTypeOnly) continue;
        const local = (el.propertyName ?? el.name).text;
        judgeValue(el.name.text, topLevel.get(local), "named export");
      }
      continue;
    }
    if (!exported(s)) continue;
    if (ts.isTypeAliasDeclaration(s) || ts.isInterfaceDeclaration(s)) continue;
    if (ts.isEnumDeclaration(s)) { out.push(`\`${s.name.text}\`: an exported enum is a runtime object`); continue; }
    if (ts.isFunctionDeclaration(s) && s.name) { judgeValue(s.name.text, s, "function"); continue; }
    if (ts.isClassDeclaration(s) && s.name) { judgeValue(s.name.text, s, "class"); continue; }
    if (ts.isVariableStatement(s)) {
      for (const d of s.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) judgeValue(d.name.text, s, "const");
        else out.push("destructured export cannot be verified as components-only");
      }
    }
  }
  const visit = (node: ts.Node): void => {
    const name = ts.isFunctionDeclaration(node) ? node.name?.text
      : ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)
        && isFunctionInitializer(node.initializer)
        ? node.name.text : undefined;
    if (name !== undefined && isHookName(name)) out.push(`hook: \`${name}\` is declared in a view file; move it to a sibling *-model.ts`);
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function surfaceFiles(): string[] {
  return SURFACE_ROOTS.flatMap(root => walkFiles(join(REPO_ROOT, root), { extensions: [".tsx"] }).map(file => relative(REPO_ROOT, file)));
}

describe("dashboard refresh boundary (ref frontend-backend-integration)", () => {
  it("every surface and app module exports components only and declares no hook", () => {
    const files = surfaceFiles();
    expect(files.length).toBeGreaterThan(20);
    expect(files).toContain("src/dashboard/surfaces/settings/settings.tsx");
    expect(files).toContain("src/dashboard/surfaces/run-detail/log-panel.tsx");
    const report = files.flatMap((file) => {
      const violations = refreshBoundaryViolations(file, readFileSync(join(REPO_ROOT, file), "utf8"));
      return violations.map((v) => `${relative(REPO_ROOT, join(REPO_ROOT, file))}: ${v}`);
    });
    expect(report).toEqual([]);
  });

  it("catches the violating fixture in every way the rule can break, and passes the clean one", () => {
    const bad = readFileSync(join(REPO_ROOT, FIXTURE_ROOT, "refresh-boundary-violation.tsx"), "utf8");
    const violations = refreshBoundaryViolations("refresh-boundary-violation.tsx", bad);
    expect(violations).toEqual([
      "function: `useThing` is an exported non-component value (lowercase name)",
      "function: `helper` is an exported non-component value (lowercase name)",
      "const: `TONE` is an exported value that is not a component function",
      "const: `KINDS` is an exported value that is not a component function",
      "named export: `reexported` is an exported non-component value (lowercase name)",
      "hook: `useThing` is declared in a view file; move it to a sibling *-model.ts",
      "hook: `useLocalThing` is declared in a view file; move it to a sibling *-model.ts",
      "hook: `useArrowThing` is declared in a view file; move it to a sibling *-model.ts",
      "hook: `useCounter` is declared in a view file; move it to a sibling *-model.ts",
    ]);
    const clean = readFileSync(join(REPO_ROOT, FIXTURE_ROOT, "refresh-boundary-clean.tsx"), "utf8");
    expect(refreshBoundaryViolations("refresh-boundary-clean.tsx", clean)).toEqual([]);
  });
});
